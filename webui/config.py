"""
OpenTTS 全局配置。

所有路径集中在这里，避免各处硬编码 D 盘路径（OpenMOSS 的 upscale_torch.py 因为
被 server.py 用 sys.path hack 引入，路径散落各处，迁移一次很痛）。
"""
from __future__ import annotations

import os
import sys
from pathlib import Path

# ---------------------------------------------------------------- 路径

# webui/ 的上一级就是部署根目录
ROOT = Path(os.environ.get("OPENTTS_ROOT") or Path(__file__).resolve().parent.parent).resolve()

MODELS_DIR = Path(os.environ.get("OPENTTS_MODELS_DIR") or ROOT / "models")
DATA_DIR = Path(os.environ.get("OPENTTS_DATA_DIR") or ROOT / "data")
CACHE_DIR = Path(os.environ.get("OPENTTS_CACHE_DIR") or ROOT / "hf-cache")
VENDOR_DIR = ROOT / "vendor" / "CosyVoice"

VOICES_DIR = DATA_DIR / "voices"          # 每个音色一个子目录：ref.wav + meta
WORKS_DIR = DATA_DIR / "works"            # 合成产物 wav
SPKINFO_DIR = DATA_DIR / "spk2info"       # 每个模型一份声纹缓存 .pt
VOICES_DB = DATA_DIR / "voices.json"
WORKS_DB = DATA_DIR / "works.json"

for _d in (MODELS_DIR, DATA_DIR, VOICES_DIR, WORKS_DIR, SPKINFO_DIR, CACHE_DIR):
    _d.mkdir(parents=True, exist_ok=True)

# ---------------------------------------------------------------- 服务

PORT = int(os.environ.get("OPENTTS_PORT", "8189"))
FRONTEND_PORT = int(os.environ.get("OPENTTS_FRONTEND_PORT", "3100"))
API_KEY = os.environ.get("OPENTTS_API_KEY", "").strip()

# 单卡 6GB 上 fp16 未必更快，且 hift 在 fp16 下偶有杂音，默认关。
FP16 = os.environ.get("OPENTTS_FP16", "").strip().lower() in {"1", "true", "yes"}

# TF32：Ampere 及以上的张量核心能把 fp32 矩阵乘加速约 30%（RTF 1.25 → 0.84）。
# 但它会改变浮点数值，导致采样出的 token 序列与官方实现不一致——
# 实测关掉后本引擎与 CosyVoice 官方原始调用 **log-mel 相似度 1.0000、时长完全相同**，
# 开着则同一输入会得到不同（但同样合理）的结果。
# 质量与可复现优先，默认关闭；要速度就设 OPENTTS_TF32=1。
TF32 = os.environ.get("OPENTTS_TF32", "0").strip().lower() in {"1", "true", "yes"}

# 流式合成时最多积压多少段（防止快客户端慢网络吃满内存）
STREAM_MAX_QUEUE = int(os.environ.get("OPENTTS_STREAM_QUEUE", "8"))

# 长文本自动分段的阈值：超过这么多字符就走分段合成
AUTO_SPLIT_CHARS = int(os.environ.get("OPENTTS_AUTO_SPLIT_CHARS", "200"))
# 单段最大字符数，超了继续二次切分
MAX_SEGMENT_CHARS = int(os.environ.get("OPENTTS_MAX_SEGMENT_CHARS", "120"))

# ---------------------------------------------------------------- 环境变量

# 权重缓存统一放 D 盘，别污染用户目录
os.environ.setdefault("HF_HOME", str(CACHE_DIR))
os.environ.setdefault("MODELSCOPE_CACHE", str(CACHE_DIR))
os.environ.setdefault("HF_HUB_DISABLE_TELEMETRY", "1")

# ModelScope 在国内比 HuggingFace 稳，权重下载默认走它。
# 但 transformers / hyperpyyaml 加载 tokenizer 时可能仍访问 HF，
# 给它一个镜像兜底（可用 OPENTTS_HF_ENDPOINT 覆盖）。
os.environ.setdefault("HF_ENDPOINT", os.environ.get("OPENTTS_HF_ENDPOINT", "https://hf-mirror.com"))

# CosyVoice 官方代码用相对路径 'third_party/Matcha-TTS' 做 sys.path.append，
# 那是假设 cwd == 仓库根目录。我们用绝对路径注入，避免必须在特定目录启动。
if sys.platform == "win32":
    # 避免 joblib / loky 在 Windows 上重复 spawn 拖慢启动
    os.environ.setdefault("LOKY_MAX_CPU_COUNT", str(os.cpu_count() or 4))

_cv_root = str(VENDOR_DIR)
_matcha = str(VENDOR_DIR / "third_party" / "Matcha-TTS")
for _p in (_cv_root, _matcha):
    if os.path.isdir(_p) and _p not in sys.path:
        sys.path.insert(0, _p)


def cosyvoice_available() -> bool:
    """仓库是否就位（依赖安装失败时给出可读报错，而不是 ImportError 栈）。"""
    return (VENDOR_DIR / "cosyvoice" / "cli" / "cosyvoice.py").is_file()


def ffmpeg_path() -> str | None:
    """返回可用的 ffmpeg 可执行文件路径。

    优先级：系统 PATH 上的 ffmpeg > imageio-ffmpeg 自带的那一份。
    m4a / mp4 / ogg 这类 libsndfile 不认的格式必须靠它转码。
    """
    import shutil

    exe = shutil.which("ffmpeg")
    if exe:
        return exe
    try:
        import imageio_ffmpeg

        return imageio_ffmpeg.get_ffmpeg_exe()
    except Exception:
        return None
