"""
OpenTTS 前端静态服务（默认 :3100）

为什么单独一个进程而不是让 FastAPI 一起托管：
1. 和后端解耦——后端崩了前端还能显示「后端未启动」的引导页
2. 改前端不用重启模型服务
3. 端口和 OpenMOSS 那套（8188/3000）错开，两套可以同时跑

零依赖：只用标准库 http.server，不需要 node、不需要构建。
"""
from __future__ import annotations

import argparse
import os
import sys
from functools import partial
from http.server import SimpleHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
FRONTEND_DIR = Path(os.environ.get("OPENTTS_FRONTEND_DIR") or ROOT / "frontend")
PORT = int(os.environ.get("OPENTTS_FRONTEND_PORT", "3100"))


class Handler(SimpleHTTPRequestHandler):
    """修两件事：

    1. MIME 类型：Python 的 mimetypes 在部分 Windows 上把 .js 认成 text/plain，
       浏览器会拒绝执行 <script type="module">，表现是「页面加载了但什么都没发生」。
    2. 缓存：本地开发工具必须禁用缓存，改完刷新就能看到效果。
    """

    extensions_map = {
        **SimpleHTTPRequestHandler.extensions_map,
        ".js": "text/javascript; charset=utf-8",
        ".mjs": "text/javascript; charset=utf-8",
        ".css": "text/css; charset=utf-8",
        ".html": "text/html; charset=utf-8",
        ".json": "application/json; charset=utf-8",
        ".svg": "image/svg+xml",
        ".webmanifest": "application/manifest+json",
    }

    def end_headers(self) -> None:
        self.send_header("Cache-Control", "no-store, must-revalidate")
        self.send_header("Pragma", "no-cache")
        super().end_headers()

    def log_message(self, fmt: str, *args) -> None:
        # 默认实现每个请求刷一行，太吵；只记 4xx/5xx
        status = args[1] if len(args) > 1 else ""
        if str(status).startswith(("4", "5")):
            sys.stderr.write(f"  [{self.log_date_time_string()}] {fmt % args}\n")

    def send_error(self, code, message=None, explain=None):
        # 路径不存在时回落到首页，交给前端路由处理
        if code == 404 and not self.path.startswith("/api"):
            index = FRONTEND_DIR / "index.html"
            if index.is_file():
                self.send_response(200)
                self.send_header("Content-Type", "text/html; charset=utf-8")
                body = index.read_bytes()
                self.send_header("Content-Length", str(len(body)))
                self.end_headers()
                self.wfile.write(body)
                return
        super().send_error(code, message, explain)


def main() -> int:
    parser = argparse.ArgumentParser(description="OpenTTS 前端静态服务")
    parser.add_argument("--port", type=int, default=PORT)
    parser.add_argument("--dir", default=str(FRONTEND_DIR))
    args = parser.parse_args()

    directory = Path(args.dir).resolve()
    if not (directory / "index.html").is_file():
        print(f"[错误] 找不到前端入口：{directory / 'index.html'}")
        return 1

    handler = partial(Handler, directory=str(directory))
    try:
        httpd = ThreadingHTTPServer(("127.0.0.1", args.port), handler)
    except OSError as exc:
        print(f"[错误] 端口 {args.port} 起不来：{exc}")
        print("       可能已有实例在跑，或换一个端口：python webui/serve_frontend.py --port 3101")
        return 1

    print("=" * 56)
    print(f"  OpenTTS 创作台  http://127.0.0.1:{args.port}")
    print(f"  静态目录        {directory}")
    print("  关掉这个窗口即停止")
    print("=" * 56)
    try:
        httpd.serve_forever()
    except KeyboardInterrupt:
        print("\n已停止。")
    return 0


if __name__ == "__main__":
    sys.exit(main())
