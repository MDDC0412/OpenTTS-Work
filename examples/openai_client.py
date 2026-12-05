"""
第三方接入示例：用官方 openai SDK 调本服务。

前置：
    pip install openai requests

用法：
    python examples/openai_client.py                       # 用默认地址和第一个音色
    python examples/openai_client.py --base http://127.0.0.1:8189
    python examples/openai_client.py --voice v_07effcb8
    python examples/openai_client.py --text "要合成的话" --format mp3 --out out.mp3

这个脚本只依赖标准 OpenAI 协议（/v1/*），不用本项目任何代码，
证明「任何 OpenAI 客户端都能直接接进来」。
"""
from __future__ import annotations

import argparse
import json
import os
import sys
import time
import urllib.request


def main() -> int:
    ap = argparse.ArgumentParser(description="用 OpenAI SDK 调 OpenTTS")
    ap.add_argument("--base", default="http://127.0.0.1:8189", help="API 根地址")
    ap.add_argument("--model", default="cosyvoice3")
    ap.add_argument("--voice", default="", help="音色 id 或名称；留空自动取第一个")
    ap.add_argument(
        "--api-key",
        default=os.environ.get("OPENTTS_API_KEY", "local"),
        help="服务端设了 OPENTTS_API_KEY 时必须传同一个值；默认取环境变量，否则 local",
    )
    ap.add_argument("--text", default="这条语音是用 OpenAI 官方 SDK 合成的，说明标准协议接入没问题。")
    ap.add_argument("--format", default="mp3", choices=["wav", "mp3", "flac", "opus", "pcm"])
    ap.add_argument("--speed", type=float, default=1.0)
    ap.add_argument("--out", default="out.mp3")
    args = ap.parse_args()

    try:
        from openai import OpenAI
    except ImportError:
        print("请先安装：pip install openai")
        return 2

    base = args.base.rstrip("/")
    key = args.api_key or "local"
    client = OpenAI(base_url=base + "/v1", api_key=key)

    # 1. 模型列表（顺便当健康检查）
    print(f"服务地址：{base}")
    try:
        models = client.models.list().data
    except Exception as exc:  # noqa: BLE001
        if getattr(exc, "status_code", None) == 401:
            print(f"[失败] 认证失败：服务端设置了 OPENTTS_API_KEY，请用 --api-key 传入正确的值（当前 {key!r}）")
            return 1
        print(f"[失败] 连不上服务：{exc}")
        print("       确认后端已启动：双击 start_all.cmd")
        return 1
    for m in models:
        mark = "  ←" if m.id == args.model else ""
        print(f"  模型 {m.id:<22} {getattr(m, 'name', '')}{mark}")
    if args.model not in [m.id for m in models]:
        print(f"[失败] 没有模型 {args.model}")
        return 1

    # 2. 音色
    voice = args.voice
    if not voice:
        try:
            # /api/* 在服务端设了 OPENTTS_API_KEY 时同样要求 Bearer
            req = urllib.request.Request(
                base + "/api/voices", headers={"Authorization": "Bearer " + key}
            )
            with urllib.request.urlopen(req, timeout=10) as resp:
                voices = json.load(resp)["items"]
        except Exception as exc:  # noqa: BLE001
            print(f"[失败] 读音色库失败：{exc}")
            if getattr(exc, "code", None) == 401:
                print("       音色库接口也需要认证：确认 --api-key 与服务端 OPENTTS_API_KEY 一致")
            return 1
        mine = [v for v in voices if v.get("model_id") == args.model]
        if not mine:
            print(f"[失败] 模型 {args.model} 还没有音色。")
            print("       用 /api/voices 注册一个（见 docs/INTEGRATION.md 第二节）")
            return 1
        voice = mine[0]["id"]
        print(f"  音色 {mine[0]['name']} ({voice})")

    # 3. 合成
    print(f"合成中… 文本 {len(args.text)} 字，格式 {args.format}")
    t0 = time.time()
    try:
        resp = client.audio.speech.create(
            model=args.model, voice=voice, input=args.text,
            response_format=args.format, speed=args.speed,
        )
    except Exception as exc:  # noqa: BLE001
        print(f"[失败] 合成出错：{exc}")
        return 1
    data = resp.content
    elapsed = time.time() - t0

    with open(args.out, "wb") as fh:
        fh.write(data)
    print(f"完成：{len(data) / 1024:.0f} KB，耗时 {elapsed:.1f} 秒 → {args.out}")
    return 0


if __name__ == "__main__":
    sys.exit(main())
