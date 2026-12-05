"""
合成编排层：把「前端请求」翻译成「引擎调用 + 落盘作品」。

server.py 与 jobs.py 共用这一层，保证一次性合成和批处理产出的作品记录结构一致。
"""
from __future__ import annotations

import time
from pathlib import Path
from typing import Any

import numpy as np

import audio
import config
import store
from engine import EngineError, engine, split_text


# ---------------------------------------------------------------- 参考音频解析

def resolve_voice(
    payload: dict, prompt_wav: Path | None
) -> tuple[str, str, Path | None, str, str | None]:
    """解析出 (voice_id, voice_name, 参考音频路径, 参考文稿, 音色描述)。

    三条来源优先级：显式上传的临时音频 > 音色库条目 > 预置音色。

    三种后端对"音色"的语义完全不同：
    - CosyVoice：优先用 spk2info 里的**声纹缓存**（快）；instruct 模式必须给文件路径，
      否则 instruct 文本会被缓存里的原文稿顶掉。
    - Qwen3-TTS Base：没有声纹缓存概念，每次把参考音频 + 文稿原样交给它做克隆。
    - Qwen3-TTS **描述音色**（mode="design"）：没有音频、没有声纹，
      存的是一段"基础音色描述"；每次合成时把描述 + 本次情绪拼成 VoiceDesign 的 instruct。
      这是路线 B —— Qwen 内部唯一能做"固定音色 + 可变情绪"的办法（近似）。
    """
    mode = payload.get("mode") or "zero_shot"
    voice_id = (payload.get("voice_id") or "").strip()
    model_id = payload.get("model_id") or ""
    if not model_id:
        raise EngineError("缺少 model_id，请先选择一个模型", "BAD_REQUEST")
    family = engine.model_meta(model_id)["family"]

    if prompt_wav is not None and Path(prompt_wav).is_file():
        return "", "临时音频", Path(prompt_wav), (payload.get("prompt_text") or "").strip(), None

    if voice_id:
        voice = store.get_voice(voice_id)
        if not voice:
            raise EngineError("音色不存在，可能已被删除", "VOICE_NOT_FOUND")
        if voice.get("model_id") != model_id:
            # 同家族内的音色可以通用（例如 Qwen Base 建的音色切到 CustomVoice 也能看到），
            # 真正不支持的模式会由 engine 给出更具体的报错；跨家族才直接拒绝。
            if (voice.get("family") or "") != family:
                raise EngineError(
                    f"音色「{voice.get('name')}」属于模型 {voice.get('model_id')}，当前模型是 "
                    f"{model_id}，声纹不通用",
                    "VOICE_MODEL_MISMATCH",
                )

        vname = voice.get("name") or voice_id
        transcript = (voice.get("prompt_text") or "").strip()

        # 描述音色：没有音频，只有一段基础描述
        if (voice.get("mode") or "") == "design":
            if family != "qwen3tts":
                raise EngineError("描述音色只能用于 Qwen3-TTS", "VOICE_MODEL_MISMATCH")
            return "", vname, None, "", transcript

        ref = store.voice_ref_path(voice_id)
        if not ref.is_file():
            raise EngineError("音色的参考音频丢失", "VOICE_AUDIO_MISSING")

        if family == "qwen3tts":
            # Qwen 克隆要 ref_audio + ref_text，直接给文件，不走声纹缓存
            return "", vname, ref, transcript, None

        if mode in {"instruct", "vc"} and family != "cosyvoice":
            # instruct：必须给路径，否则 instruct 被 spk2info 里的原文稿顶掉
            # vc：换音的前端直接读 prompt_wav 当"目标音色"，缓存里没有音频可用
            return "", vname, ref, transcript, None

        # 注册到「本次请求的模型」而不是音色当初的模型：同家族不同模型
        # （基准 CV3 / 微调 CV3）共用音色时，声纹必须落在当前模型才能命中
        engine.ensure_spk(voice, ref, model_id)
        return voice_id, vname, None, transcript, None

    return "", "", None, (payload.get("prompt_text") or "").strip(), None


# ---------------------------------------------------------------- 单次合成

def _compose_instruct(instruct_value: str | None, design_desc: str | None) -> str | None:
    """把「描述音色的基础描述」与「本次的指令」拼起来。

    - 普通模型：直接返回指令本身
    - 描述音色：`基础描述，本次指令`（音色锚定在前，情绪在后）
    """
    ins = (instruct_value or "").strip()
    desc = (design_desc or "").strip()
    if not desc:
        return ins or None
    if not ins:
        return desc
    # 避免末尾标点重复
    return desc.rstrip("。，,；;") + "，" + ins


def synthesize_payload(payload: dict, prompt_wav: Path | None) -> tuple[np.ndarray, int, dict]:
    """按 payload 合成，返回 (波形, 采样率, 元信息)。"""
    started = time.time()
    model_id = payload.get("model_id") or ""
    if not model_id:
        raise EngineError("缺少 model_id，请先选择一个模型", "BAD_REQUEST")
    mode = payload.get("mode") or "zero_shot"
    text = (payload.get("text") or "").strip()
    # 换音不需要文本：内容与韵律都来自源音频
    if not text and mode != "vc":
        raise EngineError("合成文本为空", "EMPTY_TEXT")

    voice_id, voice_name, ref_path, ref_text, design_desc = resolve_voice(payload, prompt_wav)

    spk_id = (payload.get("spk_id") or "").strip() or None
    if mode == "sft" and not spk_id:
        raise EngineError("预置音色模式必须选择一个音色", "SPK_REQUIRED")

    # 描述音色（路线 B）：基础描述 + 本次情绪/语速/自定义，拼成 VoiceDesign 的 instruct。
    # 这样音色由同一段描述锚定，只有情绪部分在变 —— Qwen 内部能做的近似"固定音色 + 可变情绪"。
    instruct = _compose_instruct(payload.get("instruct"), design_desc)

    chunks = list(
        engine.synthesize(
            model_id=model_id,
            text=text,
            mode=mode,
            voice_id=voice_id or None,
            spk_id=spk_id,
            prompt_text=ref_text or None,
            prompt_wav=ref_path,
            source_wav=payload.get("source_wav") or None,
            instruct=instruct,
            speed=audio.safe_float(payload.get("speed"), 1.0),
            seed=audio.safe_int(payload.get("seed"), 0),
            text_frontend=payload.get("text_frontend", True) is not False,
            stream=False,
        )
    )
    if not chunks:
        raise EngineError("模型没有输出任何音频", "EMPTY_AUDIO")

    samples = np.concatenate(chunks) if len(chunks) > 1 else chunks[0]
    sr = engine.sample_rate(model_id)
    elapsed = time.time() - started
    duration = audio.duration_of(samples, sr)

    meta = {
        "model_id": model_id,
        "mode": mode,
        "voice_id": voice_id,
        "voice_name": voice_name,
        "text": text,
        "instruct": payload.get("instruct") or None,
        "duration_sec": duration,
        "rtf": round(elapsed / duration, 3) if duration else 0.0,
        "elapsed_sec": round(elapsed, 2),
        "segments": 1,
        "sample_rate": sr,
    }
    return samples, sr, meta


# ---------------------------------------------------------------- 长文本 / 台词本

def synthesize_segments(
    payload: dict,
    prompt_wav: Path | None,
    on_progress: Any = None,
    should_cancel: Any = None,
) -> tuple[np.ndarray, int, dict]:
    """分段合成再拼接。on_progress(done, total) 用于任务队列进度。"""
    started = time.time()
    model_id = payload.get("model_id") or ""
    if not model_id:
        raise EngineError("缺少 model_id，请先选择一个模型", "BAD_REQUEST")
    mode = payload.get("mode") or "zero_shot"
    full_text = (payload.get("text") or "").strip()
    if not full_text:
        raise EngineError("合成文本为空", "EMPTY_TEXT")

    split_mode = payload.get("split") or "auto"
    segments = split_text(full_text, split_mode, config.MAX_SEGMENT_CHARS)
    if not segments:
        raise EngineError("分段后没有可合成内容", "EMPTY_TEXT")

    voice_id, voice_name, ref_path, ref_text, design_desc = resolve_voice(payload, prompt_wav)
    instruct = _compose_instruct(payload.get("instruct"), design_desc)
    # 台词本：每行一条指令（LLM 或用户逐行写的），按段序号取用
    line_instructs = payload.get("line_instructs")
    if not isinstance(line_instructs, list):
        line_instructs = []
    spk_id = (payload.get("spk_id") or "").strip() or None
    sr = engine.sample_rate(model_id)
    gap_ms = int(audio.safe_float(payload.get("gap_ms"), 250))
    speed = audio.safe_float(payload.get("speed"), 1.0)
    seed = audio.safe_int(payload.get("seed"), 0)
    text_frontend = payload.get("text_frontend", True) is not False

    parts: list[np.ndarray] = []
    for idx, seg in enumerate(segments):
        if should_cancel and should_cancel():
            raise EngineError("任务已取消", "CANCELED")
        seg_instruct = instruct
        if idx < len(line_instructs):
            per_line = str(line_instructs[idx] or "").strip()
            if per_line:
                seg_instruct = _compose_instruct(per_line, design_desc)
        chunks = list(
            engine.synthesize(
                model_id=model_id,
                text=seg,
                mode=mode,
                voice_id=voice_id or None,
                spk_id=spk_id,
                prompt_text=ref_text or None,
                prompt_wav=ref_path,
                source_wav=payload.get("source_wav") or None,
                instruct=seg_instruct,
                speed=speed,
                seed=seed,
                text_frontend=text_frontend,
                stream=False,
            )
        )
        if chunks:
            piece = np.concatenate(chunks) if len(chunks) > 1 else chunks[0]
            parts.append(audio.trim_silence(piece, sr))
        if on_progress:
            on_progress(idx + 1, len(segments))

    if not parts:
        raise EngineError("模型没有输出任何音频", "EMPTY_AUDIO")

    samples = audio.concat_with_gap(parts, gap_ms, sr)
    elapsed = time.time() - started
    duration = audio.duration_of(samples, sr)

    meta = {
        "model_id": model_id,
        "mode": mode,
        "voice_id": voice_id,
        "voice_name": voice_name,
        "text": full_text,
        "instruct": payload.get("instruct") or None,
        "duration_sec": duration,
        "rtf": round(elapsed / duration, 3) if duration else 0.0,
        "elapsed_sec": round(elapsed, 2),
        "segments": len(segments),
        "sample_rate": sr,
    }
    return samples, sr, meta


# ---------------------------------------------------------------- 落盘作品

def persist_work(samples: np.ndarray, sr: int, meta: dict, title: str | None, tags: list | None, params: dict) -> dict:
    work_id = f"w_{time.strftime('%Y%m%d_%H%M%S')}_{int(time.time() * 1000) % 10000:04d}"
    path = store.work_file(work_id)
    audio.write_wav(path, samples, sr)

    model_name = meta["model_id"]
    try:
        model_name = engine.model_meta(meta["model_id"])["name"]
    except EngineError:
        pass

    default_title = meta["text"][:24] + ("…" if len(meta["text"]) > 24 else "")
    record = {
        "id": work_id,
        "title": (title or "").strip() or default_title,
        "model_id": meta["model_id"],
        "model_name": model_name,
        "mode": meta["mode"],
        "voice_id": meta.get("voice_id") or None,
        "voice_name": meta.get("voice_name") or None,
        "text": meta["text"],
        "instruct": meta.get("instruct"),
        "params": params,
        "duration_sec": meta["duration_sec"],
        "rtf": meta["rtf"],
        "segments": meta.get("segments", 1),
        "tags": tags or [],
        "waveform": audio.envelope(samples, 120),
    }
    saved = store.add_work(record)
    if meta.get("voice_id"):
        store.touch_voice(meta["voice_id"])
    return saved
