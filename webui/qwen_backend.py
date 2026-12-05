"""
Qwen3-TTS 后端适配层。

主桥接服务（env, transformers 4.51.3）与 Qwen3-TTS 服务（env-qwen, transformers 4.57.3）
是两个进程、两个环境，通过 HTTP 通信。本模块是桥接侧的唯一出口。

## 为什么要在 engine 里统一路由

`engine.synthesize()` 是上层（pipeline / server / jobs）唯一的合成入口，
把 Qwen 的分支塞进它，`/api/tts`、`/api/jobs`、`/v1/audio/speech`、作品库、
音色库全都自动支持，不需要逐个改。

## 显存互斥

6GB 卡上 CosyVoice3 占 4.56GB、Qwen3-TTS 1.7B 占 5.5GB，**不可能共存**。
约定：谁要跑，谁先把对方卸掉。engine 在加载本地模型前会调 `unload()` 卸掉 Qwen，
在加载 Qwen 前会先卸掉本地模型。

## 服务不可用时的行为

Qwen 服务没启动（或崩了）时，`probe()` 返回 None，模型列表里就不会出现 Qwen，
其余功能完全不受影响——不引入新的失败点。
"""
from __future__ import annotations

import io
import json
import time
from typing import Any

import numpy as np
import requests
import soundfile as sf

BASE = "http://127.0.0.1:8193"
TIMEOUT_PROBE = 1.5
TIMEOUT_LOAD = 600
TIMEOUT_TTS = 900

# 服务侧的模型 key → 对外展示信息
MODEL_DEFS: dict[str, dict] = {
    "customvoice": {
        "id": "qwen3-tts-customvoice",
        "name": "Qwen3-TTS-1.7B-CustomVoice",
        "size_mb": 4311,
        "capabilities": ["sft", "instruct"],
        "note": "9 个内置音色（含四川/北京话）· 指令控制 · 不能克隆",
    },
    "base": {
        "id": "qwen3-tts-base",
        "name": "Qwen3-TTS-1.7B-Base",
        "size_mb": 4320,
        "capabilities": ["zero_shot", "cross_lingual"],
        "note": "3 秒克隆 · 无内置音色 · 不支持指令",
    },
    "voicedesign": {
        "id": "qwen3-tts-voicedesign",
        "name": "Qwen3-TTS-1.7B-VoiceDesign",
        "size_mb": 4320,
        "capabilities": ["instruct"],
        "note": "用一段文字描述音色（年龄/性别/口音/情绪/语速）· 不支持克隆",
    },
}

# speaker 的展示名 → 服务端实际接受的值。
# README 里的 9 个音色，标注了官方描述里提到方言的两个。
SPEAKERS: dict[str, str] = {
    "Vivian·中文女（明亮）": "vivian",
    "Serena·中文女（温暖）": "serena",
    "Uncle_Fu·中文男（低沉）": "uncle_fu",
    "Dylan·北京话男": "dylan",
    "Eric·四川话男": "eric",
    "Ryan·英文男": "ryan",
    "Aiden·英文男（美式）": "aiden",
    "Ono_Anna·日语女": "ono_anna",
    "Sohee·韩语女": "sohee",
}
SPEAKER_LOOKUP = {v: k for k, v in SPEAKERS.items()}   # 实际值 -> 展示名（仅用于回显）

_probe_cache: dict[str, Any] = {"at": 0.0, "data": None}


def probe(force: bool = False) -> dict | None:
    """探测 Qwen 服务。带 2 秒缓存，避免健康检查把主服务拖慢。"""
    now = time.time()
    if not force and now - _probe_cache["at"] < 2.0:
        return _probe_cache["data"]
    data = None
    try:
        r = requests.get(f"{BASE}/health", timeout=TIMEOUT_PROBE)
        if r.status_code == 200:
            j = r.json()
            if j.get("ok"):
                data = j
    except Exception:
        data = None
    _probe_cache["at"] = now
    _probe_cache["data"] = data
    return data


def available() -> bool:
    return probe() is not None


def loaded_key() -> str | None:
    j = probe()
    return (j or {}).get("loaded")


def models() -> list[dict]:
    """把 Qwen 服务上可用的模型转成与 discover_models() 一致的描述。"""
    j = probe()
    if not j:
        return []
    installed = set(j.get("installed") or [])
    out: list[dict] = []
    for key, d in MODEL_DEFS.items():
        if key not in installed:
            continue
        # 只有真正下载过的才列出来（服务端 /health 不会告诉我们目录是否存在，
        # 所以这里用目录探测兜底）
        out.append({
            "id": d["id"],
            "name": d["name"],
            "dir": f"qwen:{key}",
            "family": "qwen3tts",
            "sample_rate": 24000,
            "size_mb": d["size_mb"],
            "capabilities": list(d["capabilities"]),
            "preset_spks": list(SPEAKERS.keys()) if key == "customvoice" else [],
            "supports_stream": False,
            "supports_speed": False,
            "note": d["note"],
            "loaded": j.get("loaded") == key,
            "backend": "qwen",
        })
    return out


def model_by_id(model_id: str) -> dict | None:
    for m in models():
        if m["id"] == model_id:
            return m
    return None


def key_of(model_id: str) -> str | None:
    for key, d in MODEL_DEFS.items():
        if d["id"] == model_id:
            return key
    return None


def load(model_id: str) -> dict:
    key = key_of(model_id)
    if not key:
        raise ValueError(f"未知 Qwen 模型：{model_id}")
    r = requests.post(f"{BASE}/load", json={"model": key}, timeout=TIMEOUT_LOAD)
    if r.status_code != 200:
        raise RuntimeError(f"Qwen 服务加载失败：{r.text[:300]}")
    _probe_cache["at"] = 0.0
    return r.json()


def unload() -> None:
    """让 Qwen 服务释放显存。服务不可用时静默返回。"""
    try:
        requests.post(f"{BASE}/unload", timeout=30)
        _probe_cache["at"] = 0.0
    except Exception:
        pass


def synthesize(
    model_id: str,
    *,
    text: str,
    mode: str,
    spk_id: str | None = None,
    instruct: str | None = None,
    ref_audio: str | None = None,
    ref_text: str | None = None,
    language: str = "Auto",
) -> tuple[np.ndarray, int, dict]:
    """调 Qwen 服务合成，返回 (波形, 采样率, 元信息)，与 pipeline 的约定一致。"""
    key = key_of(model_id) or "customvoice"
    payload: dict[str, Any] = {
        "model": key,
        "text": text,
        "language": language,
    }
    # VoiceDesign 走独立的生成方法：音色由 instruct 描述决定，不传 speaker/参考音频
    if key == "voicedesign":
        payload["mode"] = "design"

    # spk_id 一般是展示名（"Eric·四川话男"），要转成服务端认识的值（"eric"）。
    # 如果前端/第三方直接传了实际值，也原样透传。
    spk_raw = (spk_id or "").strip()
    speaker = SPEAKERS.get(spk_raw, spk_raw)
    if speaker:
        payload["speaker"] = speaker

    if instruct:
        # Qwen3-TTS 的 instruct 是普通自然语言，不需要 CV3 那套 <|endofprompt|> 包装
        payload["instruct"] = instruct.strip()

    if ref_audio:
        payload["ref_audio"] = ref_audio
        if ref_text:
            payload["ref_text"] = ref_text

    started = time.time()
    r = requests.post(
        f"{BASE}/tts",
        files={"payload": (None, json.dumps(payload, ensure_ascii=False))},
        timeout=TIMEOUT_TTS,
    )
    elapsed = time.time() - started
    if r.status_code != 200:
        try:
            msg = r.json().get("error", {}).get("message", r.text[:300])
        except Exception:
            msg = r.text[:300]
        raise RuntimeError(f"Qwen3-TTS 合成失败：{msg}")

    data, sr = sf.read(io.BytesIO(r.content), dtype="float32", always_2d=True)
    audio = data.mean(axis=1)
    duration = len(audio) / float(sr)
    meta = {
        "duration_sec": round(duration, 3),
        "elapsed_sec": round(elapsed, 2),
        "rtf": round(elapsed / duration, 3) if duration else 0.0,
        "speaker": payload.get("speaker") or "",
    }
    _probe_cache["at"] = 0.0
    return audio, int(sr), meta
