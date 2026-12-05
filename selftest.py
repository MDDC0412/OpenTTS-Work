"""
OpenTTS 自检：不经过 HTTP，直接跑通「加载模型 → 注册音色 → 合成 → 落盘」。

    python selftest.py                     # 自动挑一个模型跑全流程
    python selftest.py --model cosyvoice3  # 指定模型
    python selftest.py --quick             # 只做环境与模型清单检查

用途：部署完先跑这个，比在网页上瞎点更快定位问题。
"""
from __future__ import annotations

import argparse
import shutil
import sys
import time
import traceback
from pathlib import Path

ROOT = Path(__file__).resolve().parent
sys.path.insert(0, str(ROOT / "webui"))

for _stream in (sys.stdout, sys.stderr):
    try:
        _stream.reconfigure(encoding="utf-8", errors="replace")
    except Exception:
        pass

PASS, FAIL, WARN, INFO = "[PASS]", "[FAIL]", "[WARN]", "[ .. ]"
_failures: list[str] = []


def step(title: str) -> None:
    print(f"\n{'-' * 68}\n{title}\n{'-' * 68}")


def ok(msg: str) -> None:
    print(f"  {PASS} {msg}")


def bad(msg: str, detail: str = "") -> None:
    _failures.append(msg)
    print(f"  {FAIL} {msg}")
    if detail:
        for line in detail.strip().splitlines()[-6:]:
            print(f"         {line}")


def warn(msg: str) -> None:
    print(f"  {WARN} {msg}")


def info(msg: str) -> None:
    print(f"  {INFO} {msg}")


def main() -> int:
    parser = argparse.ArgumentParser(description="OpenTTS 自检")
    parser.add_argument("--model", default="", help="指定模型 id")
    parser.add_argument("--quick", action="store_true", help="只检查环境和模型清单")
    args = parser.parse_args()

    print("=" * 68)
    print("  OpenTTS 自检")
    print("=" * 68)

    # ---------------------------------------------------------- 1. 依赖
    step("1. Python 依赖")
    for mod, pkg in (
        ("torch", "torch"),
        ("torchaudio", "torchaudio"),
        ("numpy", "numpy"),
        ("soundfile", "soundfile"),
        ("onnxruntime", "onnxruntime"),
        ("fastapi", "fastapi"),
        ("uvicorn", "uvicorn"),
        ("modelscope", "modelscope"),
        ("transformers", "transformers"),
        ("whisper", "openai-whisper"),
        ("wetext", "wetext"),
        ("kaldifst", "kaldifst"),
    ):
        try:
            __import__(mod)
            ok(pkg)
        except Exception as exc:  # noqa: BLE001
            bad(f"{pkg} 导入失败：{type(exc).__name__}: {exc}")

    # ---------------------------------------------------------- 2. CUDA
    step("2. CUDA")
    try:
        import torch

        if torch.cuda.is_available():
            free, total = torch.cuda.mem_get_info()
            ok(f"{torch.cuda.get_device_name(0)}  {total // 1024**2} MB 显存，可用 {free // 1024**2} MB")
            ok(f"torch {torch.__version__}  cuDNN {torch.backends.cudnn.version()}")
        else:
            bad("torch 看不到 CUDA，装成 CPU 版了？重跑 install_deps.cmd")
    except Exception as exc:  # noqa: BLE001
        bad(f"CUDA 检查异常：{exc}")

    # ---------------------------------------------------------- 3. 仓库
    step("3. CosyVoice 源码")
    import config

    if config.cosyvoice_available():
        ok(f"源码就位：{config.VENDOR_DIR}")
    else:
        bad(f"缺源码目录：{config.VENDOR_DIR}")

    matcha = config.VENDOR_DIR / "third_party" / "Matcha-TTS" / "matcha"
    if matcha.is_dir():
        ok("Matcha-TTS 子模块就位")
    else:
        bad("缺 third_party/Matcha-TTS，flow matching 会 import 失败")

    asset = config.VENDOR_DIR / "asset" / "zero_shot_prompt.wav"
    if asset.is_file():
        ok(f"示例参考音频存在（{asset.stat().st_size // 1024} KB）")
    else:
        warn("缺 asset/zero_shot_prompt.wav，自检会临时造一段音频")

    # ---------------------------------------------------------- 4. 模型清单
    step("4. 模型清单")
    from engine import engine

    models = engine.models()
    if not models:
        bad("models/ 里没有可用模型，先运行 download_models.py")
        return _summary()
    for m in models:
        ok(f"{m['id']:<22} {m['name']:<26} {m['family']:<12} {m['sample_rate']}Hz "
           f"{m['size_mb']:>5}MB  能力={','.join(m['capabilities'])}")
        if m["preset_spks"]:
            info(f"   预置音色：{'、'.join(m['preset_spks'])}")

    if args.quick:
        return _summary()

    # ---------------------------------------------------------- 5. 加载模型
    # 不给 --model 时优先测 CV3（推荐使用），其次 CV2，最后才退到任意一个
    preferred = ["cosyvoice3", "cosyvoice2"]
    target = args.model or next((p for p in preferred if any(m["id"] == p for m in models)), models[0]["id"])
    meta = next((m for m in models if m["id"] == target), None)
    if not meta:
        bad(f"指定的模型不存在：{target}")
        return _summary()

    step(f"5. 加载模型 {target}（{meta['name']}）")
    try:
        started = time.time()
        result = engine.load(target)
        ok(f"加载完成，{result['load_sec']} 秒" + ("（命中缓存）" if result.get("cached") else ""))
    except Exception as exc:  # noqa: BLE001
        bad(f"加载失败：{exc}", traceback.format_exc())
        return _summary()

    # ---------------------------------------------------------- 6. 注册音色
    step("6. 注册临时音色")
    # 优先用仓库自带示例音频；CV3 需要带 <|endofprompt|> 的文稿
    ref_src = config.VENDOR_DIR / "asset" / "zero_shot_prompt.wav"
    work_dir = config.DATA_DIR / "selftest"
    work_dir.mkdir(parents=True, exist_ok=True)
    ref_wav = work_dir / "ref.wav"
    if ref_src.is_file():
        shutil.copy2(ref_src, ref_wav)
        prompt_text = "希望你以后能够做的比我还好呦。"
    else:
        import numpy as np

        import audio

        audio.write_wav(ref_wav, (np.random.randn(24000 * 5) * 0.02).astype("float32"), 24000)
        prompt_text = "这是一段测试音频。"
        warn("没找到示例音频，用噪声代替，合成结果不会好听但能验证链路")

    voice_id = "v_selftest"
    try:
        engine.register_voice(target, voice_id, prompt_text, ref_wav)
        ok("声纹提取并缓存成功")
    except Exception as exc:  # noqa: BLE001
        bad(f"声纹注册失败：{exc}", traceback.format_exc())
        return _summary()

    # ---------------------------------------------------------- 7. 合成
    step("7. 合成测试")
    import audio

    text = "本地语音合成已经跑通了，这是一段用于验证的自检音频。"
    try:
        t0 = time.time()
        chunks = list(
            engine.synthesize(
                model_id=target,
                text=text,
                mode="zero_shot",
                voice_id=voice_id,
                speed=1.0,
                seed=0,
                stream=False,
            )
        )
        elapsed = time.time() - t0
        import numpy as np

        samples = np.concatenate(chunks) if len(chunks) > 1 else chunks[0]
        sr = engine.sample_rate(target)
        duration = audio.duration_of(samples, sr)
        out = work_dir / "zero_shot.wav"
        audio.write_wav(out, samples, sr)
        ok(f"输出 {duration:.2f} 秒 / {sr}Hz，耗时 {elapsed:.1f} 秒，RTF {elapsed/duration:.2f}")
        ok(f"落盘：{out}")
        peak = float(abs(samples).max()) if samples.size else 0.0
        if peak < 0.01:
            warn(f"波形峰值只有 {peak:.4f}，几乎是静音，结果可能不正常")
        else:
            ok(f"波形峰值 {peak:.3f}（正常范围 0.1–1.0）")
    except Exception as exc:  # noqa: BLE001
        bad(f"零样本合成失败：{exc}", traceback.format_exc())
        return _summary()

    # ---------------------------------------------------------- 8. 额外能力
    family = meta["family"]
    if family in {"cosyvoice2", "cosyvoice3"}:
        step("8. 跨语种 / 指令控制")
        for label, kwargs in (
            ("跨语种（中文音色说英文）", {"mode": "cross_lingual", "voice_id": voice_id,
                                     "text": "This is a cross lingual test from a Chinese voice."}),
            ("指令控制（四川话）", {"mode": "instruct", "voice_id": voice_id,
                                "prompt_wav": ref_wav,  # instruct 必须走参考音频文件，见 engine 注释
                                "text": "今天天气不错，我们出去走一走。",
                                "instruct": "You are a helpful assistant. 请用四川话表达。<|endofprompt|>"}),
        ):
            try:
                chunks = list(engine.synthesize(model_id=target, speed=1.0, seed=0, stream=False, **kwargs))
                import numpy as np

                s = np.concatenate(chunks) if len(chunks) > 1 else chunks[0]
                o = work_dir / f"{kwargs['mode']}.wav"
                audio.write_wav(o, s, engine.sample_rate(target))
                ok(f"{label}：{audio.duration_of(s, engine.sample_rate(target)):.2f} 秒 → {o.name}")
            except Exception as exc:  # noqa: BLE001
                bad(f"{label} 失败：{exc}", traceback.format_exc())

    if family == "cosyvoice" and meta["preset_spks"]:
        step("8. 预置音色")
        try:
            import numpy as np

            chunks = list(
                engine.synthesize(
                    model_id=target, text="预置音色测试。", mode="sft",
                    spk_id=meta["preset_spks"][0], speed=1.0, seed=0, stream=False,
                )
            )
            s = np.concatenate(chunks) if len(chunks) > 1 else chunks[0]
            out = work_dir / "sft.wav"
            audio.write_wav(out, s, engine.sample_rate(target))
            ok(f"预置音色「{meta['preset_spks'][0]}」合成成功 → {out.name}")
        except Exception as exc:  # noqa: BLE001
            bad(f"预置音色合成失败：{exc}", traceback.format_exc())

    return _summary()


def _summary() -> int:
    print("\n" + "=" * 68)
    if _failures:
        print(f"  {FAIL} 自检发现 {len(_failures)} 个问题：")
        for f in _failures:
            print(f"        · {f}")
        print("=" * 68)
        return 1
    print(f"  {PASS} 自检全部通过。双击 start_all.cmd 启动服务。")
    print("=" * 68)
    return 0


if __name__ == "__main__":
    sys.exit(main())
