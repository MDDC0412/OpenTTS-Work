"""
HTTP 层端到端自检（需先启动 API 服务）。

    python api_selftest.py                    # 默认 http://127.0.0.1:8189
    python api_selftest.py --base http://127.0.0.1:8189 --keep

覆盖：健康检查 → 模型清单 → 预置指令 → 注册音色 → 一次性合成 → 流式合成
     → 台词本批处理 → 作品库 → OpenAI 兼容接口
"""
from __future__ import annotations

import argparse
import json
import sys
import time
from pathlib import Path

try:
    import requests
except ImportError:
    print("需要 requests：env\\python.exe -m pip install requests")
    sys.exit(2)

ROOT = Path(__file__).resolve().parent

for _s in (sys.stdout, sys.stderr):
    try:
        _s.reconfigure(encoding="utf-8", errors="replace")
    except Exception:
        pass

PASS, FAIL, INFO = "[PASS]", "[FAIL]", "[ .. ]"
_fail: list[str] = []


def ok(msg: str) -> None:
    print(f"  {PASS} {msg}")


def bad(msg: str) -> None:
    _fail.append(msg)
    print(f"  {FAIL} {msg}")


def info(msg: str) -> None:
    print(f"  {INFO} {msg}")


def step(title: str) -> None:
    print(f"\n{'-' * 64}\n{title}\n{'-' * 64}")


def main() -> int:
    parser = argparse.ArgumentParser()
    parser.add_argument("--base", default="http://127.0.0.1:8189")
    parser.add_argument("--model", default="cosyvoice3")
    parser.add_argument("--keep", action="store_true", help="保留自检产生的音色与作品")
    args = parser.parse_args()
    base = args.base.rstrip("/")
    sess = requests.Session()

    # ---------------------------------------------------------- 1 健康
    step("1. 健康检查")
    try:
        r = sess.get(f"{base}/health", timeout=10)
        h = r.json()
        ok(f"ok={h['ok']} 已加载模型={h.get('loaded_model')} GPU={h['gpu'].get('name')}")
        info(f"显存 {h['gpu'].get('used_mb')}/{h['gpu'].get('total_mb')} MB")
    except Exception as exc:  # noqa: BLE001
        bad(f"服务不可达：{exc}")
        return _summary()

    # ---------------------------------------------------------- 2 模型
    step("2. 模型清单")
    models = sess.get(f"{base}/api/models", timeout=15).json()["items"]
    ids = [m["id"] for m in models]
    info(f"发现 {len(ids)} 个：{', '.join(ids)}")
    if args.model not in ids:
        bad(f"指定的模型 {args.model} 不在清单里")
        return _summary()
    meta = next(m for m in models if m["id"] == args.model)
    ok(f"目标模型 {meta['name']}  family={meta['family']}  {meta['sample_rate']}Hz")
    if meta["preset_spks"]:
        info(f"预置音色：{'、'.join(meta['preset_spks'])}")

    # ---------------------------------------------------------- 3 指令
    step("3. 预置指令")
    p = sess.get(f"{base}/api/instruct/presets", params={"family": meta["family"]}, timeout=10).json()
    if p.get("items"):
        ok(f"{len(p['items'])} 条，示例：{p['items'][0]['label']} → {p['items'][0]['text'][:40]}…")
    else:
        bad("预置指令为空")

    # ---------------------------------------------------------- 4 注册音色
    step("4. 注册音色（multipart 上传）")
    ref = ROOT / "vendor" / "CosyVoice" / "asset" / "zero_shot_prompt.wav"
    if not ref.is_file():
        bad(f"缺参考音频 {ref}")
        return _summary()
    voice_name = f"自检音色 {int(time.time()) % 10000}"
    with ref.open("rb") as fh:
        r = sess.post(
            f"{base}/api/voices",
            data={"name": voice_name, "model_id": args.model, "mode": "zero_shot",
                  "prompt_text": "希望你以后能够做的比我还好呦。", "tags": "自检,女声"},
            files={"file": ("ref.wav", fh, "audio/wav")},
            timeout=180,
        )
    if r.status_code != 201:
        bad(f"注册失败 HTTP {r.status_code}：{r.text[:200]}")
        return _summary()
    voice = r.json()["item"]
    ok(f"注册成功 id={voice['id']} 时长={voice['duration_sec']}s")

    # ---------------------------------------------------------- 5 一次性合成
    step("5. 一次性合成 POST /api/tts")
    payload = {
        "model_id": args.model,
        "text": "服务端接口自检成功，这是一段通过 HTTP 合成的语音。",
        "mode": "zero_shot",
        "voice_id": voice["id"],
        "speed": 1.0,
        "seed": 0,
        "save_work": True,
        "title": "接口自检",
    }
    t0 = time.time()
    r = sess.post(f"{base}/api/tts", files={"payload": (None, json.dumps(payload, ensure_ascii=False))}, timeout=600)
    if r.status_code != 200:
        bad(f"合成失败 HTTP {r.status_code}：{r.text[:300]}")
        return _summary()
    elapsed = time.time() - t0
    if not r.content.startswith(b"RIFF"):
        bad("返回内容不是 WAV（缺 RIFF 头）")
    else:
        dur = float(r.headers.get("X-Duration-Sec", 0))
        voice_hdr = r.headers.get("X-Voice", "")
        from urllib.parse import unquote
        ok(f"WAV {len(r.content) // 1024} KB，时长 {dur}s，耗时 {elapsed:.1f}s，"
           f"RTF {r.headers.get('X-Rtf')}")
        ok(f"X-Voice 百分号解码后：{unquote(voice_hdr)}")
        work_id = r.headers.get("X-Work-Id")
        info(f"作品 id={work_id}")

    # ---------------------------------------------------------- 6 流式
    step("6. 流式合成 POST /api/tts/stream")
    before_stream_works = sess.get(f"{base}/api/works", params={"limit": 1}, timeout=15).json()["total"]
    payload["save_work"] = True
    payload["title"] = "流式自检"
    payload["text"] = "流式合成测试，声音应该边生成边播放。"
    r = sess.post(f"{base}/api/tts/stream",
                  files={"payload": (None, json.dumps(payload, ensure_ascii=False))},
                  timeout=600, stream=True)
    if r.status_code != 200:
        bad(f"流式失败 HTTP {r.status_code}：{r.text[:200]}")
    else:
        sr = int(r.headers.get("X-Sample-Rate", 0))
        total = 0
        chunks = 0
        for chunk in r.iter_content(4096):
            if chunk:
                total += len(chunk)
                chunks += 1
        secs = total / 2 / sr if sr else 0
        ok(f"PCM {total // 1024} KB / {chunks} 块，采样率 {sr}Hz，约 {secs:.2f} 秒")
        if total % 2 != 0:
            bad("PCM 字节数为奇数，说明有半个 int16 没对齐")
        if chunks < 2:
            info("只收到 1 块（短文本时正常）")
        # 流式 + save_work 必须真的落盘（这里曾经是空的：只有非流式接口会归档）
        time.sleep(1.2)
        after_stream_works = sess.get(f"{base}/api/works", params={"limit": 1}, timeout=15).json()["total"]
        if after_stream_works > before_stream_works:
            ok(f"流式作品已归档（{before_stream_works} → {after_stream_works}）")
        else:
            bad("流式合成传了 save_work 但没有生成作品")

    # ---------------------------------------------------------- 7 批处理
    step("7. 台词本批处理 POST /api/jobs")
    job_body = {
        "model_id": args.model,
        "text": "第一句台词。\n第二句台词。\n第三句台词。",
        "mode": "zero_shot",
        "voice_id": voice["id"],
        "split": "line",
        "gap_ms": 200,
        "title": "台词本自检",
    }
    r = sess.post(f"{base}/api/jobs", json=job_body, timeout=60)
    if r.status_code != 200:
        bad(f"入队失败 HTTP {r.status_code}：{r.text[:200]}")
    else:
        j = r.json()
        info(f"任务 {j['job_id']}，分 {j['segments']} 段")
        deadline = time.time() + 300
        final = None
        while time.time() < deadline:
            items = sess.get(f"{base}/api/jobs", timeout=15).json()["items"]
            me = next((x for x in items if x["id"] == j["job_id"]), None)
            if me and me["status"] in {"done", "failed", "canceled"}:
                final = me
                break
            time.sleep(2)
        if final and final["status"] == "done":
            ok(f"完成，进度 {final['progress']['done']}/{final['progress']['total']}，作品 {final['work_id']}")
        else:
            bad(f"任务未完成：{final['status'] if final else '超时'} {final.get('error') if final else ''}")

    # ---------------------------------------------------------- 8 作品库
    step("8. 作品库 GET /api/works")
    w = sess.get(f"{base}/api/works", params={"limit": 5}, timeout=15).json()
    ok(f"共 {w['total']} 条作品")
    if w["items"]:
        it = w["items"][0]
        info(f"最新：{it['title']}  {it['duration_sec']}s  波形点={len(it.get('waveform') or [])}")
        if len(it.get("waveform") or []) != 120:
            bad(f"波形点应为 120，实际 {len(it.get('waveform') or [])}")
        a = sess.get(f"{base}{it['audio_url']}", timeout=30)
        if a.status_code == 200 and a.content.startswith(b"RIFF"):
            ok("作品音频可下载")
        else:
            bad(f"作品音频下载异常 HTTP {a.status_code}")

    # ---------------------------------------------------------- 9 OpenAI 兼容
    step("9. OpenAI 兼容 POST /v1/audio/speech")
    r = sess.post(f"{base}/v1/audio/speech", json={
        "model": args.model, "input": "这是通过 OpenAI 兼容接口合成的语音。",
        "voice": voice["id"], "response_format": "mp3", "speed": 1.0,
    }, timeout=600)
    if r.status_code == 200 and r.headers.get("content-type", "").startswith("audio/"):
        ok(f"mp3 {len(r.content) // 1024} KB，Content-Type={r.headers.get('content-type')}")
    else:
        bad(f"失败 HTTP {r.status_code}：{r.text[:200]}")

    v = sess.get(f"{base}/v1/models", timeout=15).json()
    if v.get("object") == "list" and v["data"] and v["data"][0].get("type") == "audio":
        ok(f"/v1/models 返回 {len(v['data'])} 个，type=audio")
    else:
        bad("/v1/models 格式不对")

    # ---------------------------------------------------------- 清理
    if not args.keep:
        step("10. 清理")
        sess.delete(f"{base}/api/voices/{voice['id']}", timeout=30)
        ok("已删除自检音色")
        works = sess.get(f"{base}/api/works", params={"limit": 50}, timeout=15).json()["items"]
        for it in works:
            if it["title"] in {"接口自检", "台词本自检", "流式自检"}:
                sess.delete(f"{base}/api/works/{it['id']}", timeout=15)
        ok("已删除自检作品")

    return _summary()


def _summary() -> int:
    print("\n" + "=" * 64)
    if _fail:
        print(f"  {FAIL} {len(_fail)} 项失败：")
        for f in _fail:
            print(f"       · {f}")
        print("=" * 64)
        return 1
    print(f"  {PASS} HTTP 接口全部通过。")
    print("=" * 64)
    return 0


if __name__ == "__main__":
    sys.exit(main())
