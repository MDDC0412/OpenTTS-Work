"""
拉取 CosyVoice 源码与 Matcha-TTS 子模块。

为什么不直接 git clone：
    GitHub 直连 clone 在国内经常卡住（实测 10 分钟不动），而 codeload 的 zip
    走 CDN，1.5MB / 1.2 秒就下来了。这里用 zip 解压，顺便避免在部署目录里
    留一个嵌套 .git（以后想把这个项目本身做成 git 仓库会冲突）。

    python fetch_vendor.py
    python fetch_vendor.py --proxy http://127.0.0.1:7890
"""
from __future__ import annotations

import argparse
import io
import os
import shutil
import sys
import tempfile
import urllib.request
import zipfile
from pathlib import Path

ROOT = Path(__file__).resolve().parent
VENDOR = ROOT / "vendor"

CV_ZIP = "https://codeload.github.com/FunAudioLLM/CosyVoice/zip/refs/heads/main"
MATCHA_ZIP = "https://codeload.github.com/shivammehta25/Matcha-TTS/zip/refs/heads/main"

# 这些是 CosyVoice 仓库里我们不需要的部分，删掉省 1.5MB 的磁盘和干扰
_TRIM_DIRS = ("docker", ".github")


def _download(url: str, proxy: str | None) -> bytes:
    handlers = []
    if proxy:
        handlers.append(urllib.request.ProxyHandler({"http": proxy, "https": proxy}))
    opener = urllib.request.build_opener(*handlers)
    req = urllib.request.Request(url, headers={"User-Agent": "opentts-fetch/1.0"})
    print(f"  → {url}")
    with opener.open(req, timeout=180) as resp:
        data = resp.read()
    print(f"    收到 {len(data) / 1024 / 1024:.2f} MB")
    return data


def _extract_strip_top(data: bytes, dest: Path) -> None:
    """zip 里第一层是 CosyVoice-main/ 这样的目录，剥掉它。"""
    dest.mkdir(parents=True, exist_ok=True)
    with zipfile.ZipFile(io.BytesIO(data)) as zf:
        names = zf.namelist()
        tops = {n.split("/")[0] for n in names if "/" in n}
        top = tops.pop() if len(tops) == 1 else ""
        for member in zf.infolist():
            if member.is_dir():
                continue
            rel = member.filename[len(top) + 1:] if top and member.filename.startswith(top + "/") else member.filename
            if not rel:
                continue
            target = dest / rel
            target.parent.mkdir(parents=True, exist_ok=True)
            with zf.open(member) as src, target.open("wb") as out:
                shutil.copyfileobj(src, out)


def main() -> int:
    parser = argparse.ArgumentParser(description="拉取 CosyVoice 源码")
    parser.add_argument("--proxy", default=os.environ.get("HTTPS_PROXY") or os.environ.get("https_proxy"),
                        help="可选 HTTP 代理，例如 http://127.0.0.1:7890")
    parser.add_argument("--force", action="store_true", help="已存在也重新拉取")
    args = parser.parse_args()

    cv_dir = VENDOR / "CosyVoice"
    if (cv_dir / "cosyvoice" / "cli" / "cosyvoice.py").is_file() and not args.force:
        print(f"CosyVoice 已存在：{cv_dir}（加 --force 可重拉）")
    else:
        print("[1/2] 下载 CosyVoice")
        try:
            _extract_strip_top(_download(CV_ZIP, args.proxy), cv_dir)
        except Exception as exc:  # noqa: BLE001
            print(f"  [错误] {type(exc).__name__}: {exc}")
            print("  换代理重试：python fetch_vendor.py --proxy http://127.0.0.1:7890")
            return 1
        for name in _TRIM_DIRS:
            shutil.rmtree(cv_dir / name, ignore_errors=True)
        print(f"  ✅ {cv_dir}")

    matcha_dir = cv_dir / "third_party" / "Matcha-TTS"
    if (matcha_dir / "matcha" / "models").is_dir() and not args.force:
        print(f"Matcha-TTS 已存在：{matcha_dir}")
    else:
        print("[2/2] 下载 Matcha-TTS 子模块")
        try:
            _extract_strip_top(_download(MATCHA_ZIP, args.proxy), matcha_dir)
        except Exception as exc:  # noqa: BLE001
            print(f"  [错误] {type(exc).__name__}: {exc}")
            return 1
        # Matcha-TTS 自己的 .git 与 notebook 用不上
        shutil.rmtree(matcha_dir / ".git", ignore_errors=True)
        print(f"  ✅ {matcha_dir}")

    ok = (cv_dir / "cosyvoice" / "cli" / "cosyvoice.py").is_file() and (matcha_dir / "matcha").is_dir()
    print("\n完成。" if ok else "\n[警告] 结构不完整，检查上方报错。")
    return 0 if ok else 1


if __name__ == "__main__":
    sys.exit(main())
