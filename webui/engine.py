"""
CosyVoice 引擎层：模型发现、加载/切换、声纹注册、统一合成入口。

这一层是整套部署里唯一懂 CosyVoice 内部细节的地方，上层 server.py 只调它。

踩过的坑都固化在这里，改代码前先读这些注释：

1. CV3 会硬断言 <|endofprompt|> 存在（cosyvoice/llm/llm.py:479）
       assert 151646 in text, '<|endofprompt|> not detected ...'
   三个位置的注入方式还不一样：
       零样本   → 前缀加在 prompt_text 上
       跨语种   → prompt_text 被删掉了，前缀必须加在「待合成文本」上
       指令控制 → 前缀加在 instruct 上
   加错位置就是 assert 崩溃，Python 栈里看不出所以然。

2. CV2 / CV3 没有预置音色（仓库里没有 spk2info.pt，frontend.py:49 判空后 spk2info={}）。
   网上说「CosyVoice2 有中文女」是错的，那是 CosyVoice-300M-SFT（CV1）才有。

3. AutoModel 是函数不是类，各 family 的 __init__ 签名不同（CV3 没有 load_jit，
   CV1 没有 load_vllm）。直接传参必 TypeError，所以要按签名过滤。

4. speed != 1.0 与 stream=True 互斥（model.py:321 assert），必须降级。
"""
from __future__ import annotations

import gc
import inspect
import json
import re
import threading
import time
from collections import OrderedDict
from pathlib import Path
from typing import Any, Iterator

import numpy as np

import config
import qwen_backend

# 全模型共用的互斥锁：一张卡，物理上只能串行。
GPU_LOCK = threading.RLock()

CV3_PREFIX = "You are a helpful assistant.<|endofprompt|>"
# instruct 用的是「指令在前、EOP 在最后」，与参考文稿相反（见 _ensure_cv3_instruct）
CV3_INSTRUCT_PREFIX = "You are a helpful assistant. "

_YAML_FAMILY = OrderedDict(
    [
        ("cosyvoice.yaml", "cosyvoice"),
        ("cosyvoice2.yaml", "cosyvoice2"),
        ("cosyvoice3.yaml", "cosyvoice3"),
    ]
)

_FAMILY_DEFAULT_SR = {"cosyvoice": 22050, "cosyvoice2": 24000, "cosyvoice3": 24000}

# 模型列表的展示顺序：CV3 最好放第一位，创作台默认就选中它。
# 否则按目录名字母序会把 CosyVoice-300M-SFT 排在最前 —— 它恰好是能力最弱的
# （不支持克隆），用户一打开就看到「零样本」被置灰，体验很糟。
_FAMILY_RANK = {"cosyvoice3": 0, "cosyvoice2": 1, "cosyvoice": 2}

# 已知目录名 → 对外 id，保证契约里的 id 稳定可读
_KNOWN_IDS = {
    "fun-cosyvoice3-0.5b": "cosyvoice3",
    "cosyvoice3": "cosyvoice3",
    "cosyvoice2-0.5b": "cosyvoice2",
    "cosyvoice2": "cosyvoice2",
    "cosyvoice-300m-sft": "cosyvoice-300m-sft",
    "cosyvoice-300m": "cosyvoice-300m",
}


class EngineError(RuntimeError):
    def __init__(self, message: str, code: str = "ENGINE_ERROR"):
        super().__init__(message)
        self.code = code
        self.message = message


# ---------------------------------------------------------------- 模型发现

def _read_yaml_scalar(yaml_path: Path, key: str) -> str | None:
    """从 hyperpyyaml 配置里抠一个标量，避免为了列表模型去加载 3GB 权重。"""
    try:
        text = yaml_path.read_text(encoding="utf-8", errors="ignore")
    except OSError:
        return None
    m = re.search(rf"^{re.escape(key)}\s*:\s*([^\s#]+)", text, re.MULTILINE)
    return m.group(1) if m else None


def _dir_size_mb(path: Path) -> int:
    total = 0
    for f in path.rglob("*"):
        try:
            if f.is_file():
                total += f.stat().st_size
        except OSError:
            pass
    return int(total / (1024 * 1024))


def _slug_id(dir_name: str, family: str) -> str:
    key = dir_name.lower()
    if key in _KNOWN_IDS:
        return _KNOWN_IDS[key]
    if family == "cosyvoice" and "sft" in key:
        return "cosyvoice-300m-sft"
    base = re.sub(r"[^a-z0-9]+", "-", key).strip("-")
    return base or family


def discover_models() -> list[dict]:
    """扫描 models/ 与 models/finetuned/，返回可加载的模型清单。

    认目录的唯一标准是「里面有 cosyvoice*.yaml」。微调权重丢进
    models/finetuned/<任意名字>/ 就会被自动发现，不需要改代码。
    """
    found: dict[str, dict] = {}
    roots = [config.MODELS_DIR, config.MODELS_DIR / "finetuned"]
    for root in roots:
        if not root.is_dir():
            continue
        for sub in sorted(p for p in root.iterdir() if p.is_dir()):
            family = None
            yaml_path = None
            for yname, fam in _YAML_FAMILY.items():
                candidate = sub / yname
                if candidate.is_file():
                    family, yaml_path = fam, candidate
                    break
            if not family or not yaml_path:
                continue

            mid = _slug_id(sub.name, family)
            suffix = 2
            while mid in found:
                mid = f"{_slug_id(sub.name, family)}-{suffix}"
                suffix += 1

            sr = _read_yaml_scalar(yaml_path, "sample_rate")
            try:
                sample_rate = int(sr) if sr else _FAMILY_DEFAULT_SR[family]
            except ValueError:
                sample_rate = _FAMILY_DEFAULT_SR[family]

            preset: list[str] = []
            spk_file = sub / "spk2info.pt"
            if spk_file.is_file():
                try:
                    import torch

                    preset = list(torch.load(spk_file, map_location="cpu", weights_only=True).keys())
                except Exception:
                    preset = []

            caps = ["zero_shot", "cross_lingual", "instruct"] if family != "cosyvoice" else ["sft"]
            if family == "cosyvoice" and preset:
                caps = ["sft", "instruct"]
            # vc（换音）由基类 CosyVoice 提供，CosyVoice2/3 都继承得来。
            # 它的语义是「保留源音频的表演，替换音色」，和克隆/指令完全不是一回事。
            if family in {"cosyvoice2", "cosyvoice3"}:
                caps = caps + ["vc"]

            found[mid] = {
                "id": mid,
                "name": sub.name,
                "dir": str(sub),
                "family": family,
                "sample_rate": sample_rate,
                "size_mb": _dir_size_mb(sub),
                "capabilities": caps,
                "preset_spks": preset,
                "supports_stream": True,
                # CV2/CV3 的 speed 走 flow 插值，流式下不支持；CV1 同理
                "supports_speed": True,
                "note": {
                    "cosyvoice3": "9 语言 / 18 中文方言 / 情感控制",
                    "cosyvoice2": "稳定版，社区验证最多",
                    "cosyvoice": "含 7 个预置音色",
                }[family],
                "loaded": False,
            }
    return sorted(found.values(), key=lambda m: (_FAMILY_RANK.get(m["family"], 9), m["name"]))


# ---------------------------------------------------------------- 文本切分

_SENT_END = "。！？；!?;…\n"


def split_text(text: str, mode: str = "auto", max_chars: int = 120) -> list[str]:
    """把长文本切成适合单次合成的片段。

    为什么要自己切：CosyVoice 内部按 80 token 切句，但那是 token 级、且不保留
    原始分段边界，做「台词本」时我们需要按行/按句可控，并且能插入段间静音。
    """
    text = (text or "").replace("\r\n", "\n").strip()
    if not text:
        return []
    if mode == "none":
        return [text]

    if mode == "line":
        raw = [ln.strip() for ln in text.split("\n")]
        return [ln for ln in raw if ln]

    # auto：先按句末标点切，再合并过短的，硬切过长的
    parts: list[str] = []
    buf = ""
    for ch in text:
        if ch == "\n":
            if buf.strip():
                parts.append(buf.strip())
            buf = ""
            continue
        buf += ch
        if ch in _SENT_END:
            if buf.strip():
                parts.append(buf.strip())
            buf = ""
    if buf.strip():
        parts.append(buf.strip())

    merged: list[str] = []
    for piece in parts:
        if merged and len(merged[-1]) + len(piece) <= max_chars:
            merged[-1] = merged[-1] + piece
        else:
            merged.append(piece)

    out: list[str] = []
    for piece in merged:
        if len(piece) <= max_chars * 1.6:
            out.append(piece)
            continue
        # 超长段（没有标点的长句）硬切，优先在逗号处断
        rest = piece
        while len(rest) > max_chars * 1.6:
            window = rest[: int(max_chars * 1.6)]
            cut = max(window.rfind("，"), window.rfind(","), window.rfind("、"), window.rfind(" "))
            cut = cut + 1 if cut > max_chars * 0.5 else int(max_chars * 1.6)
            out.append(rest[:cut])
            rest = rest[cut:]
        if rest:
            out.append(rest)
    return out


# ---------------------------------------------------------------- 引擎

class Engine:
    def __init__(self) -> None:
        self._model: Any = None
        self._model_id: str | None = None
        self._load_error: str | None = None
        self._tn_mode: str = "none"
        self._qwen_id: str | None = None
        self._qwen_sr: int = 24000
        self._spk_lock = threading.Lock()
        # GPU 状态缓存：/health 必须永远"立刻返回"。
        # 之前 status() 里同步调 torch.cuda.mem_get_info()，合成占着 GPU 时这个调用会
        # 阻塞若干秒甚至几十秒 → /health 超时 → 前端误报"连接中断，正在重试…"，
        # 而后端其实一直在正常合成。改为后台线程每 2 秒采样一次，接口只读缓存。
        self._gpu: dict[str, Any] = {"name": "unknown", "total_mb": 0, "used_mb": 0}
        self._gpu_thread = threading.Thread(
            target=self._gpu_loop, name="opentts-gpu", daemon=True
        )
        self._gpu_thread.start()

    def _gpu_loop(self) -> None:
        while True:
            try:
                import torch

                if torch.cuda.is_available():
                    free, total = torch.cuda.mem_get_info()
                    self._gpu = {
                        "name": torch.cuda.get_device_name(0),
                        "total_mb": int(total / 1024 / 1024),
                        "used_mb": int((total - free) / 1024 / 1024),
                    }
                else:
                    self._gpu = {"name": "CPU", "total_mb": 0, "used_mb": 0}
            except Exception:
                pass
            time.sleep(2.0)

    # ---------------------------------------------------------- 清单

    def models(self) -> list[dict]:
        items = discover_models()
        loaded_local = self._model is not None
        for it in items:
            it["loaded"] = loaded_local and it["id"] == self._model_id
        # 追加 Qwen3-TTS（另一个服务/另一个环境）。服务没起来时返回空列表，
        # 对本地模型没有任何影响——不引入新的失败点。
        items.extend(qwen_backend.models())
        return items

    def model_meta(self, model_id: str) -> dict:
        for it in self.models():
            if it["id"] == model_id:
                return it
        raise EngineError(f"没有找到模型 {model_id}，检查 models 目录", "MODEL_NOT_FOUND")

    @property
    def loaded_id(self) -> str | None:
        return self._qwen_id or self._model_id

    # ---------------------------------------------------------- 加载

    def _import_cosyvoice(self):
        if not config.cosyvoice_available():
            raise EngineError(
                f"找不到 CosyVoice 源码：{config.VENDOR_DIR}。请重新解压 vendor/CosyVoice。",
                "VENDOR_MISSING",
            )
        try:
            from cosyvoice.cli.cosyvoice import AutoModel, CosyVoice, CosyVoice2, CosyVoice3

            return AutoModel, {"cosyvoice": CosyVoice, "cosyvoice2": CosyVoice2, "cosyvoice3": CosyVoice3}
        except ImportError as exc:
            raise EngineError(
                f"CosyVoice 依赖没装全：{exc}。跑一遍 install_deps.ps1。", "DEPENDENCY_MISSING"
            ) from exc

    def load(self, model_id: str) -> dict:
        """加载模型；已加载同一个就直接返回。"""
        # Qwen3-TTS 走独立服务：先卸掉本地模型腾显存，再让对面加载
        if qwen_backend.is_ours(model_id):
            with GPU_LOCK:
                if self._qwen_id == model_id and qwen_backend.loaded_variant():
                    return {"id": model_id, "load_sec": 0.0, "cached": True}
                self._unload_locked()
                try:
                    # 对外只有一个 qwen3-tts，预加载先挑最通用的变体（有内置音色+指令）
                    info = qwen_backend.load()
                except Exception as exc:  # noqa: BLE001
                    raise EngineError(f"Qwen3-TTS 加载失败：{exc}", "MODEL_LOAD_FAILED") from exc
                self._qwen_id = model_id
                return {
                    "id": model_id,
                    "load_sec": info.get("load_sec", 0.0),
                    "cached": bool(info.get("cached")),
                }

        with GPU_LOCK:
            if self._model_id == model_id and self._model is not None:
                return {"id": model_id, "load_sec": 0.0, "cached": True}

            meta = self.model_meta(model_id)
            AutoModel, classes = self._import_cosyvoice()

            # 按目标类的构造函数签名过滤参数，避免 CV1/CV3 签名差异导致 TypeError
            cls = classes[meta["family"]]
            allowed = set(inspect.signature(cls.__init__).parameters)
            want = {
                "model_dir": meta["dir"],
                "fp16": config.FP16,
                "load_jit": False,
                "load_trt": False,
                "load_vllm": False,
                "trt_concurrent": 1,
            }
            kwargs = {k: v for k, v in want.items() if k in allowed}

            self._unload_locked()
            self._configure_torch()
            started = time.time()
            try:
                model = AutoModel(**kwargs)
            except Exception as exc:  # noqa: BLE001  —— 加载失败要把原因带回前端
                self._load_error = f"{type(exc).__name__}: {exc}"
                raise EngineError(f"模型加载失败：{exc}", "MODEL_LOAD_FAILED") from exc

            self._model = model
            self._model_id = model_id
            self._load_error = None
            self._restore_spkinfo(model, model_id)
            # 装文本正则化：wetext 资源已不可下载，用自带实现顶上
            # （详见 tn.py 顶部说明；不装的话数字会被读成「三零」）
            try:
                import tn

                self._tn_mode = tn.install(model)
            except Exception as exc:  # noqa: BLE001
                self._tn_mode = "none"
                print(f"[warn] 文本正则化安装失败，数字/单位不会规范化：{exc}")
            return {"id": model_id, "load_sec": round(time.time() - started, 2), "cached": False}

    def _unload_locked(self) -> None:
        # 6GB 卡上两边不可能共存：卸本地模型时也把 Qwen 卸掉
        had_local = self._model is not None or self._qwen_id is not None
        self._model = None
        self._model_id = None
        self._qwen_id = None
        qwen_backend.unload()
        if not had_local:
            return
        gc.collect()
        try:
            import torch

            torch.cuda.empty_cache()
        except Exception:
            pass

    def unload(self) -> None:
        with GPU_LOCK:
            self._unload_locked()

    def require(self, model_id: str | None) -> Any:
        target = model_id or self._model_id
        if not target:
            raise EngineError("还没选模型", "NO_MODEL")
        if self._model is None or self._model_id != target:
            self.load(target)
        return self._model

    # ---------------------------------------------------------- 声纹缓存持久化

    def _spkinfo_path(self, model_id: str) -> Path:
        return config.SPKINFO_DIR / f"{model_id}.pt"

    def _restore_spkinfo(self, model: Any, model_id: str) -> None:
        """把上次注册的音色恢复到 frontend.spk2info，避免每次重启都要重新提特征。"""
        path = self._spkinfo_path(model_id)
        if not path.is_file():
            return
        try:
            import torch

            data = torch.load(path, map_location=model.frontend.device, weights_only=True)
            if isinstance(data, dict):
                model.frontend.spk2info.update(data)
        except Exception:
            # 缓存坏了不影响主流程，下次注册会重建
            path.unlink(missing_ok=True)

    def _save_spkinfo(self, model: Any, model_id: str) -> None:
        path = self._spkinfo_path(model_id)
        path.parent.mkdir(parents=True, exist_ok=True)
        try:
            import torch

            torch.save(model.frontend.spk2info, path)
        except Exception:
            pass

    # ---------------------------------------------------------- 注册音色

    def register_voice(
        self,
        model_id: str,
        voice_id: str,
        prompt_text: str,
        prompt_wav: Path,
    ) -> dict:
        """用一段参考音频算出声纹并缓存到模型里。这一步比合成慢，所以要持久化。"""
        meta = self.model_meta(model_id)
        if meta["family"] == "qwen3tts":
            # Qwen 走独立服务，没有 spk2info；提前拒绝，避免先卸模型再抛 AttributeError
            raise EngineError(
                "Qwen3-TTS 没有声纹缓存，不需要（也不能）注册声纹", "VOICE_REGISTER_UNSUPPORTED"
            )
        with GPU_LOCK, self._spk_lock:
            model = self.require(model_id)
            text = prompt_text or ""
            if meta["family"] == "cosyvoice3":
                text = _ensure_cv3_prefix(text)
            try:
                ok = model.add_zero_shot_spk(text, str(prompt_wav), voice_id)
            except Exception as exc:  # noqa: BLE001
                raise EngineError(f"声纹提取失败：{exc}", "VOICE_REGISTER_FAILED") from exc
            if not ok:
                raise EngineError("声纹提取失败：模型返回 False", "VOICE_REGISTER_FAILED")
            self._save_spkinfo(model, model_id)
            return {"ok": True, "voice_id": voice_id, "family": meta["family"]}

    def has_spk(self, model_id: str, voice_id: str) -> bool:
        if self._model is None or self._model_id != model_id:
            return False
        return voice_id in getattr(self._model.frontend, "spk2info", {})

    def ensure_spk(self, voice: dict, ref_wav: Path, model_id: str | None = None) -> None:
        """模型刚切过来时缓存可能还没装载，按需补一次。

        model_id 是「本次要用来合成的模型」：同家族但不同模型（例如基准 CV3 与
        models/finetuned/ 里的微调 CV3）共用音色时，声纹必须注册到目标模型，
        否则注册写在 A 的 spk2info、合成却在 B 上查不到，报「音色缓存丢失」。
        """
        target = model_id or voice["model_id"]
        model = self.require(target)
        if voice["id"] in getattr(model.frontend, "spk2info", {}):
            return
        self.register_voice(target, voice["id"], voice.get("prompt_text") or "", ref_wav)

    # ---------------------------------------------------------- 合成

    def synthesize(
        self,
        *,
        model_id: str,
        text: str,
        mode: str,
        voice_id: str | None = None,
        spk_id: str | None = None,
        prompt_text: str | None = None,
        prompt_wav: Path | None = None,
        source_wav: Path | None = None,
        instruct: str | None = None,
        speed: float = 1.0,
        seed: int = 0,
        text_frontend: bool = True,
        stream: bool = False,
    ) -> Iterator[np.ndarray]:
        """统一合成入口，逐块 yield float32 单声道波形。"""
        meta = self.model_meta(model_id)
        family = meta["family"]
        text = (text or "").strip()
        # vc（换音）不需要文本：内容、韵律、情绪全部来自源音频
        if not text and mode != "vc":
            raise EngineError("合成文本为空", "EMPTY_TEXT")

        # Qwen3-TTS 是另一个进程/环境，走独立后端；接口语义（speaker/instruct）与
        # CosyVoice 完全不同，所以单独分流，不走下面的 CosyVoice 分支。
        if family == "qwen3tts":
            yield from self._synthesize_qwen(
                model_id,
                text=text,
                mode=mode,
                spk_id=spk_id,
                instruct=instruct,
                prompt_wav=prompt_wav,
                prompt_text=prompt_text,
            )
            return

        # speed 与 stream 在 CosyVoice 内部互斥（model.py:321），这里显式降级
        if stream and abs(float(speed) - 1.0) > 1e-6:
            stream = False

        with GPU_LOCK:
            model = self.require(model_id)
            self._set_seed(seed)

            use_voice = voice_id if (voice_id and self.has_spk(model_id, voice_id)) else ""
            if voice_id and not use_voice:
                raise EngineError("音色缓存丢失，请在音色库重新注册该音色", "VOICE_NOT_READY")

            # 注意：instruct 模式即使有音色缓存也必须拿到音频路径（分支里会自己补），
            # 所以这里只判断「既没音色也没上传音频」的情况
            needs_audio = (
                (mode in {"zero_shot", "cross_lingual"} and not use_voice)
                or (mode == "instruct" and family != "cosyvoice" and not use_voice)
            )
            if needs_audio and (prompt_wav is None or not Path(prompt_wav).is_file()):
                raise EngineError("这个模式需要参考音频，请上传或选择已有音色", "PROMPT_WAV_REQUIRED")

            common = {"stream": stream, "speed": float(speed), "text_frontend": bool(text_frontend)}

            if mode == "vc":
                # 换音（voice conversion）：保留源音频的内容/韵律/情绪/语速，只把音色换成目标音色。
                # 原理见 cosyvoice/cli/frontend.py:frontend_vc ——
                #   源音频 → speech token（决定说什么、怎么起伏）
                #   目标音频 → prompt token + mel + speaker embedding（决定音色）
                # 所以它**不是**重新合成，也就不会丢掉你录音里的表演细节。
                if source_wav is None or not Path(source_wav).is_file():
                    raise EngineError(
                        "换音需要先上传「源音频」——也就是你自己录的那段话",
                        "SOURCE_WAV_REQUIRED",
                    )
                if prompt_wav is None or not Path(prompt_wav).is_file():
                    raise EngineError(
                        "换音需要选择「目标音色」——想换成谁的声音",
                        "PROMPT_WAV_REQUIRED",
                    )
                gen = model.inference_vc(
                    str(source_wav), str(prompt_wav), stream=stream, speed=float(speed)
                )

            elif mode == "sft":
                if not spk_id:
                    raise EngineError("预置音色模式必须指定 spk_id", "SPK_REQUIRED")
                # CV2/CV3 的 spk2info 是空的（仓库没带预置音色），直接查一下更友好
                if spk_id not in getattr(model.frontend, "spk2info", {}):
                    raise EngineError(
                        f"当前模型没有预置音色「{spk_id}」。只有 CosyVoice-300M-SFT 带预置音色，"
                        f"其它模型请用零样本克隆",
                        "SPK_NOT_FOUND",
                    )
                gen = model.inference_sft(text, spk_id, **common)

            elif mode == "zero_shot":
                ptext = prompt_text or ""
                if family == "cosyvoice3":
                    ptext = _ensure_cv3_prefix(ptext)
                gen = model.inference_zero_shot(
                    text, ptext, str(prompt_wav) if prompt_wav else "", zero_shot_spk_id=use_voice, **common
                )

            elif mode == "cross_lingual":
                # CV3 的 prompt_text 在跨语种模式下会被删掉，前缀只能加在正文上
                body = _ensure_cv3_prefix(text) if family == "cosyvoice3" else text
                gen = model.inference_cross_lingual(
                    body, str(prompt_wav) if prompt_wav else "", zero_shot_spk_id=use_voice, **common
                )

            elif mode == "instruct":
                ins = (instruct or "").strip()
                if not ins:
                    raise EngineError("自然语言控制需要填写 instruct", "INSTRUCT_REQUIRED")
                if family == "cosyvoice3":
                    ins = _ensure_cv3_instruct(ins)
                if family == "cosyvoice" and not prompt_wav:
                    if not spk_id:
                        raise EngineError("CosyVoice1 的指令控制需要选择预置音色", "SPK_REQUIRED")
                    gen = model.inference_instruct(text, spk_id, ins, **common)
                else:
                    # 关键：这里必须传 prompt_wav 且 zero_shot_spk_id 留空。
                    # frontend_instruct2 → frontend_zero_shot 在 zero_shot_spk_id 非空时
                    # 会整个改用 spk2info（含原始文稿），instruct 文本被静默丢弃，
                    # 指令就失效了。代价是每次多一次声纹特征提取（约 0.2s）。
                    ref = prompt_wav
                    if ref is None and use_voice:
                        # 调用方只给了 voice_id 时自己去把参考音频找出来
                        import store

                        candidate = store.voice_ref_path(use_voice)
                        if candidate.is_file():
                            ref = candidate
                    if ref is None:
                        raise EngineError(
                            "自然语言控制必须有参考音频（音色库里该音色的原音频丢失了）",
                            "PROMPT_WAV_REQUIRED",
                        )
                    gen = model.inference_instruct2(
                        text, ins, str(ref), zero_shot_spk_id="", **common
                    )
            else:
                raise EngineError(f"未知模式 {mode}", "BAD_MODE")

            for out in gen:
                speech = out["tts_speech"]
                arr = speech.detach().to("cpu").float().reshape(-1).numpy()
                if arr.size:
                    yield arr

    def _synthesize_qwen(
        self,
        model_id: str,
        *,
        text: str,
        mode: str,
        spk_id: str | None,
        instruct: str | None,
        prompt_wav: Any,
        prompt_text: str | None = None,
    ) -> Iterator[np.ndarray]:
        """Qwen3-TTS 分支。

        与 CosyVoice 的差异：
        - 音色用 `speaker`（9 个内置名）而不是零样本声纹缓存
        - `instruct` 是普通自然语言，**不能**带 CV3 那套 `You are a helpful assistant. …<|endofprompt|>`
        - CustomVoice 不支持克隆；克隆要用 Base 模型 + 参考音频
        """
        from pathlib import Path

        meta = self.model_meta(model_id)
        speaker = (spk_id or "").strip() or None
        ins = (instruct or "").strip() or None

        # 对外只有一个 qwen3-tts，子变体由 qwen_backend.route_key() 按功能自动选：
        #   参考音频 → Base；选了内置音色 → CustomVoice；纯文字描述 → VoiceDesign
        # 这里只做输入合法性校验，并把具体该用哪个变体的判断留给后端。
        if mode == "sft":
            if not speaker:
                raise EngineError("预置音色模式必须选择一个内置音色", "SPK_REQUIRED")
        elif mode == "instruct":
            if speaker:
                pass                      # → CustomVoice（内置音色 + 指令）
            elif not ins:
                raise EngineError(
                    "指令模式要么选一个内置音色，要么写一段音色描述（不选音色时按文字描述生成）",
                    "INSTRUCT_REQUIRED",
                )
        elif mode in {"zero_shot", "cross_lingual"}:
            if not prompt_wav or not Path(prompt_wav).is_file():
                raise EngineError(
                    "克隆模式需要参考音频。可在音色库选一个音色，或切到「临时参考音频」上传。",
                    "PROMPT_WAV_REQUIRED",
                )
        else:
            raise EngineError(f"Qwen3-TTS 不支持模式 {mode}", "BAD_MODE")

        with GPU_LOCK:
            # 不预先加载某个变体：synthesize 内部会路由，服务端按需要切换（约 7 秒）
            if self._qwen_id != model_id:
                self._unload_locked()
                self._qwen_id = model_id
            try:
                audio, sr, info = qwen_backend.synthesize(
                    model_id,
                    text=text,
                    mode=mode,
                    spk_id=speaker,
                    instruct=ins,
                    ref_audio=str(prompt_wav) if prompt_wav else None,
                    ref_text=(prompt_text or "").strip() or None,
                )
            except Exception as exc:  # noqa: BLE001
                raise EngineError(f"Qwen3-TTS 合成失败：{exc}", "QWEN_FAILED") from exc

            # 记录实际采样率，供 pipeline 拼接与落盘使用
            self._qwen_sr = sr
        yield audio

    @staticmethod
    def _configure_torch() -> None:
        """在加载模型前打开 TF32 等加速开关。

        实测（RTX 3060 Laptop 6GB，CosyVoice3，7 秒中文）：
            默认           RTF 1.25
            fp16=True      RTF 1.02
            TF32（本函数） RTF 0.84   ← 采用
        TF32 只影响 fp32 矩阵乘的尾数精度，TTS 输出听感无差异，性价比最高。
        """
        try:
            import torch

            if not torch.cuda.is_available():
                return
            if config.TF32:
                torch.backends.cuda.matmul.allow_tf32 = True
                torch.backends.cudnn.allow_tf32 = True
                # high = TF32；highest 会退回完整 fp32
                torch.set_float32_matmul_precision("high")
            # 固定输入尺寸变化不大，benchmark 反而多花时间，默认不开
            torch.backends.cudnn.benchmark = False
        except Exception:
            pass

    @staticmethod
    def _set_seed(seed: int) -> None:
        try:
            from cosyvoice.utils.common import set_all_random_seed

            set_all_random_seed(int(seed))
        except Exception:
            pass

    # ---------------------------------------------------------- 信息

    def status(self) -> dict:
        """健康检查用。**不要在这里做任何可能阻塞的 CUDA 调用**（见 __init__ 里的说明）。"""
        gpu = dict(self._gpu)
        # Qwen3-TTS 在另一个进程里占显存，本进程的采样看不到它，所以用对方的数字
        if self._qwen_id:
            j = qwen_backend.probe()
            if j and j.get("gpu"):
                gpu = dict(j["gpu"])
        return {
            "loaded_model": self._qwen_id or self._model_id,
            "load_error": self._load_error,
            "tn": self._tn_mode,
            "gpu": gpu,
            "qwen_available": qwen_backend.available(),
        }

    def sample_rate(self, model_id: str | None = None) -> int:
        if self._qwen_id and (not model_id or model_id == self._qwen_id):
            return int(self._qwen_sr or 24000)
        if self._model is not None and self._model_id == (model_id or self._model_id):
            return int(self._model.sample_rate)
        try:
            return int(self.model_meta(model_id or "")["sample_rate"])
        except EngineError:
            return 24000


def _ensure_cv3_prefix(text: str) -> str:
    """给「参考文稿 / 跨语种正文」补 CV3 的 system 前缀。

    这类输入的官方格式是 EOP 在前、内容在后：
        You are a helpful assistant.<|endofprompt|>希望你以后能够做的比我还好呦。

    注意：**指令控制（instruct）不能用这个函数**，格式相反，见 _ensure_cv3_instruct。
    """
    if "<|endofprompt|>" in (text or ""):
        return text
    return CV3_PREFIX + (text or "")


def _ensure_cv3_instruct(text: str) -> str:
    """给 instruct 补 CV3 的指令包装。

    指令的官方格式是「指令在前、EOP 在最后」，与参考文稿相反：
        You are a helpful assistant. 请用广东话表达。<|endofprompt|>

    历史 bug：这里曾错误复用 _ensure_cv3_prefix，拼成
        You are a helpful assistant.<|endofprompt|>配音旁白，读这段句子
    EOP 之后的内容会被模型当成**要朗读的正文**，于是把指令原样念了出来。
    """
    t = (text or "").strip()
    if not t:
        return t
    if "<|endofprompt|>" in t:
        # 已经是完整格式（预置指令、或组合后的结果），原样使用
        return t
    if not t.startswith("You are a helpful assistant"):
        t = CV3_INSTRUCT_PREFIX + t
    # EOP 前面必须有句末标点，否则 EOP 会和最后一个字粘在一起
    if not t.endswith(("。", "！", "？", ".", "!", "?")):
        t = t + "。"
    return t + "<|endofprompt|>"


engine = Engine()
