"""
下载 CosyVoice 权重。

    python download_models.py            # 下全部（推荐）
    python download_models.py cv3 cv2    # 只下指定几个
    python download_models.py --list     # 看清单

默认走 ModelScope（国内直连、断点续传稳），失败自动回落到 HuggingFace
（配合 HF_ENDPOINT 镜像）。权重不落 vendor/ 里，统一放 models/，
和 OpenMOSS 那套的目录习惯保持一致。
"""
from __future__ import annotations

import argparse
import os
import shutil
import sys
import time
from pathlib import Path

ROOT = Path(__file__).resolve().parent
MODELS_DIR = Path(os.environ.get("OPENTTS_MODELS_DIR") or ROOT / "models")
CACHE_DIR = Path(os.environ.get("OPENTTS_CACHE_DIR") or ROOT / "hf-cache")

os.environ.setdefault("HF_HOME", str(CACHE_DIR))
os.environ.setdefault("MODELSCOPE_CACHE", str(CACHE_DIR))
os.environ.setdefault("HF_ENDPOINT", os.environ.get("OPENTTS_HF_ENDPOINT", "https://hf-mirror.com"))

# key -> (本地目录名, ModelScope id, HuggingFace id, 说明, 关键文件)
CATALOG: dict[str, tuple[str, str, str, str, str]] = {
    "cv3": (
        "Fun-CosyVoice3-0.5B",
        "FunAudioLLM/Fun-CosyVoice3-0.5B-2512",
        "FunAudioLLM/Fun-CosyVoice3-0.5B-2512",
        "CosyVoice3 0.5B —— 9 语言 / 18 方言指令 / 零样本克隆 / 情感控制",
        "cosyvoice3.yaml",
    ),
    "qwen": (
        "Qwen3-TTS-12Hz-1.7B-Base",
        "Qwen/Qwen3-TTS-12Hz-1.7B-Base",
        "Qwen/Qwen3-TTS-12Hz-1.7B-Base",
        "Qwen3-TTS 1.7B Base —— 3 秒克隆（上传参考音频复刻音色/口音）",
        "config.json",
    ),
    # 可选：内置 9 个音色（含四川/北京话），但不能克隆。装了就多一个模型可选。
    "qwen-customvoice": (
        "Qwen3-TTS-12Hz-1.7B-CustomVoice",
        "Qwen/Qwen3-TTS-12Hz-1.7B-CustomVoice",
        "Qwen/Qwen3-TTS-12Hz-1.7B-CustomVoice",
        "Qwen3-TTS 1.7B CustomVoice —— 9 个内置音色（含四川/北京话）+ 指令控制，不支持克隆",
        "config.json",
    ),
    # 可选：用一段文字描述来"设计"音色（性别/年龄/口音/情绪/语速），不能克隆
    "qwen-voicedesign": (
        "Qwen3-TTS-12Hz-1.7B-VoiceDesign",
        "Qwen/Qwen3-TTS-12Hz-1.7B-VoiceDesign",
        "Qwen/Qwen3-TTS-12Hz-1.7B-VoiceDesign",
        "Qwen3-TTS 1.7B VoiceDesign —— 用文字描述生成音色 + 指令控制，不支持克隆",
        "config.json",
    ),
}


def _size_mb(path: Path) -> float:
    total = 0
    for f in path.rglob("*"):
        try:
            if f.is_file():
                total += f.stat().st_size
        except OSError:
            pass
    return total / (1024 * 1024)


def _looks_complete(target: Path, marker: str) -> bool:
    """marker 是 yaml，说明配置齐了，但权重文件缺失也会「看起来完整」。

    所以额外要求目录里的大文件数量达到该模型的实际权重数。不能写死 2：
    CosyVoice 是 llm.pt + flow.pt 两个文件，而 Qwen3-TTS 三个变体都只发布
    一个 model.safetensors —— 固定要求 ≥2 会让 Qwen 永远被判「没下完」，
    明明装好了跑 download_models.py 还是报失败。
    """
    if not (target / marker).is_file():
        return False
    need = 2 if marker == "cosyvoice3.yaml" else 1
    big = 0
    for f in target.rglob("*"):
        try:
            if f.is_file() and f.stat().st_size > 50 * 1024 * 1024:
                big += 1
        except OSError:
            pass
    return big >= need


def download_ms(ms_id: str, target: Path) -> bool:
    try:
        from modelscope import snapshot_download
    except ImportError:
        print("  · 没装 modelscope，跳过 ModelScope 源")
        return False
    try:
        snapshot_download(ms_id, local_dir=str(target))
        return True
    except Exception as exc:  # noqa: BLE001
        print(f"  · ModelScope 失败：{type(exc).__name__}: {str(exc)[:160]}")
        return False


def download_hf(hf_id: str, target: Path) -> bool:
    try:
        from huggingface_hub import snapshot_download
    except ImportError:
        print("  · 没装 huggingface_hub，跳过 HuggingFace 源")
        return False
    try:
        # huggingface_hub 0.34 起移除了 resume_download 参数，这里做兼容
        try:
            snapshot_download(hf_id, local_dir=str(target), resume_download=True)
        except TypeError:
            snapshot_download(hf_id, local_dir=str(target))
        return True
    except Exception as exc:  # noqa: BLE001
        print(f"  · HuggingFace 失败：{type(exc).__name__}: {str(exc)[:160]}")
        return False


def fetch(key: str) -> bool:
    dirname, ms_id, hf_id, desc, marker = CATALOG[key]
    target = MODELS_DIR / dirname
    print(f"\n▶ [{key}] {dirname}")
    print(f"  {desc}")

    if _looks_complete(target, marker):
        print(f"  ✅ 已存在（{_size_mb(target):.0f} MB），跳过")
        return True

    target.mkdir(parents=True, exist_ok=True)
    started = time.time()

    for source, fn in (("ModelScope", lambda: download_ms(ms_id, target)),
                       ("HuggingFace", lambda: download_hf(hf_id, target))):
        print(f"  → 尝试 {source}: {ms_id if source == 'ModelScope' else hf_id}")
        ok = fn()
        # snapshot 可能「返回成功」但关键文件没下全，所以两种源都要复核一遍
        if ok and _looks_complete(target, marker):
            print(f"  ✅ {source} 下载完成，{_size_mb(target):.0f} MB，耗时 {time.time()-started:.0f} 秒")
            return True

    print(f"  ❌ {dirname} 下载失败。手动方案见 README「模型下载」章节。")
    return False


def main() -> int:
    parser = argparse.ArgumentParser(description="下载 CosyVoice 权重")
    parser.add_argument("keys", nargs="*", help=f"要下载的模型：{', '.join(CATALOG)}；留空=全部")
    parser.add_argument("--list", action="store_true", help="只列出清单")
    parser.add_argument("--force", action="store_true", help="即使已存在也重新下载")
    args = parser.parse_args()

    if args.list:
        print(f"{'key':<6} {'目录':<24} {'约体积':<10} 说明")
        print("-" * 96)
        for key, (dirname, _ms, _hf, desc, _mk) in CATALOG.items():
            target = MODELS_DIR / dirname
            have = f"{_size_mb(target):.0f} MB" if target.is_dir() else "未下载"
            print(f"{key:<6} {dirname:<24} {have:<10} {desc}")
        return 0

    keys = args.keys or list(CATALOG)
    unknown = [k for k in keys if k not in CATALOG]
    if unknown:
        print(f"未知的模型 key：{', '.join(unknown)}")
        print(f"可选：{', '.join(CATALOG)}")
        return 2

    if args.force:
        for key in keys:
            target = MODELS_DIR / CATALOG[key][0]
            if target.is_dir():
                print(f"删除已存在的 {target}")
                shutil.rmtree(target, ignore_errors=True)

    MODELS_DIR.mkdir(parents=True, exist_ok=True)
    print("=" * 72)
    print(f"  下载目录：{MODELS_DIR}")
    print(f"  缓存目录：{CACHE_DIR}")
    print("=" * 72)

    results = {key: fetch(key) for key in keys}

    print("\n" + "=" * 72)
    for key, ok in results.items():
        print(f"  {'✅' if ok else '❌'}  {CATALOG[key][0]}")
    print("=" * 72)
    ok_count = sum(1 for v in results.values() if v)
    print(f"完成 {ok_count}/{len(results)}。")
    if ok_count:
        print("下一步：双击 start_all.cmd")
    return 0 if ok_count == len(results) else 1


if __name__ == "__main__":
    sys.exit(main())
