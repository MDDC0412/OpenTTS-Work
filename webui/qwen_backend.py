"""
Qwen3-TTS 后端适配层（对外只有**一个**模型条目，内部按能力路由到三个子变体）。

主桥接服务（env, transformers 4.51.3）与 Qwen3-TTS 服务（env-qwen, transformers 4.57.3）
是两个进程、两个环境，通过 HTTP 通信。本模块是桥接侧的唯一出口。

## 为什么对外只暴露一个模型

Qwen3-TTS 把能力拆成了三个互不兼容的变体（权重不共享、方法签名不同）：

    Base         generate_voice_clone   参考音频 → 克隆        （无 instruct）
    VoiceDesign  generate_voice_design  文字描述 → 造音色      （无参考音频）
    CustomVoice  generate_custom_voice  内置音色 + instruct    （无克隆）

对用户来说"选哪个变体"是实现细节，他要的是"我用什么功能"。所以这里对外只给一个
`qwen3-tts`，由 `route_key()` 按 mode/音色/参考音频自动挑变体：

    参考音频（zero_shot / cross_lingual）  → base
    sft（选了内置音色）                   → customvoice
    instruct + 选了内置音色               → customvoice
    instruct + 没选音色（纯文字描述）      → voicedesign

切换子变体要重新加载权重（约 7 秒），但前端是惰性加载，只在真正合成时才付这个代价。

## 显存互斥

6GB 卡上 CosyVoice3 占 4.56GB、Qwen3-TTS 任一变体约占 5.5GB，不可能共存。
engine 在加载本地模型前会调 `unload()`，加载 Qwen 前会先卸掉本地模型。
"""
from __future__ import annotations

import io
import json
import time
from typing import Any

import numpy as np
import requests
import soundfile as sf

BASE_URL = "http://127.0.0.1:8193"
TIMEOUT_PROBE = 1.5
TIMEOUT_LOAD = 600
TIMEOUT_TTS = 900
TIMEOUT_UNLOAD = 5

# 对外唯一模型 id
MODEL_ID = "qwen3-tts"

# 子变体（服务端 key）→ 本地信息
VARIANTS: dict[str, dict] = {
    "base": {
        "dir": "Qwen3-TTS-12Hz-1.7B-Base",
        "size_mb": 4334,
        "label": "3 秒克隆",
    },
    "voicedesign": {
        "dir": "Qwen3-TTS-12Hz-1.7B-VoiceDesign",
        "size_mb": 4334,
        "label": "文字描述音色",
    },
    "customvoice": {
        "dir": "Qwen3-TTS-12Hz-1.7B-CustomVoice",
        "size_mb": 4311,
        "label": "9 个内置音色 + 指令",
    },
}

# speaker 的展示名 → 服务端实际接受的值（README 里的 9 个内置音色）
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

_probe_cache: dict[str, Any] = {"at": 0.0, "data": None}


# ---------------------------------------------------------------- 服务探测

def probe(force: bool = False) -> dict | None:
    """探测 Qwen 服务。带 2 秒缓存，避免健康检查把主服务拖慢。"""
    now = time.time()
    if not force and now - _probe_cache["at"] < 2.0:
        return _probe_cache["data"]
    data = None
    try:
        r = requests.get(f"{BASE_URL}/health", timeout=TIMEOUT_PROBE)
        if r.status_code == 200:
            j = r.json()
            if j.get("ok"):
                data = j
    except Exception:
        data = None
    _probe_cache["at"] = now
    _probe_cache["data"] = data
    return data


def installed() -> set[str]:
    j = probe()
    return set((j or {}).get("installed") or [])


def available() -> bool:
    return probe() is not None


def loaded_variant() -> str | None:
    return (probe() or {}).get("loaded")


def is_ours(model_id: str) -> bool:
    return model_id == MODEL_ID


# ---------------------------------------------------------------- 模型描述

def models() -> list[dict]:
    """对外只返回一个 `qwen3-tts`，能力是已安装子变体的并集。"""
    j = probe()
    if not j:
        return []
    have = set(j.get("installed") or [])
    if not have:
        return []

    caps: list[str] = []
    labels: list[str] = []
    size = 0
    if "base" in have:
        caps += ["zero_shot", "cross_lingual"]
        labels.append(VARIANTS["base"]["label"])
        size += VARIANTS["base"]["size_mb"]
    if "voicedesign" in have:
        caps += ["instruct"]
        labels.append(VARIANTS["voicedesign"]["label"])
        size += VARIANTS["voicedesign"]["size_mb"]
    if "customvoice" in have:
        caps += ["sft"]
        if "instruct" not in caps:
            caps.append("instruct")
        labels.append(VARIANTS["customvoice"]["label"])
        size += VARIANTS["customvoice"]["size_mb"]

    # 去重保序
    seen: set[str] = set()
    caps = [c for c in caps if not (c in seen or seen.add(c))]

    return [{
        "id": MODEL_ID,
        "name": "Qwen3-TTS-1.7B",
        "dir": "qwen:" + "+".join(sorted(have)),
        "family": "qwen3tts",
        "sample_rate": 24000,
        "size_mb": size,
        "capabilities": caps,
        "preset_spks": list(SPEAKERS.keys()) if "customvoice" in have else [],
        "supports_stream": False,
        "supports_speed": False,
        "note": " · ".join(labels) + "（按功能自动选用对应变体）",
        "loaded": j.get("loaded") is not None,
        "backend": "qwen",
    }]


def model_by_id(model_id: str) -> dict | None:
    for m in models():
        if m["id"] == model_id:
            return m
    return None


# ---------------------------------------------------------------- 路由

def route_key(mode: str, speaker: str | None, ref_audio: str | None) -> str:
    """按功能挑子变体。这就是「三个子模型按能力调用」的实现。

    参考音频（克隆音色 / 临时上传）优先级最高：只有 clone 分支会用到它。
    若先按 mode=='instruct' 判成 voicedesign，参考音频会被静默丢弃，用户选定的
    克隆音色会被当成一段「音色描述」，听起来完全是另一个人。

    注意：当前安装的 qwen_tts 里 generate_voice_clone 不吃 instruct（多传会被
    忽略），所以「克隆音色 + 情绪指令」只是保住音色、指令本身不生效；
    要情绪控制请用 CustomVoice（内置音色 + 指令）或 VoiceDesign（文字描述）。
    """
    if mode == "sft":
        return "customvoice"
    if ref_audio:
        return "base"
    if mode == "instruct":
        return "customvoice" if speaker else "voicedesign"
    return "voicedesign"


# ---------------------------------------------------------------- 加载

def load(prefer: str = "customvoice") -> dict:
    """预加载某个子变体（供「预加载」按钮用）。"""
    have = installed()
    key = prefer if prefer in have else ("base" if "base" in have else next(iter(have), ""))
    if not key:
        raise RuntimeError("没有已安装的 Qwen3-TTS 子变体")
    r = requests.post(f"{BASE_URL}/load", json={"model": key}, timeout=TIMEOUT_LOAD)
    if r.status_code != 200:
        raise RuntimeError(f"Qwen 服务加载失败：{r.text[:300]}")
    _probe_cache["at"] = 0.0
    return r.json()


def unload() -> None:
    try:
        # 卸载失败不该拖住主流程：对方卡死时 30 秒会让本服务的 /health 一起超时
        requests.post(f"{BASE_URL}/unload", timeout=TIMEOUT_UNLOAD)
        _probe_cache["at"] = 0.0
    except Exception:
        pass


# ---------------------------------------------------------------- 合成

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
    """按功能路由到对应子变体并合成，返回 (波形, 采样率, 元信息)。"""
    spk_raw = (spk_id or "").strip()
    speaker = SPEAKERS.get(spk_raw, spk_raw) or None
    ins = (instruct or "").strip() or None

    key = route_key(mode, speaker, ref_audio)
    have = installed()
    if key not in have:
        label = VARIANTS[key]["label"]
        raise RuntimeError(
            f"这个功能需要 Qwen3-TTS 的 {key} 变体（{label}），但它没有安装。"
            f"运行 download_models.py qwen-{key} 后重启服务。"
        )

    payload: dict[str, Any] = {"model": key, "text": text, "language": language}
    if key == "voicedesign":
        payload["mode"] = "design"
    if speaker:
        payload["speaker"] = speaker
    if ins and key != "base":
        # Base 的 generate_voice_clone 没有 instruct 参数，传了也没用
        payload["instruct"] = ins
    if ref_audio:
        payload["ref_audio"] = ref_audio
        if ref_text:
            payload["ref_text"] = ref_text

    started = time.time()
    r = requests.post(
        f"{BASE_URL}/tts",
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
        "variant": key,
        "speaker": speaker or "",
    }
    _probe_cache["at"] = 0.0
    return audio, int(sr), meta
