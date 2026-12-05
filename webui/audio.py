"""
音频工具层：读写、转码、重采样、削峰包络、分段拼接。

为什么不用 torchaudio 包全部：torchaudio 的 IO 后端在 Windows 上依赖 libsndfile，
m4a/mp4 直接报错；而 ffmpeg 能吃掉几乎所有格式。所以策略是
    先 soundfile 快路径 → 失败再走 ffmpeg 转 wav → 再 soundfile
"""
from __future__ import annotations

import io
import math
import os
import subprocess
import tempfile
from pathlib import Path

import numpy as np
import soundfile as sf

from config import ffmpeg_path


class AudioError(ValueError):
    """音频无法解析 / 格式不支持，属于用户可修正的错误。"""


# ffmpeg 是外部进程，遇到畸形/构造过的容器可能一直不返回；不设超时会把调用它
# 的那个线程永远占住（放在事件循环里就是整个服务假死）。
FFMPEG_TIMEOUT = 60


# ---------------------------------------------------------------- 读取

def _sf_read(path: str | Path) -> tuple[np.ndarray, int]:
    data, sr = sf.read(str(path), dtype="float32", always_2d=True)
    # 多声道降为单声道：TTS 的参考音频只需要一个声道
    if data.shape[1] > 1:
        data = data.mean(axis=1, keepdims=True)
    return data[:, 0], int(sr)


def _ffmpeg_to_wav(src: Path) -> Path:
    exe = ffmpeg_path()
    if not exe:
        raise AudioError(
            "这个格式需要 ffmpeg 转码，但没找到 ffmpeg。"
            "请改用 wav/mp3/flac，或安装 imageio-ffmpeg。"
        )
    # 同 server._save_upload：mkstemp 的 fd 不关会在 Windows 上锁住文件
    fd, tmp_name = tempfile.mkstemp(suffix=".wav", dir=str(src.parent))
    os.close(fd)
    out = Path(tmp_name)
    cmd = [exe, "-y", "-loglevel", "error", "-i", str(src), "-ac", "1", "-ar", "24000", str(out)]
    try:
        proc = subprocess.run(cmd, capture_output=True, timeout=FFMPEG_TIMEOUT)
    except subprocess.TimeoutExpired as exc:
        out.unlink(missing_ok=True)
        raise AudioError(f"ffmpeg 转码超时（>{FFMPEG_TIMEOUT} 秒），文件可能已损坏") from exc
    if proc.returncode != 0 or not out.is_file() or out.stat().st_size < 64:
        out.unlink(missing_ok=True)
        detail = proc.stderr.decode("utf-8", "ignore").strip()[:300]
        raise AudioError(f"音频转码失败：{detail or 'ffmpeg 无法解析该文件'}")
    return out


def decode_any(path: str | Path) -> tuple[np.ndarray, int]:
    """把任意常见音频解成 (mono float32, sample_rate)。"""
    path = Path(path)
    if not path.is_file() or path.stat().st_size == 0:
        raise AudioError("音频文件为空或不存在")
    try:
        return _sf_read(path)
    except AudioError:
        raise
    except Exception:
        pass

    converted = _ffmpeg_to_wav(path)
    try:
        return _sf_read(converted)
    finally:
        converted.unlink(missing_ok=True)


def resample(samples: np.ndarray, sr_in: int, sr_out: int) -> np.ndarray:
    """线性重采样之外用 torch 的高质量重采样，避免引入 librosa 的 numba 启动开销。"""
    if sr_in == sr_out or samples.size == 0:
        return samples
    try:
        import torch
        import torchaudio.functional as AF

        t = torch.from_numpy(np.ascontiguousarray(samples, dtype=np.float32))
        out = AF.resample(t, orig_freq=sr_in, new_freq=sr_out)
        return out.numpy().astype(np.float32)
    except Exception:
        # 兜底：比例抽值（音质差但不会崩）
        n = int(round(samples.size * sr_out / sr_in))
        idx = np.linspace(0, samples.size - 1, n)
        return np.interp(idx, np.arange(samples.size), samples).astype(np.float32)


def to_mono_wav(src: str | Path, dst: str | Path, sr: int | None = None) -> tuple[float, int]:
    """把任意音频落成单声道 wav，返回 (时长秒, 采样率)。"""
    samples, sr_in = decode_any(src)
    if sr is not None and sr != sr_in:
        samples = resample(samples, sr_in, sr)
        sr_in = sr
    write_wav(Path(dst), samples, sr_in)
    return duration_of(samples, sr_in), sr_in


# ---------------------------------------------------------------- 写入

def write_wav(path: str | Path, samples: np.ndarray, sr: int) -> None:
    """pcm_s16 落盘。TTS 输出动态范围不大，16bit 足够且体积比 float32 小一半。"""
    path = Path(path)
    path.parent.mkdir(parents=True, exist_ok=True)
    samples = np.clip(np.asarray(samples, dtype=np.float32), -1.0, 1.0)
    sf.write(str(path), samples, int(sr), subtype="PCM_16")


def to_int16_bytes(samples: np.ndarray) -> bytes:
    """float32 [-1,1] → 小端 int16 裸流（流式接口用）。"""
    clipped = np.clip(np.asarray(samples, dtype=np.float32), -1.0, 1.0)
    return (clipped * 32767.0).astype("<i2").tobytes()


def duration_of(samples: np.ndarray, sr: int) -> float:
    return round(float(len(samples)) / float(sr), 3) if sr else 0.0


def wav_bytes(path: str | Path) -> bytes:
    return Path(path).read_bytes()


# ---------------------------------------------------------------- 转码出口

_FFMPEG_FORMATS = {
    "mp3": ["-codec:a", "libmp3lame", "-b:a", "192k"],
    "opus": ["-codec:a", "libopus", "-b:a", "96k"],
    "flac": ["-codec:a", "flac"],
    "aac": ["-codec:a", "aac", "-b:a", "192k"],
}
MIME_TYPES = {
    "wav": "audio/wav",
    "mp3": "audio/mpeg",
    "opus": "audio/ogg",
    "flac": "audio/flac",
    "aac": "audio/aac",
    "pcm": "audio/pcm",
}


def encode_audio(samples: np.ndarray, sr: int, fmt: str) -> tuple[bytes, str]:
    """按目标格式编码，返回 (字节, mime)。无 ffmpeg 时降级为 wav。"""
    fmt = (fmt or "wav").lower()
    if fmt == "wav":
        buf = io.BytesIO()
        sf.write(buf, np.clip(samples, -1, 1).astype(np.float32), int(sr), subtype="PCM_16", format="WAV")
        return buf.getvalue(), MIME_TYPES["wav"]
    if fmt == "pcm":
        return to_int16_bytes(samples), MIME_TYPES["pcm"]

    exe = ffmpeg_path()
    if not exe or fmt not in _FFMPEG_FORMATS:
        buf = io.BytesIO()
        sf.write(buf, np.clip(samples, -1, 1).astype(np.float32), int(sr), subtype="PCM_16", format="WAV")
        return buf.getvalue(), MIME_TYPES["wav"]

    with tempfile.TemporaryDirectory() as td:
        src = Path(td) / "in.wav"
        dst = Path(td) / f"out.{fmt}"
        sf.write(str(src), np.clip(samples, -1, 1).astype(np.float32), int(sr), subtype="PCM_16")
        try:
            proc = subprocess.run(
                [exe, "-y", "-loglevel", "error", "-i", str(src), *_FFMPEG_FORMATS[fmt], str(dst)],
                capture_output=True,
                timeout=FFMPEG_TIMEOUT,
            )
        except subprocess.TimeoutExpired:
            # 编码超时不该让请求失败：降级成 wav 返回，用户照样能听到
            proc = None
        if proc is None or proc.returncode != 0 or not dst.is_file():
            buf = io.BytesIO()
            sf.write(buf, np.clip(samples, -1, 1).astype(np.float32), int(sr), subtype="PCM_16", format="WAV")
            return buf.getvalue(), MIME_TYPES["wav"]
        return dst.read_bytes(), MIME_TYPES[fmt]


# ---------------------------------------------------------------- 波形与拼接

def envelope(samples: np.ndarray, points: int = 120) -> list[float]:
    """峰值包络：把整段压成 points 个 [-1,1] 的峰值。

    用峰值而不是 RMS，是因为列表缩略图要看清停顿和重音的位置，RMS 太糊。
    """
    n = len(samples)
    if n == 0:
        return []
    points = max(1, min(points, n))
    edges = np.linspace(0, n, points + 1).astype(int)
    out: list[float] = []
    for i in range(points):
        seg = samples[edges[i]: edges[i + 1]]
        if seg.size == 0:
            out.append(0.0)
        else:
            out.append(round(float(np.max(np.abs(seg))), 4))
    return out


def concat_with_gap(parts: list[np.ndarray], gap_ms: int, sr: int) -> np.ndarray:
    """分段结果拼成整段，段间插入静音。"""
    if not parts:
        return np.zeros(0, dtype=np.float32)
    gap = np.zeros(int(sr * max(0, gap_ms) / 1000.0), dtype=np.float32)
    out: list[np.ndarray] = []
    for i, p in enumerate(parts):
        if i:
            out.append(gap)
        out.append(np.asarray(p, dtype=np.float32))
    return np.concatenate(out) if out else np.zeros(0, dtype=np.float32)


def trim_silence(samples: np.ndarray, sr: int, keep_ms: int = 60) -> np.ndarray:
    """去掉首尾静音，避免多段拼接后段间空白越来越长。"""
    if samples.size == 0:
        return samples
    thr = max(1e-4, float(np.max(np.abs(samples))) * 0.02)
    idx = np.flatnonzero(np.abs(samples) > thr)
    if idx.size == 0:
        return samples
    keep = int(sr * keep_ms / 1000.0)
    start = max(0, int(idx[0]) - keep)
    end = min(len(samples), int(idx[-1]) + keep)
    return samples[start:end]


def safe_float(value, default: float) -> float:
    try:
        v = float(value)
        return v if math.isfinite(v) else default
    except (TypeError, ValueError):
        return default


def safe_int(value, default: int = 0) -> int:
    """把请求里的数值字段转成 int；类型不对就回退默认值。

    直接用 int(x) 会让 {"seed": "abc"} / {"seed": {}} 这类请求抛 ValueError
    变成 500，而它其实是客户端参数错误。也不能经 float 中转：
    大整数（>2^53）会丢精度，seed 需要保持原值。
    """
    if isinstance(value, bool):
        return int(value)
    if isinstance(value, int):
        return value
    if isinstance(value, float):
        return int(value) if math.isfinite(value) else default
    try:
        return int(str(value).strip())
    except (TypeError, ValueError):
        return default
