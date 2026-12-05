"""
OpenTTS 桥接服务（FastAPI，默认 :8189）

两套接口并存：
  - /v1/*      标准 OpenAI 协议，任何 OpenAI SDK / 第三方工具可直接接
  - /api/*     自定义扩展：音色库、流式、台词本批处理、作品库
                （OpenAI 协议里没有「克隆音色」这个概念，只能自定义）

启动：python server.py
文档：见 docs/API_CONTRACT.md
"""
from __future__ import annotations

import io
import json
import logging
import os
import queue
import re
import sys
import tempfile
import threading
import time
import urllib.parse
import uuid
import warnings
from pathlib import Path
from typing import Any

import numpy as np
import uvicorn
from fastapi import FastAPI, File, Form, Query, Request, UploadFile
from fastapi.concurrency import run_in_threadpool
from fastapi.middleware.cors import CORSMiddleware
from fastapi.responses import HTMLResponse, JSONResponse, Response, StreamingResponse

import audio
import config
import llm
import pipeline
import presets
import store
from engine import EngineError, engine
from jobs import jobs

# Windows 控制台默认 GBK，日志里有中文时 print 会炸；强制 UTF-8 输出
for _stream in (sys.stdout, sys.stderr):
    try:
        _stream.reconfigure(encoding="utf-8", errors="replace")
    except Exception:
        pass

logging.basicConfig(
    level=logging.INFO,
    format="%(asctime)s %(levelname)-5s %(name)s | %(message)s",
    datefmt="%H:%M:%S",
)
log = logging.getLogger("opentts")

# FastAPI 会给带 Form 字段的接口（POST /api/voices）自动生成 pydantic 模型，
# 我们的表单字段叫 model_id，撞上 pydantic 的保留前缀 model_，于是每次启动都刷一条
# UserWarning: Field "model_id" has conflict with protected namespace "model_"。
# 这是纯命名约定误报（model_id 是业务字段），且不改前端字段名就无法消除，定向忽略。
warnings.filterwarnings("ignore", message=r'Field "model_id" has conflict with protected namespace')

TMP_DIR = config.DATA_DIR / "tmp"
TMP_DIR.mkdir(parents=True, exist_ok=True)

STARTED_AT = time.time()

app = FastAPI(title="OpenTTS", version="1.0.0", docs_url="/docs", redoc_url=None)

# 只放行本机来源。服务自己只监听 127.0.0.1、前端固定跑在 127.0.0.1:3100（端口可改），
# 不存在「别的站点需要跨域访问」的正当场景；通配符会让用户访问的任意网页都能
# fetch 本机接口、删作品/改配置（浏览器不对 127.0.0.1 做同源隔离）。
# 用 \Z 而不是 $：$ 允许结尾多一个换行，Origin 里塞 \n 的构造值会被误放行。
_LOCAL_ORIGIN_RE = re.compile(r"^https?://(?:127\.0\.0\.1|localhost|\[::1\])(?::\d+)?\Z")

_WRITE_METHODS = {"POST", "PUT", "PATCH", "DELETE"}


@app.middleware("http")
async def _guard_local_write(request: Request, call_next):
    """拒绝来自其它站点的写请求（浏览器 CSRF）。

    服务只监听 127.0.0.1，但浏览器不对本机地址做同源隔离：用户开着创作台时，
    他访问的任意网页都能 `fetch('http://127.0.0.1:8189/api/works/<id>',
    {method:'DELETE'})` 删掉作品/音色、改 LLM 配置。

    判定以 Origin 为准：存在且不是本机来源就拒绝。只有拿不到 Origin 时才用
    Sec-Fetch-Site 兜底 —— 不能拿 cross-site 直接拒绝：localhost:3100 与
    127.0.0.1:8189 按规范是两个站点，页面从 http://localhost:3100 打开时
    写请求会带 Sec-Fetch-Site: cross-site，那是正常用法。

    没有 Origin 的请求（curl / 第三方 SDK / 本项目的 selftest）一律放行：
    它们本来就绕开浏览器，CSRF 保护对它们没有意义。

    注意注册顺序：这个中间件比 CORSMiddleware 先注册，后注册的 CORS 会在外层，
    所以本机来源的响应（含下面的 403）都能带上 Access-Control-Allow-Origin；
    真正被拒绝的跨站来源本来就不该拿到这个头（浏览器只会显示 CORS 失败），
    拦截原因记在服务端日志里。
    """
    if request.method in _WRITE_METHODS and request.url.path.startswith("/api/"):
        site = (request.headers.get("sec-fetch-site") or "").strip().lower()
        origin = (request.headers.get("origin") or "").strip()
        blocked = (not _LOCAL_ORIGIN_RE.match(origin)) if origin else (site == "cross-site")
        if blocked:
            log.warning("拒绝跨来源写请求：%s %s（origin=%s site=%s）",
                        request.method, request.url.path, origin or "-", site or "-")
            return fail(
                "只接受本机创作台的请求。若你从别处打开了前端，请改用 http://127.0.0.1:3100",
                "CROSS_ORIGIN_BLOCKED",
                403,
            )
    return await call_next(request)


app.add_middleware(
    CORSMiddleware,
    allow_origin_regex=_LOCAL_ORIGIN_RE.pattern,
    allow_methods=["*"],
    allow_headers=["*"],
    # 这些自定义头不显式暴露的话，浏览器会「连得上但读不到」，
    # 表现为时长/RTF/作品 id 全是空。
    expose_headers=[
        "X-Duration-Sec",
        "X-Rtf",
        "X-Model",
        "X-Voice",
        "X-Seed",
        "X-Work-Id",
        "X-Sample-Rate",
        "X-Speed-Degraded",
        "X-Channels",
        "X-Format",
    ],
)


# ---------------------------------------------------------------- 错误处理

def fail(message: str, code: str = "BAD_REQUEST", status: int = 400) -> JSONResponse:
    return JSONResponse(status_code=status, content={"ok": False, "error": {"code": code, "message": message}})


@app.exception_handler(EngineError)
async def _engine_error_handler(_: Request, exc: EngineError) -> JSONResponse:
    status = 503 if exc.code in {"MODEL_LOAD_FAILED", "VENDOR_MISSING", "DEPENDENCY_MISSING"} else 400
    if exc.code in {"MODEL_NOT_FOUND", "VOICE_NOT_FOUND", "WORK_NOT_FOUND", "SPK_REQUIRED"}:
        status = 404
    if exc.code == "UNAUTHORIZED":
        status = 401
    return fail(exc.message, exc.code, status)


@app.exception_handler(audio.AudioError)
async def _audio_error_handler(_: Request, exc: audio.AudioError) -> JSONResponse:
    """音频无法解析 / 转码超时属于用户可以修正的输入错误，按 4xx 返回。

    不注册这个 handler 的话，AudioError（ValueError 子类）会落到兜底 handler
    变成 500，前端只会看到「服务器内部错误」，不知道该换一个文件。
    """
    return fail(str(exc), "AUDIO_INVALID", 400)


@app.exception_handler(Exception)
async def _unhandled(_: Request, exc: Exception) -> JSONResponse:
    log.exception("未处理异常")
    return fail(f"{type(exc).__name__}: {exc}", "INTERNAL_ERROR", 500)


# ---------------------------------------------------------------- 工具

def _ascii_header(value: Any) -> str:
    """HTTP 头只允许 latin-1；音色名是中文，必须百分号编码后再放进去。

    前端读的时候要 decodeURIComponent。不做这一步，Response 会在编码阶段
    抛 UnicodeEncodeError，表现为「合成成功但请求 500」。
    """
    return urllib.parse.quote(str(value or ""), safe="")


async def _json_body(request: Request) -> dict:
    """读取 JSON 请求体。

    非法 JSON / 非对象按契约返回 400，而不是让异常冒到兜底 handler 变成 500
    （前端只会看到「服务器内部错误」，不知道是自己发错了体）。
    """
    try:
        body = await request.json()
    except (json.JSONDecodeError, UnicodeDecodeError) as exc:
        raise EngineError(f"请求体不是合法 JSON：{exc}", "BAD_REQUEST") from exc
    if not isinstance(body, dict):
        raise EngineError("请求体必须是 JSON 对象", "BAD_REQUEST")
    return body


async def _parse_payload(request: Request) -> tuple[dict, Path | None]:
    """同时兼容 JSON 与 multipart/form-data 两种提交方式。

    multipart 用于「临时上传参考音频」，JSON 用于音色库已有的场景。
    """
    content_type = (request.headers.get("content-type") or "").lower()
    tmp_path: Path | None = None

    if "multipart/form-data" in content_type:
        form = await request.form()
        raw = form.get("payload")
        if not raw:
            raise EngineError("缺少 payload 字段", "BAD_REQUEST")
        try:
            payload = json.loads(raw) if isinstance(raw, str) else dict(raw)
        except (json.JSONDecodeError, UnicodeDecodeError, TypeError, ValueError) as exc:
            raise EngineError(f"payload 字段不是合法 JSON：{exc}", "BAD_REQUEST") from exc
        upload = form.get("prompt_wav") or form.get("file")
        if upload is not None and hasattr(upload, "read"):
            tmp_path = await _save_upload(upload)
        # 换音（vc）需要第二个上传：源音频（用户自己的录音）。
        # 路径直接塞进 payload，pipeline 会读 payload["source_wav"] 转给引擎。
        src_upload = form.get("source_wav") or form.get("source")
        if src_upload is not None and hasattr(src_upload, "read"):
            payload["source_wav"] = str(await _save_upload(src_upload))
    else:
        payload = await _json_body(request)

    if not isinstance(payload, dict):
        raise EngineError("payload 必须是 JSON 对象", "BAD_REQUEST")
    return payload, tmp_path


async def _save_upload(upload: UploadFile) -> Path:
    raw = await upload.read()
    if not raw:
        raise EngineError("上传的音频文件是空的", "EMPTY_UPLOAD")
    suffix = Path(upload.filename or "ref.wav").suffix or ".wav"
    # mkstemp 会返回一个已打开的文件描述符，必须显式关闭：
    # Windows 上未关闭的句柄会让后续 unlink 抛 WinError 32（另一个程序正在使用此文件）
    fd, tmp_name = tempfile.mkstemp(suffix=suffix, dir=str(TMP_DIR))
    os.close(fd)
    tmp = Path(tmp_name)
    tmp.write_bytes(raw)
    try:
        converted = tmp.with_suffix(".conv.wav")
        # 可能起 ffmpeg，是阻塞调用，放线程池
        await run_in_threadpool(audio.to_mono_wav, tmp, converted)  # 统一转成 wav，兼容 m4a/mp4/ogg
        tmp.unlink(missing_ok=True)
        return converted
    except Exception:
        tmp.unlink(missing_ok=True)
        raise


def _model_meta_or_400(model_id: str | None) -> dict:
    if not model_id:
        raise EngineError("缺少 model_id", "BAD_REQUEST")
    return engine.model_meta(model_id)


def _parse_tags(value: Any) -> list[str]:
    if isinstance(value, list):
        return [str(t).strip() for t in value if str(t).strip()][:12]
    return [t.strip() for t in str(value or "").split(",") if t.strip()][:12]


# ---------------------------------------------------------------- 基础

@app.get("/", response_class=HTMLResponse)
async def index() -> str:
    models = engine.models()
    rows = "".join(
        f"<tr><td>{m['name']}</td><td>{m['family']}</td><td>{m['sample_rate']} Hz</td>"
        f"<td>{m['size_mb']} MB</td><td>{'✅ 已加载' if m['loaded'] else '待加载'}</td></tr>"
        for m in models
    )
    return f"""<!doctype html><html lang="zh-CN"><head><meta charset="utf-8">
<title>OpenTTS</title><style>
body{{font-family:system-ui,"Microsoft YaHei",sans-serif;background:#111;color:#ddd;padding:40px;line-height:1.7}}
h1{{font-weight:600;margin-bottom:4px}} code{{background:#222;padding:2px 6px;border-radius:4px}}
table{{border-collapse:collapse;margin:20px 0}} th,td{{padding:8px 16px;border-bottom:1px solid #2a2a2a;text-align:left}}
th{{color:#888;font-weight:500}} a{{color:#5cc8ff}}
</style></head><body>
<h1>OpenTTS</h1>
<p>CosyVoice 本地语音合成服务 · <code>:{config.PORT}</code> · 已运行 {int(time.time()-STARTED_AT)} 秒</p>
<table><tr><th>模型</th><th>系列</th><th>采样率</th><th>体积</th><th>状态</th></tr>{rows}</table>
<p>接口文档：<a href="/docs">/docs</a> · 健康检查：<a href="/health">/health</a></p>
<p>创作台：<a href="http://127.0.0.1:{config.FRONTEND_PORT}">http://127.0.0.1:{config.FRONTEND_PORT}</a></p>
</body></html>"""


@app.get("/health")
async def health() -> dict:
    status = engine.status()
    return {
        "ok": True,
        "service": "opentts",
        "version": "1.0.0",
        "loaded_model": status["loaded_model"],
        "load_error": status.get("load_error"),
        "gpu": status["gpu"],
        "qwen_available": status.get("qwen_available"),
        "queue": jobs.stats(),
        "uptime_sec": int(time.time() - STARTED_AT),
    }


@app.get("/api/system")
async def system_info() -> dict:
    import platform

    return {
        "ok": True,
        "root": str(config.ROOT),
        "models_dir": str(config.MODELS_DIR),
        "data_dir": str(config.DATA_DIR),
        "device": "cuda" if _cuda() else "cpu",
        "torch": _torch_version(),
        "python": platform.python_version(),
        "ffmpeg": config.ffmpeg_path() is not None,
        "port": config.PORT,
        "frontend_port": config.FRONTEND_PORT,
    }


def _cuda() -> bool:
    try:
        import torch

        return bool(torch.cuda.is_available())
    except Exception:
        return False


def _torch_version() -> str:
    try:
        import torch

        return str(torch.__version__)
    except Exception:
        return "unknown"


# ---------------------------------------------------------------- 模型

@app.get("/api/models")
async def api_models() -> dict:
    return {"ok": True, "items": engine.models()}


@app.post("/api/models/{model_id}/load")
async def api_load_model(model_id: str) -> dict:
    # 加载 9GB 权重要 10~25 秒，同样不能占用事件循环
    info = await run_in_threadpool(engine.load, model_id)
    return {"ok": True, **info}


@app.post("/api/models/unload")
async def api_unload_model() -> dict:
    # unload 里要 gc + empty_cache + 通知 Qwen 服务卸载，同步调用会把事件循环
    # 堵住最多几十秒（期间 /health、/api/jobs 全部超时，前端会判成连接中断）
    await run_in_threadpool(engine.unload)
    return {"ok": True}


# ---------------------------------------------------------------- 音色库

def _voice_public(record: dict) -> dict:
    ref = store.voice_ref_path(record["id"])
    return {
        **record,
        "has_audio": ref.is_file(),
        "audio_url": f"/api/voices/{record['id']}/audio" if ref.is_file() else None,
    }


@app.get("/api/voices")
async def api_voices(model_id: str | None = Query(None)) -> dict:
    return {"ok": True, "items": [_voice_public(v) for v in store.list_voices(model_id)]}


@app.post("/api/voices", status_code=201)
async def api_create_voice(
    name: str = Form(...),
    model_id: str = Form(...),
    mode: str = Form("zero_shot"),
    prompt_text: str = Form(""),
    tags: str = Form(""),
    note: str = Form(""),
    file: UploadFile | None = File(None),
) -> dict:
    meta = _model_meta_or_400(model_id)
    family = meta["family"]
    if mode == "sft":
        raise EngineError("预置音色不需要注册，直接用 sft 模式选 spk_id", "BAD_REQUEST")
    if family == "cosyvoice":
        raise EngineError("CosyVoice1 不支持零样本克隆，请选择 CosyVoice2/3 模型", "BAD_MODE")

    name = (name or "").strip()
    if not name:
        raise EngineError("音色名不能为空", "BAD_REQUEST")
    if len(name) > 40:
        raise EngineError("音色名不能超过 40 字", "BAD_REQUEST")

    # 「描述音色」：没有音频，只有一段基础音色描述（只有 Qwen3-TTS 支持）
    if mode == "design":
        if family != "qwen3tts":
            raise EngineError(
                "描述音色只能用于 Qwen3-TTS（它是 VoiceDesign 变体的能力）",
                "BAD_MODE",
            )
        desc = (prompt_text or "").strip()
        if not desc:
            raise EngineError("描述音色必须填写音色描述", "PROMPT_TEXT_REQUIRED")
        record = store.add_voice({
            "name": name,
            "model_id": model_id,
            "family": family,
            "mode": "design",
            # 这里 prompt_text 存的是「基础音色描述」，合成时会与本次情绪拼起来
            "prompt_text": desc,
            "duration_sec": 0.0,
            "tags": _parse_tags(tags),
            "note": (note or "").strip(),
        })
        # 描述音色没有音频，但目录仍然要建：store.list_voices() 会把"目录不存在"的
        # 记录当成已被手工删除而过滤掉
        (config.VOICES_DIR / record["id"]).mkdir(parents=True, exist_ok=True)
        return {"ok": True, "item": _voice_public(record)}

    if mode == "zero_shot" and not (prompt_text or "").strip():
        raise EngineError("零样本克隆必须填写参考音频的文稿（逐字照抄）", "PROMPT_TEXT_REQUIRED")
    if file is None:
        raise EngineError("请上传参考音频", "AUDIO_REQUIRED")

    src = await _save_upload(file)
    try:
        # 解码可能走 ffmpeg（m4a/mp4/ogg），是阻塞子进程调用，不能占用事件循环
        samples, sr = await run_in_threadpool(audio.decode_any, src)
        duration = audio.duration_of(samples, sr)
        if duration < 1.5:
            raise EngineError(f"参考音频太短（{duration:.1f} 秒），至少 1.5 秒、推荐 5–10 秒", "AUDIO_TOO_SHORT")
        if duration > 30:
            raise EngineError(f"参考音频太长（{duration:.1f} 秒），必须 ≤30 秒（模型硬限制）", "AUDIO_TOO_LONG")

        # 先建记录拿到 id，再把参考音频落到该 id 的目录里
        record = store.add_voice(
            {
                "name": name,
                "model_id": model_id,
                "family": family,
                "mode": mode,
                "prompt_text": (prompt_text or "").strip(),
                "duration_sec": duration,
                "tags": _parse_tags(tags),
                "note": (note or "").strip(),
            }
        )
        voice_dir = config.VOICES_DIR / record["id"]
        voice_dir.mkdir(parents=True, exist_ok=True)
        ref_path = store.voice_ref_path(record["id"])
        audio.write_wav(ref_path, samples, sr)

        # Qwen3-TTS 没有"声纹缓存"这个概念：克隆时每次都把参考音频+文稿原样交给它，
        # 所以不需要（也不能）走 CosyVoice 的声纹注册流程
        if family != "qwen3tts":
            try:
                # 声纹提取要跑 ONNX，几百毫秒到几秒，同样放线程池
                await run_in_threadpool(
                    engine.register_voice, model_id, record["id"], record["prompt_text"], ref_path
                )
            except Exception:
                # 声纹提不出来就别留半成品记录
                store.delete_voice(record["id"])
                raise
        return {"ok": True, "item": _voice_public(record)}
    finally:
        src.unlink(missing_ok=True)


@app.patch("/api/voices/{voice_id}")
async def api_update_voice(voice_id: str, request: Request) -> dict:
    patch = await _json_body(request)
    item = store.update_voice(voice_id, patch)
    if not item:
        raise EngineError("音色不存在", "VOICE_NOT_FOUND")
    # 文稿改了要重算声纹，否则合成时用的是旧文稿的 token。
    # Qwen3-TTS 例外：它没有声纹缓存，每次合成都直接读音色记录里的文稿，
    # 这里再走一遍 register_voice 只会把当前模型卸掉、加载 Qwen 变体，然后失败。
    if (
        "prompt_text" in patch
        and patch["prompt_text"] is not None
        and item.get("family") != "qwen3tts"
    ):
        ref = store.voice_ref_path(voice_id)
        if ref.is_file():
            await run_in_threadpool(
                engine.register_voice, item["model_id"], voice_id, item["prompt_text"], ref
            )
    return {"ok": True, "item": _voice_public(item)}


@app.delete("/api/voices/{voice_id}")
async def api_delete_voice(voice_id: str) -> dict:
    if not store.delete_voice(voice_id):
        raise EngineError("音色不存在", "VOICE_NOT_FOUND")
    return {"ok": True}


@app.post("/api/voices/from-work")
async def api_voice_from_work(request: Request) -> dict:
    """把一段已有的合成结果「存为音色」。

    这是把多个 Qwen3-TTS 变体的能力**串起来**的关键：
      VoiceDesign（用文字描述生成声音）→ 挑一段满意的 → 存为音色（参考音频=它、文稿=它的原文）
      → 之后用 Base 克隆它念任意内容，不用再写描述。

    对 CosyVoice 同样有效（用 CV3 生成一段满意的话 → 存为音色 → 之后复用）。

    请求：{"work_id": "w_...", "name": "音色名", "model_id": "qwen3-tts-base", "tags": ""}
    """
    body = await _json_body(request)
    work_id = str(body.get("work_id") or "").strip()
    name = str(body.get("name") or "").strip()
    target_model = str(body.get("model_id") or "").strip()

    if not work_id:
        raise EngineError("缺少 work_id", "BAD_REQUEST")
    if not name:
        raise EngineError("请给音色起个名字", "BAD_REQUEST")
    if not target_model:
        raise EngineError("缺少 model_id（音色要挂在哪个模型下）", "BAD_REQUEST")

    work = store.get_work(work_id)
    if not work:
        raise EngineError("作品不存在", "WORK_NOT_FOUND")
    src = store.work_file(work_id)
    if not src.is_file():
        raise EngineError("作品音频文件丢失", "AUDIO_MISSING")

    meta = _model_meta_or_400(target_model)
    family = meta["family"]

    # CosyVoice 的参考音频硬限制 30 秒；Qwen 也按同一标准收，避免生成质量下降
    samples, sr = await run_in_threadpool(audio.decode_any, src)
    duration = audio.duration_of(samples, sr)
    if duration > 30:
        raise EngineError(
            f"这段音频 {duration:.1f} 秒，超过 30 秒上限。请选一段短一点的作品，"
            f"或先用任务队列合成 10 秒左右的样音。",
            "AUDIO_TOO_LONG",
        )
    if duration < 1.5:
        raise EngineError(f"这段音频只有 {duration:.1f} 秒，太短了（至少 1.5 秒）", "AUDIO_TOO_SHORT")

    tags = _parse_tags(body.get("tags"))
    if "设计音色" not in tags:
        tags.append("设计音色")

    record = store.add_voice({
        "name": name[:40],
        "model_id": target_model,
        "family": family,
        "mode": "zero_shot",
        # 把作品原文当作参考文稿——它是逐字准确的，正好满足克隆对文稿的要求
        "prompt_text": (work.get("text") or "").strip(),
        "duration_sec": duration,
        "tags": tags,
        "note": f"来自作品「{work.get('title') or work_id}」",
    })
    (config.VOICES_DIR / record["id"]).mkdir(parents=True, exist_ok=True)
    ref_path = store.voice_ref_path(record["id"])
    audio.write_wav(ref_path, samples, sr)

    if family != "qwen3tts":
        try:
            await run_in_threadpool(
                engine.register_voice, target_model, record["id"], record["prompt_text"], ref_path
            )
        except Exception:
            store.delete_voice(record["id"])
            raise

    return {"ok": True, "item": _voice_public(record)}


@app.get("/api/voices/{voice_id}/audio")
async def api_voice_audio(voice_id: str) -> Response:
    if not store.get_voice(voice_id):
        raise EngineError("音色不存在", "VOICE_NOT_FOUND")
    ref = store.voice_ref_path(voice_id)
    if not ref.is_file():
        raise EngineError("音色的参考音频不存在", "VOICE_AUDIO_MISSING")
    return Response(content=ref.read_bytes(), media_type="audio/wav")


# ---------------------------------------------------------------- 合成

def _wants_stream(payload: dict) -> bool:
    return payload.get("stream") is True


@app.post("/api/rewrite")
async def api_rewrite(request: Request) -> Response:
    """Qwen 重铸：把一段已有音频交给 Qwen3-TTS「照着说一遍」。

    为什么需要它：Qwen3-TTS 的质感明显更好，但它**没有 voice conversion**，
    没法直接"保留表演、替换音色"。折中办法是把那段音频当作 Qwen 的参考音频
    （ref_audio + ref_text = 同一句文稿），正文也用同一句——此时 Qwen 本质是在
    **复述这段参考**，节奏/情绪会跟着走，同时输出是 Qwen 自己的音质。

    代价（必须在文档和 UI 里说清）：
      - 不是真换音，属于"参考引导的重新演绎"，节奏会漂 5%~9%
      - 语气强度会衰减；越长漂得越多
      - 参考音频超过 30 秒会被模型拒（CosyVoice 的硬限制也影响这边的用法约定）

    请求：multipart
      file       音频（必填）
      payload    {"text": 该音频的逐字文稿, "title": 可选, "save_work": true}
    """
    form = await request.form()
    raw = form.get("payload")
    try:
        payload = json.loads(raw) if isinstance(raw, str) else dict(raw or {})
    except (json.JSONDecodeError, TypeError, ValueError) as exc:
        raise EngineError(f"payload 不是合法 JSON：{exc}", "BAD_REQUEST") from exc

    text = (payload.get("text") or "").strip()
    if not text:
        raise EngineError(
            "重铸需要这段音频的逐字文稿（Qwen 要靠它和参考对齐）", "TEXT_REQUIRED"
        )

    upload = form.get("file") or form.get("prompt_wav")
    if upload is None or not hasattr(upload, "read"):
        raise EngineError("重铸需要上传一段音频", "AUDIO_REQUIRED")

    tmp = await _save_upload(upload)
    try:
        # 关键：prompt_text 与 text 用同一句，Qwen 才会"复述"而不是"另说"
        spec = {
            "model_id": "qwen3-tts",
            "text": text,
            "mode": "zero_shot",
            "prompt_text": text,
            "speed": audio.safe_float(payload.get("speed"), 1.0),
            "seed": audio.safe_int(payload.get("seed"), 0),
        }
        samples, sr, meta = await run_in_threadpool(pipeline.synthesize_payload, spec, tmp)

        body, mime = await run_in_threadpool(audio.encode_audio, samples, sr, "wav")
        headers = {
            "X-Duration-Sec": f"{meta['duration_sec']:.2f}",
            "X-Rtf": f"{meta['rtf']:.3f}",
            "X-Model": _ascii_header(meta["model_id"]),
            "X-Voice": _ascii_header(meta.get("voice_name") or ""),
        }
        if payload.get("save_work"):
            title = (payload.get("title") or "").strip()
            if not title:
                title = "Qwen 重铸"
            params = {
                "speed": spec["speed"],
                "seed": spec["seed"],
                "split": "none",
                "gap_ms": 0,
                "text_frontend": True,
                "rewrite_of": payload.get("rewrite_of") or None,
            }
            work = pipeline.persist_work(
                samples, sr, meta, title, _parse_tags(payload.get("tags")), params
            )
            headers["X-Work-Id"] = work["id"]
        return Response(content=body, media_type=mime, headers=headers)
    finally:
        tmp.unlink(missing_ok=True)


@app.post("/api/tts")
async def api_tts(request: Request) -> Response:
    payload, tmp_path = await _parse_payload(request)
    try:
        # 必须走线程池：合成是几十秒的阻塞调用，直接在事件循环里跑会把整个服务堵死，
        # 期间连 /health 都进不来——前端就会误判"连接中断"（真实踩过）。
        samples, sr, meta = await run_in_threadpool(pipeline.synthesize_payload, payload, tmp_path)

        fmt = (payload.get("format") or "wav").lower()
        body, mime = await run_in_threadpool(audio.encode_audio, samples, sr, fmt)

        headers = {
            "X-Duration-Sec": f"{meta['duration_sec']:.2f}",
            "X-Rtf": f"{meta['rtf']:.3f}",
            "X-Model": _ascii_header(meta["model_id"]),
            "X-Voice": _ascii_header(meta.get("voice_name") or ""),
            "X-Seed": str(audio.safe_int(payload.get("seed"), 0)),
        }

        if payload.get("save_work"):
            params = {
                "speed": audio.safe_float(payload.get("speed"), 1.0),
                "seed": audio.safe_int(payload.get("seed"), 0),
                "split": payload.get("split") or "none",
                "gap_ms": 0,
                "text_frontend": payload.get("text_frontend", True) is not False,
            }
            work = pipeline.persist_work(samples, sr, meta, payload.get("title"), _parse_tags(payload.get("tags")), params)
            headers["X-Work-Id"] = work["id"]

        return Response(content=body, media_type=mime, headers=headers)
    finally:
        if tmp_path:
            tmp_path.unlink(missing_ok=True)
        # 换音的源音频也是临时文件，用完就删
        src = payload.get("source_wav")
        if src:
            try:
                Path(src).unlink(missing_ok=True)
            except OSError:
                pass


@app.post("/api/tts/stream")
async def api_tts_stream(request: Request) -> StreamingResponse:
    """裸 s16le PCM 流。为什么要裸流而不是 WAV 分块：

    WAV 头里的 RIFF/data 长度未知就无法正确封装，硬塞 0xFFFFFFFF 在部分播放器
    会被拒绝。裸 PCM + 单独的头告诉前端采样率，前端用 Web Audio 直接组装
    AudioBuffer 播放，零解码开销、首块即出声。
    """
    payload, tmp_path = await _parse_payload(request)
    model_id = payload.get("model_id")
    try:
        # 先做完能提前判定的校验：StreamingResponse 一旦发出 200 头就改不了状态码，
        # model_id 缺失 / 文本为空 / 音色不存在这些用户错误会退化成「200 + 空流」，
        # 前端只看到没声音，也不知道是自己选错了模型。
        #
        # 注意：这些推导（尤其 seed 的 int 转换）必须留在 try 里 —— 它们会因
        # 客户端传了奇怪的类型而抛错，抛在 try 外就既不清理临时音频、也变成 500。
        meta = await run_in_threadpool(_model_meta_or_400, model_id)
        text = (payload.get("text") or "").strip()
        if not text:
            raise EngineError("合成文本为空", "EMPTY_TEXT")
        mode = payload.get("mode") or "zero_shot"
        spk_id = (payload.get("spk_id") or "").strip() or None
        speed = audio.safe_float(payload.get("speed"), 1.0)
        seed = audio.safe_int(payload.get("seed"), 0)
        text_frontend = payload.get("text_frontend", True) is not False
        # resolve_voice 可能触发声纹注册（engine.ensure_spk → 加载模型），
        # 是几十秒的阻塞调用，必须放线程池，不能占着事件循环
        voice_id, voice_name, ref_path, ref_text, design_desc = await run_in_threadpool(
            pipeline.resolve_voice, payload, tmp_path
        )
        instruct = pipeline._compose_instruct(payload.get("instruct"), design_desc)
        sr = int(meta.get("sample_rate") or engine.sample_rate(model_id) or 24000)
    except Exception:
        # 校验失败时请求体里的临时音频没人接手，这里自己清
        if tmp_path:
            tmp_path.unlink(missing_ok=True)
        raise

    # speed != 1 与 stream 互斥（CosyVoice 内部 assert），这里提前告知前端
    degraded = abs(speed - 1.0) > 1e-6

    def gen():
        collected: list[np.ndarray] = []
        started = time.time()
        stop = threading.Event()
        q: queue.Queue = queue.Queue(maxsize=max(1, config.STREAM_MAX_QUEUE))

        def put(item: object) -> bool:
            """带取消的入队：队列满时不能永久阻塞，否则客户端断开后线程会卡死。"""
            while True:
                try:
                    q.put(item, timeout=0.25)
                    return True
                except queue.Full:
                    if stop.is_set():
                        return False

        def producer() -> None:
            chunks = None
            try:
                # 生成放在独立线程里执行：GPU_LOCK 在 engine 的生成器内部持有，
                # 若在 HTTP 生成器里边 yield 边持有，客户端读得慢就会把整张卡锁住，
                # 而且 RLock 要求同线程释放。这里让生产线程自己进/出临界区。
                chunks = engine.synthesize(
                    model_id=model_id,
                    text=text,
                    mode=mode,
                    voice_id=voice_id or None,
                    spk_id=spk_id,
                    prompt_text=ref_text or None,
                    prompt_wav=ref_path,
                    instruct=instruct,
                    speed=speed,
                    seed=seed,
                    text_frontend=text_frontend,
                    stream=True,
                )
                for arr in chunks:
                    if not put((False, arr)):
                        return
                put((False, None))
            except BaseException as exc:  # noqa: BLE001
                log.error("流式合成失败：%s", exc)
                put((True, exc))
            finally:
                # 客户端中途断开时由生产线程自己 close：GPU_LOCK 是在本线程
                # acquire 的，必须同线程 release（RLock 不允许跨线程释放）
                if stop.is_set() and chunks is not None:
                    try:
                        chunks.close()
                    except Exception:
                        pass

        threading.Thread(target=producer, name="opentts-stream", daemon=True).start()
        try:
            while True:
                is_error, item = q.get()
                if is_error:
                    raise item
                if item is None:
                    break
                # 流式也要能归档：边发边攒，正常结束后统一落盘。
                # 攒的是 float32 单声道，24kHz 约 96 KB/秒，长文本也就几十 MB。
                collected.append(item)
                yield audio.to_int16_bytes(item)

            # 只有生成器被正常耗尽才会走到这里（客户端中途断开则直接跳 finally），
            # 避免把半截音频存成作品。
            if collected and payload.get("save_work"):
                samples = np.concatenate(collected) if len(collected) > 1 else collected[0]
                elapsed = time.time() - started
                duration = audio.duration_of(samples, sr)
                work_meta = {
                    "model_id": model_id,
                    "mode": mode,
                    "voice_id": voice_id or None,
                    "voice_name": voice_name or None,
                    "text": text,
                    "instruct": payload.get("instruct") or None,
                    "duration_sec": duration,
                    "rtf": round(elapsed / duration, 3) if duration else 0.0,
                    "segments": 1,
                }
                params = {
                    "speed": speed,
                    "seed": seed,
                    "split": "none",
                    "gap_ms": 0,
                    "text_frontend": text_frontend,
                    "streamed": True,
                }
                pipeline.persist_work(
                    samples, sr, work_meta, payload.get("title"), _parse_tags(payload.get("tags")), params
                )
        finally:
            stop.set()
            if tmp_path:
                tmp_path.unlink(missing_ok=True)

    headers = {
        "X-Sample-Rate": str(sr),
        "X-Channels": "1",
        "X-Format": "s16le",
        "Cache-Control": "no-store",
        "X-Speed-Degraded": "1" if degraded else "0",
    }
    return StreamingResponse(gen(), media_type="audio/pcm", headers=headers)


# ---------------------------------------------------------------- 任务队列

@app.post("/api/jobs")
async def api_create_job(request: Request) -> dict:
    payload, tmp_path = await _parse_payload(request)
    model_id = payload.get("model_id")
    _model_meta_or_400(model_id)
    text = (payload.get("text") or "").strip()
    if not text:
        raise EngineError("合成文本为空", "EMPTY_TEXT")

    # 临时参考音频要留到这个任务跑完，所以复制一份带任务前缀的文件
    keep_path: str | None = None
    if tmp_path:
        # 唯一名：毫秒时间戳在同一毫秒并发提交时会互相覆盖，
        # 前一个排队任务的参考音频会被换成后一个人的声音
        keep = TMP_DIR / f"job_{uuid.uuid4().hex}.wav"
        keep.write_bytes(tmp_path.read_bytes())
        keep_path = str(keep)
        tmp_path.unlink(missing_ok=True)

    spec = {
        "model_id": model_id,
        "text": text,
        "mode": payload.get("mode") or "zero_shot",
        "voice_id": payload.get("voice_id"),
        "spk_id": payload.get("spk_id"),
        "prompt_text": payload.get("prompt_text"),
        "instruct": payload.get("instruct"),
        "speed": payload.get("speed", 1.0),
        "seed": payload.get("seed", 0),
        "split": payload.get("split") or "auto",
        "gap_ms": payload.get("gap_ms", 250),
        "title": payload.get("title"),
        "tags": _parse_tags(payload.get("tags")),
        "text_frontend": payload.get("text_frontend", True),
        # 台词本：逐行指令（与分段一一对应）
        "line_instructs": payload.get("line_instructs") if isinstance(payload.get("line_instructs"), list) else [],
    }
    job = jobs.submit(spec, keep_path)
    from engine import split_text

    return {"ok": True, "job_id": job.id, "segments": len(split_text(text, spec["split"], config.MAX_SEGMENT_CHARS))}


@app.get("/api/jobs")
async def api_list_jobs() -> dict:
    return {"ok": True, "items": jobs.list()}


@app.post("/api/jobs/{job_id}/cancel")
async def api_cancel_job(job_id: str) -> dict:
    if not jobs.cancel(job_id):
        raise EngineError("任务不存在或已结束", "JOB_NOT_FOUND")
    return {"ok": True}


@app.delete("/api/jobs/{job_id}")
async def api_delete_job(job_id: str) -> dict:
    if not jobs.delete(job_id):
        raise EngineError("只能删除已结束的任务", "JOB_NOT_DELETABLE")
    return {"ok": True}


# ---------------------------------------------------------------- 作品库

@app.get("/api/works")
async def api_works(limit: int = 50, offset: int = 0, q: str = "") -> dict:
    total, items = store.list_works(limit=max(1, min(limit, 200)), offset=max(0, offset), query=q)
    for it in items:
        it["audio_url"] = f"/api/works/{it['id']}/audio"
    return {"ok": True, "total": total, "items": items}


@app.get("/api/works/{work_id}/audio")
async def api_work_audio(work_id: str, download: int = 0) -> Response:
    # 必须先按记录校验：work_file() 会把 id 拼进路径，只靠 is_file() 判断
    # 会放过 '..\..\vendor\...' 这类穿越写法
    work = store.get_work(work_id)
    if not work:
        raise EngineError("作品不存在", "WORK_NOT_FOUND")
    path = store.work_file(work_id)
    if not path.is_file():
        raise EngineError("音频文件不存在，可能已被删除", "AUDIO_MISSING")
    headers = {}
    if download:
        name = urllib.parse.quote(f"{work.get('title') or work_id}.wav")
        headers["Content-Disposition"] = f"attachment; filename*=UTF-8''{name}"
    return Response(content=path.read_bytes(), media_type="audio/wav", headers=headers)


@app.patch("/api/works/{work_id}")
async def api_update_work(work_id: str, request: Request) -> dict:
    patch = await _json_body(request)
    if "tags" in patch:
        patch["tags"] = _parse_tags(patch["tags"])
    item = store.update_work(work_id, patch)
    if not item:
        raise EngineError("作品不存在", "WORK_NOT_FOUND")
    item["audio_url"] = f"/api/works/{item['id']}/audio"
    return {"ok": True, "item": item}


@app.delete("/api/works/{work_id}")
async def api_delete_work(work_id: str) -> dict:
    if not store.delete_work(work_id):
        raise EngineError("作品不存在", "WORK_NOT_FOUND")
    return {"ok": True}


# ---------------------------------------------------------------- 预置指令

@app.get("/api/instruct/presets")
async def api_presets(family: str = Query("cosyvoice3")) -> dict:
    # compose 是多类别组合时的拼接规则（CV3 只能有一个 <|endofprompt|>，
    # 所以客户端不能把多条完整 text 直接相连，必须用 fragment + 这个规则拼）
    return {
        "ok": True,
        "items": presets.presets(family),
        "compose": presets.compose_rule(family),
    }


# ---------------------------------------------------------------- LLM 助手

@app.get("/api/llm")
async def api_llm_config() -> dict:
    return {"ok": True, **llm.public_config()}


@app.put("/api/llm")
async def api_llm_save(request: Request) -> dict:
    body = await _json_body(request)
    # 空字符串表示"保持不变"，方便前端不回传明文 api_key
    patch = {k: v for k, v in (body or {}).items() if k in {"base_url", "api_key", "model", "temperature", "timeout"}}
    if patch.get("api_key") == "":
        patch.pop("api_key", None)
    if body.get("clear_key") is True:
        patch["api_key"] = ""
    llm.save_config(patch)
    return {"ok": True, **llm.public_config()}


@app.post("/api/llm/test")
async def api_llm_test() -> dict:
    try:
        info = await run_in_threadpool(llm.test_connection)
    except llm.LLMError as exc:
        raise EngineError(exc.message, exc.code) from exc
    return {"ok": True, **info}


@app.post("/api/llm/instruct")
async def api_llm_instruct(request: Request) -> dict:
    body = await _json_body(request)
    text = str(body.get("text") or "").strip()
    target = str(body.get("target") or "instruct")
    hint = str(body.get("hint") or "")
    try:
        out = await run_in_threadpool(llm.suggest_instruct, text, target, hint)
    except llm.LLMError as exc:
        raise EngineError(exc.message, exc.code) from exc
    return {"ok": True, **out}


@app.post("/api/llm/polish")
async def api_llm_polish(request: Request) -> dict:
    """润色已有指令（手写的也行）。"""
    body = await _json_body(request)
    instruct = str(body.get("instruct") or "").strip()
    context = str(body.get("context") or "")
    try:
        out = await run_in_threadpool(llm.polish_instruct, instruct, context)
    except llm.LLMError as exc:
        raise EngineError(exc.message, exc.code) from exc
    return {"ok": True, **out}


@app.post("/api/llm/instruct-batch")
async def api_llm_instruct_batch(request: Request) -> dict:
    """台词本：为每一行单独生成指令。"""
    body = await _json_body(request)
    lines = body.get("lines")
    if not isinstance(lines, list):
        lines = [ln for ln in str(body.get("text") or "").splitlines() if ln.strip()]
    hint = str(body.get("hint") or "")
    try:
        out = await run_in_threadpool(llm.suggested_line_instructs, lines, hint)
    except llm.LLMError as exc:
        raise EngineError(exc.message, exc.code) from exc
    return {"ok": True, **out}


# ---------------------------------------------------------------- OpenAI 兼容

def _check_api_key(request: Request) -> None:
    if not config.API_KEY:
        return
    auth = request.headers.get("authorization") or ""
    token = auth[7:].strip() if auth.lower().startswith("bearer ") else ""
    if token != config.API_KEY:
        raise EngineError("API Key 不正确", "UNAUTHORIZED")


@app.get("/v1/models")
async def v1_models(request: Request) -> dict:
    _check_api_key(request)
    created = int(STARTED_AT)
    data = [
        {
            "id": m["id"],
            "object": "model",
            "created": created,
            "owned_by": "local",
            "type": "audio",
            "name": m["name"],
            "capabilities": m["capabilities"],
        }
        for m in engine.models()
    ]
    return {"object": "list", "data": data}


@app.get("/v1/audio/voices")
async def v1_voices(request: Request, model: str | None = Query(None)) -> dict:
    """列出可用音色，供第三方在标准协议前缀下发现 voice 该填什么。

    OpenAI 规范里 voice 是固定枚举（alloy/echo/nova…），没有"克隆音色"的概念，
    所以它没有对应的发现接口。第三方接入时必然会问「voice 填什么」——
    让它去 /api/voices 是跨协议的，体验很割裂。

    这里的路径放在 /v1 下、形状模仿 OpenAI 的 list 结构，但字段是本项目自己的。
    属于非标准扩展：标准客户端不会调它，不影响兼容性；接入方调它则能拿到 id 和名称。
    """
    _check_api_key(request)
    voices = store.list_voices(model)
    data = []
    for v in voices:
        data.append({
            "id": v["id"],
            "object": "voice",
            "name": v.get("name"),
            "model": v.get("model_id"),
            "family": v.get("family"),
            "mode": v.get("mode"),
            "duration_sec": v.get("duration_sec"),
            "tags": v.get("tags") or [],
            "used_count": v.get("used_count") or 0,
            "created_at": v.get("created_at"),
        })
    # 预置音色（只有 CosyVoice-300M-SFT 有）也要列出来 —— 它们的 voice 值就是音色名本身
    for m in engine.models():
        if model and m["id"] != model:
            continue
        for spk in (m.get("preset_spks") or []):
            data.append({
                "id": spk, "object": "voice", "name": spk, "model": m["id"],
                "family": m["family"], "mode": "sft", "preset": True,
            })
    return {"object": "list", "data": data}


@app.post("/v1/audio/speech")
async def v1_speech(request: Request) -> Response:
    _check_api_key(request)
    body = await _json_body(request)

    model_id = body.get("model") or ""
    text = (body.get("input") or "").strip()
    if not text:
        raise EngineError("input 不能为空", "EMPTY_TEXT", 400)
    meta = _model_meta_or_400(model_id)

    voice = (body.get("voice") or "").strip()
    voice_id = ""
    spk_id = None
    prompt_text = body.get("prompt_text")

    # voice 可以是音色 id、音色名、或（CV1 的）预置 spk 名
    if voice:
        for v in store.list_voices(model_id):
            if voice in {v["id"], v.get("name")}:
                voice_id = v["id"]
                break
        if not voice_id:
            if voice in (meta.get("preset_spks") or []):
                spk_id = voice
            else:
                raise EngineError(f"找不到音色「{voice}」。可用：/api/voices 里列出的 id 或 name", "VOICE_NOT_FOUND")

    if not voice_id and not spk_id:
        available = store.list_voices(model_id)
        if available:
            voice_id = available[0]["id"]
        elif meta.get("preset_spks"):
            spk_id = meta["preset_spks"][0]
        else:
            raise EngineError(
                "这个模型还没有任何音色。先用 /api/voices 注册一个音色，"
                "或在 voice 字段传预置音色名",
                "VOICE_REQUIRED",
            )

    # 模式推断：有 instruct → instruct；有 spk → sft；否则零样本
    mode = body.get("mode")
    if not mode:
        if body.get("instruct"):
            mode = "instruct"
        elif spk_id:
            mode = "sft"
        elif prompt_text:
            mode = "zero_shot"
        else:
            mode = "zero_shot"

    payload = {
        "model_id": model_id,
        "text": text,
        "mode": mode,
        "voice_id": voice_id or None,
        "spk_id": spk_id,
        "prompt_text": prompt_text,
        "instruct": body.get("instruct"),
        "speed": body.get("speed", 1.0),
        "seed": body.get("seed", 0),
        "text_frontend": body.get("text_frontend", True),
    }

    samples, sr, out_meta = await run_in_threadpool(pipeline.synthesize_payload, payload, None)
    fmt = (body.get("response_format") or "wav").lower()
    if fmt == "pcm":
        return Response(content=audio.to_int16_bytes(samples), media_type="audio/pcm")
    if fmt in {"aac"} and not config.ffmpeg_path():
        fmt = "wav"
    body_bytes, mime = await run_in_threadpool(audio.encode_audio, samples, sr, fmt)
    return Response(
        content=body_bytes,
        media_type=mime,
        headers={"X-Duration-Sec": f"{out_meta['duration_sec']:.2f}", "X-Rtf": f"{out_meta['rtf']:.3f}"},
    )


@app.post("/v1/audio/transcriptions")
async def v1_transcriptions(_: Request) -> JSONResponse:
    return JSONResponse(
        status_code=501,
        content={
            "ok": False,
            "error": {
                "code": "NOT_IMPLEMENTED",
                "message": "本服务只做语音合成（TTS），不做语音识别。需要 ASR 请另配 SenseVoice/FunASR。",
            },
        },
    )


# ---------------------------------------------------------------- 入口

def main() -> None:
    if not config.cosyvoice_available():
        log.error(f"找不到 CosyVoice 源码目录：{config.VENDOR_DIR}")
    log.info("=" * 64)
    log.info(f"  OpenTTS  API      http://127.0.0.1:{config.PORT}")
    log.info(f"  创作台            http://127.0.0.1:{config.FRONTEND_PORT}")
    log.info(f"  模型目录          {config.MODELS_DIR}")
    log.info(f"  数据目录          {config.DATA_DIR}")
    found = [m["id"] for m in engine.models()]
    log.info(f"  发现模型          {', '.join(found) if found else '（无，先跑 download_models.py）'}")
    log.info("=" * 64)

    if os.environ.get("OPENTTS_PRELOAD", "").strip().lower() in {"1", "true", "yes"}:
        try:
            first = found[0] if found else None
            if first:
                log.info(f"预热加载 {first} ...")
                engine.load(first)
        except Exception as exc:  # noqa: BLE001
            log.warning(f"预热失败（不影响使用，首次合成会再试）：{exc}")

    uvicorn.run(app, host="127.0.0.1", port=config.PORT, log_level="info", access_log=False)


if __name__ == "__main__":
    main()
