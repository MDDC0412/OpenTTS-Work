r"""
Qwen3-TTS 独立服务（跑在独立的 Python 环境里，默认端口 8193）。

## 为什么是独立服务而不是塞进 webui/

`qwen-tts` 官方包钉死 `transformers==4.57.3`，而 CosyVoice 那条链用的是 `4.51.3`。
在同一个 env 里升级 transformers 很可能把现在能正常工作的 CosyVoice3 弄坏，
所以按"一栈一环境"分开：本服务用 `D:\OpenTTS\env-qwen`，主桥接服务用 `D:\OpenTTS\env`。

两边通过 HTTP 通信，协议就是本文件的 4 个接口；主桥接服务按模型 id 路由。

## 6GB 显存的前提

CosyVoice3 占 4.56GB、Qwen3-TTS 1.7B（bf16）约 3.4GB，**两者无法同时驻留**。
互斥由主桥接服务负责：调本服务前会先卸掉 CosyVoice3，反之亦然。
本服务自己也提供 /unload 供对方调用。

## 与 CosyVoice 的接口差异

- CosyVoice：`instruct` 必须带 `<|endofprompt|>` 且分零样本/跨语种/指令多种模式
- Qwen3-TTS：`instruct` 就是**一句普通自然语言**（"用特别愤怒的语气说"），
  音色通过 `speaker`（9 个内置）或 `ref_audio`（3 秒克隆）指定

所以主桥接服务把预置指令的 `fragment`（不含 CV3 前缀和 EOP）传给这里即可。

接口：
    GET  /health          -> 状态、可用音色/语言、显存
    POST /load            -> {"model": "customvoice"|"base", "dir": "..."}
    POST /unload          -> 释放显存
    POST /tts             -> multipart: payload(JSON) + ref_wav(可选) -> audio/wav
"""
from __future__ import annotations

import gc
import io
import json
import logging
import os
import sys
import threading
import time
import uuid
from pathlib import Path
from typing import Any

import numpy as np
import soundfile as sf
import torch
import uvicorn
from fastapi import FastAPI, File, Form, Request, UploadFile
from fastapi.responses import JSONResponse, Response

for _s in (sys.stdout, sys.stderr):
    try:
        _s.reconfigure(encoding="utf-8", errors="replace")
    except Exception:
        pass

logging.basicConfig(level=logging.INFO, format="%(asctime)s %(levelname)-5s %(message)s", datefmt="%H:%M:%S")
log = logging.getLogger("qwen-tts")

PORT = int(os.environ.get("QWEN_TTS_PORT", "8193"))
# 和 webui/config.py 一致地从仓库位置推导，别把 D:\OpenTTS 写死：
# 用户把整套目录搬到别的盘时，写死会让 MODELS_DIR 指向不存在的位置，
# 进而回退成 HF model id、静默联网下载 3.6GB。
ROOT = os.environ.get("OPENTTS_ROOT") or str(Path(__file__).resolve().parent.parent)
MODELS_DIR = os.path.join(ROOT, "models")
TMP_DIR = os.path.join(ROOT, "data", "tmp")
os.makedirs(TMP_DIR, exist_ok=True)

# 模型 key -> 本地目录（不存在则退回 HF model id，由包自动下载）
KNOWN = {
    "customvoice": ("Qwen3-TTS-12Hz-1.7B-CustomVoice", "Qwen/Qwen3-TTS-12Hz-1.7B-CustomVoice"),
    "base": ("Qwen3-TTS-12Hz-1.7B-Base", "Qwen/Qwen3-TTS-12Hz-1.7B-Base"),
    "voicedesign": ("Qwen3-TTS-12Hz-1.7B-VoiceDesign", "Qwen/Qwen3-TTS-12Hz-1.7B-VoiceDesign"),
    "customvoice-0.6b": ("Qwen3-TTS-12Hz-0.6B-CustomVoice", "Qwen/Qwen3-TTS-12Hz-0.6B-CustomVoice"),
    "base-0.6b": ("Qwen3-TTS-12Hz-0.6B-Base", "Qwen/Qwen3-TTS-12Hz-0.6B-Base"),
}

GPU_LOCK = threading.RLock()    # 一张卡，串行；可重入：/tts 会在持锁时调用 _load
_state: dict[str, Any] = {"model": None, "key": None, "error": None, "load_sec": 0.0}
_gpu = {"name": "unknown", "total_mb": 0, "used_mb": 0}

MODEL_LABEL = {
    "customvoice": "CustomVoice",
    "base": "Base",
    "voicedesign": "VoiceDesign",
    "customvoice-0.6b": "CustomVoice 0.6B",
    "base-0.6b": "Base 0.6B",
}

# 单段最长字符数。长文本一次生成会把显存顶到 6GB（吃共享内存，慢且危险），
# 切成短段逐段生成再拼接，峰值显存明显更低。
SEGMENT_CHARS = 45
SEGMENT_GAP_MS = 80


def _split_text(text: str, max_chars: int = SEGMENT_CHARS) -> list[str]:
    """按句末标点切分并把过短的句子合并，控制单次生成的显存峰值。"""
    text = (text or "").strip()
    if not text or len(text) <= max_chars:
        return [text] if text else []
    parts: list[str] = []
    buf = ""
    for ch in text:
        buf += ch
        if ch in "。！？；!?;\n" and len(buf) >= max_chars * 0.6:
            parts.append(buf.strip())
            buf = ""
    if buf.strip():
        parts.append(buf.strip())
    # 仍然过长的（没有标点的长句）硬切
    out: list[str] = []
    for p in parts:
        while len(p) > max_chars * 1.8:
            out.append(p[: max_chars])
            p = p[max_chars:]
        if p:
            out.append(p)
    return [p for p in out if p]


def _gpu_loop() -> None:
    """后台采样显存，避免 /health 里同步调 CUDA 被合成卡住（CosyVoice 那边踩过）。"""
    while True:
        try:
            if torch.cuda.is_available():
                free, total = torch.cuda.mem_get_info()
                _gpu.update(
                    name=torch.cuda.get_device_name(0),
                    total_mb=int(total / 1024 / 1024),
                    used_mb=int((total - free) / 1024 / 1024),
                )
            else:
                _gpu.update(name="CPU", total_mb=0, used_mb=0)
        except Exception:
            pass
        time.sleep(2.0)


threading.Thread(target=_gpu_loop, name="qwen-gpu", daemon=True).start()


def _resolve_dir(key: str, override: str | None) -> str:
    if override and os.path.isdir(override):
        return override
    local, hf_id = KNOWN.get(key, (None, None))
    if not local:
        raise ValueError(f"未知模型 {key}，可选：{', '.join(KNOWN)}")
    path = os.path.join(MODELS_DIR, local)
    return path if os.path.isdir(path) else hf_id


def _unload() -> None:
    _state["model"] = None
    _state["key"] = None
    gc.collect()
    try:
        torch.cuda.empty_cache()
    except Exception:
        pass


def _load(key: str, override: str | None = None) -> dict:
    from qwen_tts import Qwen3TTSModel

    with GPU_LOCK:
        if _state["key"] == key and _state["model"] is not None:
            return {"ok": True, "key": key, "load_sec": 0.0, "cached": True}
        _unload()
        path = _resolve_dir(key, override)

        # 显存预检：宁可给一句清楚的报错，也不要让进程被 OOM 杀掉
        # （反复切换时，若上一份权重还没真正释放，直接加载必崩）
        if torch.cuda.is_available():
            need = 4600 * 1024 * 1024      # 1.7B bf16 + 激活，保守值
            free, total = torch.cuda.mem_get_info()
            if free < need:
                gc.collect()
                torch.cuda.empty_cache()
                free, total = torch.cuda.mem_get_info()
            if free < need:
                raise RuntimeError(
                    f"显存不足：可用 {free / 1024**2:.0f} MB，{MODEL_LABEL.get(key, key)} 需要约 "
                    f"{need / 1024**2:.0f} MB（共 {total / 1024**2:.0f} MB）。"
                    f"请先在主服务里点「卸载模型」，或关掉其它占显存的程序后重试。"
                )

        started = time.time()
        try:
            model = Qwen3TTSModel.from_pretrained(
                path,
                device_map="cuda:0" if torch.cuda.is_available() else "cpu",
                dtype=torch.bfloat16 if torch.cuda.is_available() else torch.float32,
                # 官方示例用 flash_attention_2，但 Windows 上装不了 flash-attn；
                # sdpa 是 PyTorch 内置的等效实现，速度损失很小。
                attn_implementation="sdpa",
            )
        except Exception as exc:  # noqa: BLE001
            _state["error"] = f"{type(exc).__name__}: {exc}"
            # 加载失败后把显存收拾干净，别把脏状态留给下一次
            _unload()
            raise
        _state.update(model=model, key=key, error=None, load_sec=round(time.time() - started, 2))
        return {"ok": True, "key": key, "load_sec": _state["load_sec"], "cached": False}


def _caps() -> dict:
    model = _state["model"]
    if model is None:
        return {"speakers": [], "languages": []}
    out = {"speakers": [], "languages": []}
    try:
        out["speakers"] = list(model.get_supported_speakers())
    except Exception:
        pass
    try:
        out["languages"] = list(model.get_supported_languages())
    except Exception:
        pass
    return out


app = FastAPI(title="Qwen3-TTS service")


def _installed() -> list[str]:
    """只列出本地真正下载过的模型，避免主桥接服务显示一个加载必失败的条目。"""
    out = []
    for key, (local, _hf) in KNOWN.items():
        if os.path.isdir(os.path.join(MODELS_DIR, local)):
            out.append(key)
    return out


@app.get("/health")
async def health() -> dict:
    caps = _caps()
    return {
        "ok": True,
        "service": "qwen3tts",
        "loaded": _state["key"],
        "load_sec": _state["load_sec"],
        "error": _state["error"],
        "gpu": dict(_gpu),
        "speakers": caps["speakers"],
        "languages": caps["languages"],
        "models": list(KNOWN),
        "installed": _installed(),
    }


@app.post("/load")
async def load(request: Request) -> JSONResponse:
    body = await request.json()
    key = str(body.get("model") or "customvoice")
    try:
        return JSONResponse(await _run_blocking(_load, key, body.get("dir")))
    except Exception as exc:  # noqa: BLE001
        log.exception("加载失败")
        return JSONResponse(status_code=500, content={"ok": False, "error": {"message": str(exc)}})


@app.post("/unload")
async def unload() -> dict:
    with GPU_LOCK:
        _unload()
    return {"ok": True}


def _run_blocking(fn, *args):
    """在事件循环里跑阻塞函数会堵死所有请求，统一丢线程池。"""
    import anyio

    return anyio.to_thread.run_sync(lambda: fn(*args))


@app.post("/tts")
async def tts(payload: str | None = Form(None), ref_wav: UploadFile | None = File(None)) -> Response:
    """合成。payload 是 multipart 里的 JSON 字符串（必须用 Form 声明，否则会被当成 query 参数）。"""
    if payload is None:
        return JSONResponse(status_code=400, content={"ok": False, "error": {"message": "缺少 payload"}})
    try:
        p = json.loads(payload)
    except json.JSONDecodeError as exc:
        return JSONResponse(
            status_code=400,
            content={"ok": False, "error": {"message": f"payload 不是合法 JSON：{exc}"}},
        )
    if not isinstance(p, dict):
        return JSONResponse(status_code=400, content={"ok": False, "error": {"message": "payload 必须是 JSON 对象"}})
    try:
        return await _run_blocking(_synthesize, p, ref_wav)
    except Exception as exc:  # noqa: BLE001
        # 直接冒泡的话 FastAPI 只回纯文本 500，主桥接拿不到原因，
        # 用户看到的是「Qwen3-TTS 合成失败：Internal Server Error」
        log.exception("合成失败")
        return JSONResponse(status_code=500, content={"ok": False, "error": {"message": str(exc)}})


def _synthesize(p: dict, ref_wav: UploadFile | None) -> Response:
    key = p.get("model") or "customvoice"
    text = str(p.get("text") or "").strip()
    if not text:
        return JSONResponse(status_code=400, content={"ok": False, "error": {"message": "文本为空"}})

    language = p.get("language") or "Auto"
    instruct = (p.get("instruct") or "").strip()
    speaker = (p.get("speaker") or "").strip()
    ref_path = None
    own_ref = False

    # 参考音频：优先用临时上传的文件，其次用调用方给的本地路径
    if ref_wav is not None:
        raw = ref_wav.file.read()
        ref_path = os.path.join(TMP_DIR, f"qwen_ref_{uuid.uuid4().hex}.wav")
        with open(ref_path, "wb") as fh:
            fh.write(raw)
        own_ref = True
    elif p.get("ref_audio"):
        ref_path = str(p["ref_audio"])

    started = time.time()
    segments = _split_text(text)
    parts: list[np.ndarray] = []
    sr = 24000

    try:
        with GPU_LOCK:
            # 加载和取模型引用必须在同一临界区：否则另一个 /tts（换变体）或
            # /unload 可能正好插进来，让下面拿到的 model 是 None 或已卸载的对象。
            if _state["model"] is None or _state["key"] != key:
                _load(key, p.get("dir"))
            model = _state["model"]
            if model is None:
                raise RuntimeError("模型未加载成功")

            def _call(seg: str):
                if p.get("mode") == "design":
                    # VoiceDesign：音色完全由 instruct 的文字描述决定
                    if not instruct:
                        raise ValueError("VoiceDesign 必须提供音色描述（instruct）")
                    return model.generate_voice_design(text=seg, instruct=instruct, language=language)
                if ref_path:
                    kwargs = dict(text=seg, language=language, ref_audio=ref_path)
                    if p.get("ref_text"):
                        kwargs["ref_text"] = str(p["ref_text"])
                    else:
                        kwargs["x_vector_only_mode"] = True
                    if instruct:
                        # 当前 qwen_tts 的 generate_voice_clone 不声明 instruct（多传
                        # 会被忽略）；保留传参，等上游支持时自动生效
                        kwargs["instruct"] = instruct
                    return model.generate_voice_clone(**kwargs)
                if not speaker:
                    raise ValueError("CustomVoice 模式必须指定 speaker")
                kwargs = dict(text=seg, language=language, speaker=speaker)
                if instruct:
                    kwargs["instruct"] = instruct
                return model.generate_custom_voice(**kwargs)

            for i, seg in enumerate(segments):
                # 长文本分段生成：每段单独跑一次，峰值显存只跟单段长度有关，
                # 不会因为整段太长把 6GB 显存顶满
                wavs, sr = _call(seg)
                parts.append(np.asarray(wavs[0], dtype=np.float32).reshape(-1))
                if i:
                    log.info("分段 %d/%d 完成", i + 1, len(segments))

            # 关键：把 PyTorch 缓存分配器占着但已不用的显存还给驱动。
            # 不做这一步，6GB 卡上 mem_get_info 会长期显示"几乎占满"（分配器不主动归还），
            # 下一次加载另一个变体就可能 OOM —— 反复切子模型时尤其致命。
            try:
                torch.cuda.empty_cache()
                if torch.cuda.is_available():
                    free, total = torch.cuda.mem_get_info()
                    _gpu.update(
                        used_mb=int((total - free) / 1024 / 1024),
                        total_mb=int(total / 1024 / 1024),
                    )
            except Exception:
                pass
    finally:
        # 失败路径（参数错 / OOM / 模型异常）也要删，否则 data/tmp 会无限堆积
        if own_ref and ref_path:
            try:
                os.remove(ref_path)
            except OSError:
                pass

    elapsed = time.time() - started
    if not parts:
        raise ValueError("没有生成任何音频")
    gap = np.zeros(int(sr * SEGMENT_GAP_MS / 1000.0), dtype=np.float32)
    pieces: list[np.ndarray] = []
    for i, w in enumerate(parts):
        if i:
            pieces.append(gap)
        pieces.append(w)
    audio = np.concatenate(pieces)

    buf = io.BytesIO()
    sf.write(buf, np.clip(audio, -1, 1), int(sr), subtype="PCM_16", format="WAV")
    duration = len(audio) / float(sr)
    return Response(
        content=buf.getvalue(),
        media_type="audio/wav",
        headers={
            "X-Duration-Sec": f"{duration:.2f}",
            "X-Rtf": f"{elapsed / duration:.3f}" if duration else "0",
            "X-Sample-Rate": str(int(sr)),
            "X-Speaker": speaker or "clone",
        },
    )


if __name__ == "__main__":
    log.info("=" * 60)
    log.info(f"  Qwen3-TTS 服务   http://127.0.0.1:{PORT}")
    log.info(f"  模型目录         {MODELS_DIR}")
    log.info(f"  torch {torch.__version__}  cuda={torch.cuda.is_available()}")
    log.info("=" * 60)
    uvicorn.run(app, host="127.0.0.1", port=PORT, log_level="info", access_log=False)
