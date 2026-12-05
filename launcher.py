"""
OpenTTS 启动器：拉起 API(:8189) + 创作台(:3100)，等就绪，自动开浏览器。

为什么用 Python 而不是 .cmd/.ps1：
    cmd.exe 按 GBK 解析批处理文件，UTF-8 中文注释会被当成命令执行，报一堆
    "不是内部或外部命令"；PowerShell 5.1 不认无 BOM 的 UTF-8，中文也会乱码。
    这两个坑 OpenMOSS 那套部署踩过（README 坑 10 / 坑 11），这里直接从语言层面绕开。

用法：
    python launcher.py              启动全部
    python launcher.py --api-only
    python launcher.py --frontend-only
    python launcher.py --no-browser
    python launcher.py --check      只做体检，不启动
"""
from __future__ import annotations

import argparse
import json
import os
import socket
import subprocess
import sys
import time
import urllib.error
import urllib.request
import webbrowser
from pathlib import Path

ROOT = Path(__file__).resolve().parent
WEBUI = ROOT / "webui"
API_PORT = int(os.environ.get("OPENTTS_PORT", "8189"))
WEB_PORT = int(os.environ.get("OPENTTS_FRONTEND_PORT", "3100"))

# Qwen3-TTS 是可选组件：它有自己的 Python 环境（transformers 版本冲突），
# 没装就静默跳过，不影响 CosyVoice 那条链路。
QWEN_PORT = int(os.environ.get("QWEN_TTS_PORT", "8193"))
QWEN_PY = ROOT / "env-qwen" / "python.exe"
QWEN_SERVICE = ROOT / "qwen" / "service.py"


def setup_console() -> None:
    """把控制台切到 UTF-8，否则中文输出在 cp936 终端里可能抛 UnicodeEncodeError。"""
    if os.name == "nt":
        try:
            os.system("chcp 65001 >nul 2>nul")
        except Exception:
            pass
    for stream in (sys.stdout, sys.stderr):
        try:
            stream.reconfigure(encoding="utf-8", errors="replace")
        except Exception:
            pass


C_OK = "[ OK ]"
C_RUN = "[ .. ]"
C_ERR = "[ !! ]"
C_SKIP = "[ -- ]"


def port_open(port: int) -> bool:
    with socket.socket(socket.AF_INET, socket.SOCK_STREAM) as s:
        s.settimeout(0.4)
        return s.connect_ex(("127.0.0.1", port)) == 0


def http_get(url: str, timeout: float = 2.0) -> tuple[bool, str]:
    try:
        with urllib.request.urlopen(url, timeout=timeout) as resp:
            return resp.status == 200, resp.read(65536).decode("utf-8", "replace")
    except urllib.error.HTTPError as exc:
        return False, f"HTTP {exc.code}"
    except Exception as exc:  # noqa: BLE001
        return False, type(exc).__name__


def check_deps() -> list[str]:
    """缺依赖时给出人话提示，而不是让用户去看 ImportError 栈。"""
    missing: list[str] = []
    for mod, pkg in (
        ("fastapi", "fastapi"),
        ("uvicorn", "uvicorn"),
        ("torch", "torch"),
        ("soundfile", "soundfile"),
        ("numpy", "numpy"),
        ("modelscope", "modelscope"),
        ("onnxruntime", "onnxruntime"),
        ("whisper", "openai-whisper"),
        ("requests", "requests"),
    ):
        try:
            __import__(mod)
        except Exception:
            missing.append(pkg)
    return missing


def qwen_ready() -> bool:
    """Qwen3-TTS 是否具备启动条件（独立环境 + 服务脚本 + 权重）。"""
    if not QWEN_PY.is_file() or not QWEN_SERVICE.is_file():
        return False
    model_dir = ROOT / "models" / "Qwen3-TTS-12Hz-1.7B-CustomVoice"
    return model_dir.is_dir()


def spawn(title: str, args: list[str], python: str | None = None) -> subprocess.Popen:
    """独立控制台窗口启动，关窗口即停服务（和 OpenMOSS 的交互一致）。"""
    env = os.environ.copy()
    env["PYTHONIOENCODING"] = "utf-8"
    env["OPENTTS_ROOT"] = str(ROOT)
    env["OPENTTS_PORT"] = str(API_PORT)
    env["OPENTTS_FRONTEND_PORT"] = str(WEB_PORT)
    env["QWEN_TTS_PORT"] = str(QWEN_PORT)

    creationflags = 0
    if os.name == "nt":
        creationflags = subprocess.CREATE_NEW_CONSOLE

    exe = python or sys.executable
    print(f"  {C_RUN} 启动 {title}")
    return subprocess.Popen(
        [exe, *args],
        cwd=str(ROOT),
        env=env,
        creationflags=creationflags,
    )


def wait_for(name: str, url: str, timeout: float, need_json: bool = False) -> dict | None:
    print(f"  {C_RUN} 等待 {name} 就绪", end="", flush=True)
    deadline = time.time() + timeout
    while time.time() < deadline:
        ok, body = http_get(url, timeout=2.0)
        if ok:
            if need_json:
                try:
                    print(" 就绪")
                    return json.loads(body)
                except json.JSONDecodeError:
                    pass
            else:
                print(" 就绪")
                return {}
        print(".", end="", flush=True)
        time.sleep(1.0)
    print(" 超时")
    return None


def main() -> int:
    setup_console()
    parser = argparse.ArgumentParser(description="OpenTTS 一键启动")
    parser.add_argument("--api-only", action="store_true")
    parser.add_argument("--frontend-only", action="store_true")
    parser.add_argument("--no-browser", action="store_true")
    parser.add_argument("--check", action="store_true", help="只体检不启动")
    parser.add_argument("--timeout", type=float, default=180.0)
    args = parser.parse_args()

    print()
    print("=" * 60)
    print("  OpenTTS  ·  CosyVoice 本地语音合成")
    print("=" * 60)

    # ---- 体检
    # --check 的退出码要能被脚本判断：任何一项关键检查失败都返回 1
    problems = 0
    missing = check_deps()
    if missing:
        print(f"  {C_ERR} 缺依赖：{', '.join(missing)}")
        print("       先运行 install_deps.cmd（只需一次）")
        if not args.check:
            return 1
        problems += 1
    else:
        print(f"  {C_OK} 依赖完整")

    models_dir = ROOT / "models"
    have_models = []
    if models_dir.is_dir():
        for sub in models_dir.iterdir():
            if sub.is_dir() and any((sub / y).is_file() for y in ("cosyvoice.yaml", "cosyvoice2.yaml", "cosyvoice3.yaml")):
                have_models.append(sub.name)
    if have_models:
        print(f"  {C_OK} CosyVoice 模型：{', '.join(have_models)}")
    else:
        print(f"  {C_ERR} models/ 里没有可用模型，先运行 download_models.py")
        if not args.check:
            return 1
        problems += 1

    # Qwen3-TTS 是可选组件
    if qwen_ready():
        print(f"  {C_OK} Qwen3-TTS 就绪（独立环境 env-qwen，端口 {QWEN_PORT}）")
    else:
        print(f"  {C_SKIP} 未部署 Qwen3-TTS（可选）：缺 env-qwen 或 qwen/service.py 或权重")

    if not (ROOT / "frontend" / "index.html").is_file():
        print(f"  {C_ERR} 缺前端文件 frontend/index.html")
        if not args.check:
            return 1
        problems += 1
    else:
        print(f"  {C_OK} 前端文件齐全")

    if args.check:
        print(f"  {C_SKIP} API 端口 {API_PORT}：{'已被占用' if port_open(API_PORT) else '空闲'}")
        print(f"  {C_SKIP} 前端端口 {WEB_PORT}：{'已被占用' if port_open(WEB_PORT) else '空闲'}")
        if qwen_ready():
            print(f"  {C_SKIP} Qwen 端口 {QWEN_PORT}：{'已被占用' if port_open(QWEN_PORT) else '空闲'}")
        if problems:
            print(f"体检结束：{problems} 项需要处理。")
            return 1
        print("体检结束：环境可用。")
        return 0

    print("-" * 60)

    # ---- 启动 Qwen3-TTS（可选，独立环境）
    qwen_proc = None
    if qwen_ready() and not args.frontend_only and not args.api_only:
        if port_open(QWEN_PORT):
            print(f"  {C_SKIP} Qwen 端口 {QWEN_PORT} 已在监听，跳过启动")
        else:
            # 用独立环境的解释器：它的 transformers 版本与主环境不同
            qwen_proc = spawn("Qwen3-TTS 服务", [str(QWEN_SERVICE)], python=str(QWEN_PY))

    # ---- 启动 API
    api_proc = None
    if not args.frontend_only:
        if port_open(API_PORT):
            print(f"  {C_SKIP} API 端口 {API_PORT} 已在监听，跳过启动")
        else:
            api_proc = spawn("模型服务 API", [str(WEBUI / "server.py")])

    # ---- 启动前端
    web_proc = None
    if not args.api_only:
        if port_open(WEB_PORT):
            print(f"  {C_SKIP} 前端端口 {WEB_PORT} 已在监听，跳过启动")
        else:
            web_proc = spawn("创作台前端", [str(WEBUI / "serve_frontend.py"), "--port", str(WEB_PORT)])

    print("-" * 60)

    # ---- 等就绪
    health = None
    if qwen_proc is not None:
        # Qwen 服务只做一次短等待；它加载权重是懒加载，慢一点不影响使用
        wait_for("Qwen3-TTS", f"http://127.0.0.1:{QWEN_PORT}/health", 60.0, need_json=True)
    if not args.frontend_only:
        health = wait_for("模型服务", f"http://127.0.0.1:{API_PORT}/health", args.timeout, need_json=True)
    if not args.api_only:
        wait_for("创作台", f"http://127.0.0.1:{WEB_PORT}/", 30.0)

    # ---- 汇总
    print("-" * 60)
    if health:
        gpu = health.get("gpu") or {}
        print(f"  {'API      ':<14}{C_OK}  http://127.0.0.1:{API_PORT}")
        print(f"  {'':<14}      model_loaded={health.get('loaded_model') or 'False（懒加载，首次合成时载入）'}")
        print(f"  {'':<14}      GPU {gpu.get('name', '?')}  {gpu.get('used_mb', 0)}/{gpu.get('total_mb', 0)} MB")
    elif not args.frontend_only:
        print(f"  {'API      ':<14}{C_ERR}  无响应，看 API 窗口的报错")

    if qwen_ready():
        mark = C_OK if port_open(QWEN_PORT) else C_ERR
        note = "" if port_open(QWEN_PORT) else "  无响应，看 Qwen 窗口的报错"
        print(f"  {'Qwen3-TTS':<14}{mark}  http://127.0.0.1:{QWEN_PORT}{note}")

    if not port_open(WEB_PORT) and not args.api_only:
        print(f"  {'创作台   ':<14}{C_ERR}  无响应，看前端窗口的报错")
    elif not args.api_only:
        print(f"  {'创作台   ':<14}{C_OK}  http://127.0.0.1:{WEB_PORT}")

    print("-" * 60)
    print("  关掉对应的控制台窗口即停止该服务。")

    if api_proc or web_proc:
        if not args.no_browser and (health or port_open(API_PORT)):
            url = f"http://127.0.0.1:{WEB_PORT}"
            print(f"  正在打开浏览器：{url}")
            try:
                webbrowser.open(url)
            except Exception:
                pass
        print("  按 Ctrl+C 关闭本窗口（服务窗口会各自保留）。")
        try:
            while True:
                time.sleep(1.0)
                if api_proc and api_proc.poll() is not None and not port_open(API_PORT):
                    print(f"  {C_ERR} API 进程已退出（返回码 {api_proc.returncode}），看它的窗口。")
                    break
                if web_proc and web_proc.poll() is not None and not port_open(WEB_PORT):
                    print(f"  {C_ERR} 前端进程已退出（返回码 {web_proc.returncode}）。")
                    break
        except KeyboardInterrupt:
            print("\n  已退出启动器。")
    print()
    return 0


if __name__ == "__main__":
    sys.exit(main())
