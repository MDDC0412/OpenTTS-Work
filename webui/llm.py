"""
LLM 助手：根据**正文**自动生成 TTS 的「自然语言指令」。

## 解决什么问题

用户面对「正文」时，往往不知道该写什么指令。例如一段冷静的旁白，合适的指令可能是
「语速缓慢，语气低沉克制」；而一段产品广告可能需要「语速轻快，语气热情有说服力」。
这件事 LLM 很擅长，所以让用户配一个 OpenAI 兼容端点，由它来写。

## 只依赖 OpenAI 协议

不绑定具体厂商：OpenAI / DeepSeek / 通义 / 本地 Ollama / LM Studio / vLLM 都能用，
只要提供 `base_url` + `api_key` + `model`。请求直接走 `/chat/completions`，
不引入 openai SDK（主环境里没有，也不想为这一个功能加依赖）。

## 配置存放

`data/llm.json`（不进版本库）。api_key 明文存本地文件——这是家用本机的取舍，
接口返回给前端时会打码。
"""
from __future__ import annotations

import json
import re
import os
from typing import Any

import requests

import config

CONFIG_PATH = config.DATA_DIR / "llm.json"

DEFAULTS: dict[str, Any] = {
    "base_url": "",
    "api_key": "",
    "model": "",
    "temperature": 0.7,
    "timeout": 60,
}


class LLMError(RuntimeError):
    def __init__(self, message: str, code: str = "LLM_ERROR"):
        super().__init__(message)
        self.message = message
        self.code = code


# ---------------------------------------------------------------- 配置

def load_config() -> dict:
    cfg = dict(DEFAULTS)
    if CONFIG_PATH.is_file():
        try:
            with CONFIG_PATH.open("r", encoding="utf-8") as fh:
                data = json.load(fh)
            if isinstance(data, dict):
                for k in DEFAULTS:
                    if k in data and data[k] is not None:
                        cfg[k] = data[k]
        except (json.JSONDecodeError, OSError):
            pass
    return cfg


def save_config(patch: dict) -> dict:
    cfg = load_config()
    for k in ("base_url", "api_key", "model"):
        if k in patch and patch[k] is not None:
            cfg[k] = str(patch[k]).strip()
    if "temperature" in patch and patch["temperature"] is not None:
        try:
            cfg["temperature"] = max(0.0, min(2.0, float(patch["temperature"])))
        except (TypeError, ValueError):
            pass
    if "timeout" in patch and patch["timeout"] is not None:
        try:
            cfg["timeout"] = max(5, min(600, int(patch["timeout"])))
        except (TypeError, ValueError):
            pass
    CONFIG_PATH.parent.mkdir(parents=True, exist_ok=True)
    tmp = CONFIG_PATH.with_suffix(".tmp")
    with tmp.open("w", encoding="utf-8") as fh:
        json.dump(cfg, fh, ensure_ascii=False, indent=2)
    os.replace(tmp, CONFIG_PATH)
    return cfg


def public_config() -> dict:
    """给前端看的版本：api_key 只暴露"有没有配"。"""
    cfg = load_config()
    return {
        "configured": configured(cfg),
        "base_url": cfg.get("base_url") or "",
        "model": cfg.get("model") or "",
        "has_key": bool(cfg.get("api_key")),
        "temperature": cfg.get("temperature", 0.7),
    }


def configured(cfg: dict | None = None) -> bool:
    c = cfg or load_config()
    return bool(c.get("base_url") and c.get("model"))


def _endpoint(cfg: dict) -> str:
    base = str(cfg.get("base_url") or "").strip().rstrip("/")
    if not base:
        raise LLMError("还没有配置 LLM 接口地址", "LLM_NOT_CONFIGURED")
    if base.endswith("/chat/completions"):
        return base
    # 用户可能只填了主机或主机+端口，补上 /v1
    if not (base.endswith("/v1") or "/v1/" in base):
        base = base + "/v1"
    return base + "/chat/completions"


def _headers(cfg: dict) -> dict:
    h = {"Content-Type": "application/json"}
    key = str(cfg.get("api_key") or "").strip()
    if key:
        h["Authorization"] = "Bearer " + key
    return h


# ---------------------------------------------------------------- 调用

def chat(messages: list[dict], *, temperature: float | None = None, max_tokens: int = 400) -> str:
    cfg = load_config()
    if not configured(cfg):
        raise LLMError("还没有配置 LLM（需要接口地址 + 模型名）", "LLM_NOT_CONFIGURED")
    payload = {
        "model": cfg["model"],
        "messages": messages,
        "temperature": cfg["temperature"] if temperature is None else temperature,
        "max_tokens": max_tokens,
        "stream": False,
    }
    try:
        r = requests.post(
            _endpoint(cfg), headers=_headers(cfg), json=payload, timeout=int(cfg["timeout"])
        )
    except requests.exceptions.Timeout:
        raise LLMError(f"LLM 请求超时（{cfg['timeout']} 秒）", "LLM_TIMEOUT") from None
    except requests.exceptions.ConnectionError as exc:
        raise LLMError(f"连不上 LLM 接口：{exc}", "LLM_UNREACHABLE") from None
    except Exception as exc:  # noqa: BLE001
        raise LLMError(f"LLM 请求失败：{exc}", "LLM_ERROR") from None

    if r.status_code != 200:
        snippet = (r.text or "")[:300]
        raise LLMError(f"LLM 返回 {r.status_code}：{snippet}", "LLM_HTTP_ERROR")

    try:
        data = r.json()
    except Exception:
        raise LLMError("LLM 返回的不是 JSON", "LLM_BAD_RESPONSE") from None

    try:
        content = data["choices"][0]["message"].get("content")
    except (KeyError, IndexError, TypeError, AttributeError):
        raise LLMError(f"LLM 返回结构异常：{str(data)[:200]}", "LLM_BAD_RESPONSE") from None
    # content 可能是 null（max_tokens 被推理过程占满、或只返回 tool_calls）。
    # str(None) 会得到字面量 "None"，非空，于是被当成指令返回给用户。
    if not isinstance(content, str) or not content.strip():
        raise LLMError(
            "LLM 返回空内容（可能被 max_tokens 截断，或只返回了 tool_calls）", "LLM_EMPTY"
        )
    return content.strip()


def test_connection() -> dict:
    """连通性测试：让模型回一个固定词，成本最低。"""
    out = chat(
        [{"role": "user", "content": "只回复两个字：可用"}],
        temperature=0.0,
        max_tokens=16,
    )
    return {"reply": out[:40]}


# ---------------------------------------------------------------- 生成指令

_SYSTEM = (
    "你是一位资深配音导演，为语音合成（TTS）系统撰写「指令」。"
    "只输出指令正文本身：不要解释、不要加引号、不要用 markdown、不要写「指令：」。"
)

_TARGET_INSTRUCT = (
    "任务：给下面的正文写一条中文 TTS 指令，用来控制语气、情绪、语速、音量或方言。\n"
    "要求：\n"
    "1) 只写一条，25 字以内，直接以动词或描述开头（例如「语速缓慢，语气低沉克制」）。\n"
    "2) 不要出现 <|endofprompt|> 之类的特殊标记，不要重复正文内容。\n"
    "3) 只写与这段正文最匹配的气质；正文没有明显情绪时，就写中性自然的播报要求。\n"
    "4) 可从这些维度选 1-2 个：情绪（如开心/悲伤/生气/平静/紧张）、"
    "语速（很慢/偏慢/正常/偏快/很快）、音量（很轻/轻声/正常/大声）、"
    "风格（新闻播音/纪录片旁白/诗歌朗诵/耳语/撒娇/严肃）、方言（四川话/东北话/粤语等）。\n"
)

_TARGET_DESIGN = (
    "任务：根据下面这段正文的气质，写一段中文「音色描述」，用于从零生成一个匹配的声音。\n"
    "要求：\n"
    "1) 60 字以内，描述音色本身：性别、大致年龄、音质（低沉/清亮/沙哑/柔和）、"
    "语速倾向、口音或场景感（例如「深夜电台」「少年感」）。\n"
    "2) 不要出现 <|endofprompt|>，不要引号，不要解释。\n"
    "3) 只写一段，直接开始描述。\n"
)


def suggest_instruct(text: str, target: str = "instruct", hint: str = "") -> dict:
    """根据正文生成一条指令（target='instruct'）或音色描述（target='design'）。"""
    body = (text or "").strip()
    if not body:
        raise LLMError("正文为空，无法生成指令", "EMPTY_TEXT")

    rule = _TARGET_DESIGN if target == "design" else _TARGET_INSTRUCT
    user = rule
    if hint.strip():
        user += f"\n额外要求：{hint.strip()}\n"
    user += f"\n正文：\n{body[:1500]}"

    raw = chat(
        [{"role": "system", "content": _SYSTEM}, {"role": "user", "content": user}],
        max_tokens=200,
    )
    clean = _clean(raw)
    if not clean:
        raise LLMError("LLM 没有返回有效内容", "LLM_EMPTY")
    return {"instruct": clean[:200], "raw": raw[:400]}


def _clean(raw: str) -> str:
    """清掉模型可能加的包裹（引号、markdown、『指令：』『第1行：』前缀、编号）。"""
    s = (raw or "").strip()
    # 去掉 ``` 代码块围栏
    if s.startswith("```"):
        s = s.strip("`")
        if "\n" in s:
            s = s.split("\n", 1)[1]
    s = s.strip().strip('"').strip("「").strip("」").strip("'")
    for prefix in ("指令：", "指令:", "音色描述：", "音色描述:", "描述：", "描述:"):
        if s.startswith(prefix):
            s = s[len(prefix):].strip()
    # 「第1行：xxx」「1. xxx」「1、xxx」这类编号前缀（批量生成时模型爱加）
    m = re.match(r"^第\s*\d+\s*行\s*[：:、.]\s*", s)
    if m:
        s = s[m.end():].strip()
    m = re.match(r"^\d+\s*[.、．)）]\s*", s)
    if m:
        s = s[m.end():].strip()
    return s.replace("\n", " ").strip()


_POLISH_HINT = (
    "任务：把下面这条已有的 TTS 指令改写得更自然、更适合语音模型理解。\n"
    "要求：\n"
    "1) 保持原意，不要新增无关要求；可以补充具体的语速/语气细节，让它更可执行。\n"
    "2) 25 字以内，中文，只输出改写后的指令本身，不要解释、不要引号。\n"
    "3) 不要出现 <|endofprompt|> 之类的特殊标记。\n"
)


def polish_instruct(instruct: str, context: str = "") -> dict:
    """润色已有指令（手写的也行）。"""
    text = (instruct or "").strip()
    if not text:
        raise LLMError("当前没有指令可润色", "EMPTY_INSTRUCT")
    user = _POLISH_HINT
    if context.strip():
        user += f"\n参考正文（只用于把握语气，不要复述）：\n{context.strip()[:600]}\n"
    user += f"\n原指令：{text[:400]}"
    raw = chat(
        [{"role": "system", "content": _SYSTEM}, {"role": "user", "content": user}],
        max_tokens=200,
    )
    clean = _clean(raw)
    if not clean:
        raise LLMError("LLM 没有返回有效内容", "LLM_EMPTY")
    return {"instruct": clean[:200], "original": text, "raw": raw[:400]}


_BATCH_RULE = (
    "任务：下面是多行台词，请**按顺序**为每一行写一条中文 TTS 指令（控制情绪/语速/语气），"
    "要体现各行的差别。\n"
    "要求：\n"
    "1) 每行 20 字以内，只写指令本身，不要复述台词。\n"
    "2) 只输出一个 JSON 数组，长度必须等于行数，元素是字符串。"
    "不要代码块围栏、不要解释、不要编号。\n"
    "3) 不要出现 <|endofprompt|>。\n"
)


def suggested_line_instructs(lines: list[str], hint: str = "") -> dict:
    """台词本：为每一行单独生成指令（广播剧场景，不同台词不同语气）。"""
    cleaned = [str(x or "").strip() for x in (lines or [])]
    cleaned = [x for x in cleaned if x]
    if not cleaned:
        raise LLMError("没有可用的台词行", "EMPTY_TEXT")
    if len(cleaned) > 60:
        raise LLMError(f"一次最多 60 行（当前 {len(cleaned)} 行），请分批处理", "TOO_MANY_LINES")

    numbered = "\n".join(f"{i + 1}. {t[:200]}" for i, t in enumerate(cleaned))
    user = _BATCH_RULE
    if hint.strip():
        user += f"\n额外要求：{hint.strip()}\n"
    user += f"\n共 {len(cleaned)} 行台词：\n{numbered}"

    raw = chat(
        [{"role": "system", "content": _SYSTEM}, {"role": "user", "content": user}],
        # 每行约 20 token，留足余量
        max_tokens=min(4000, 120 + len(cleaned) * 40),
        temperature=0.6,
    )
    items = _parse_json_array(raw)
    if items is None:
        # 退路：按行拆（模型有时会输出「1. xxx」这种编号列表）
        items = _parse_numbered(raw)
    if not items:
        raise LLMError("LLM 返回内容无法解析成指令数组，换一个模型试试", "LLM_BAD_RESPONSE")

    out: list[dict] = []
    for i, line in enumerate(cleaned):
        inst = _clean(items[i]) if i < len(items) else ""
        out.append({"text": line, "instruct": inst[:120]})
    if not any(x["instruct"] for x in out):
        raise LLMError("LLM 没有返回有效指令", "LLM_EMPTY")
    return {"items": out, "raw": raw[:600]}


def _parse_json_array(raw: str) -> list[str] | None:
    """从模型输出里抠出一个 JSON 字符串数组。"""
    s = (raw or "").strip()
    if s.startswith("```"):
        s = s.strip("`")
        if "\n" in s:
            s = s.split("\n", 1)[1]
    start = s.find("[")
    end = s.rfind("]")
    if start == -1 or end == -1 or end <= start:
        return None
    try:
        data = json.loads(s[start: end + 1])
    except json.JSONDecodeError:
        return None
    if not isinstance(data, list):
        return None
    return [str(x) for x in data]


def _parse_numbered(raw: str) -> list[str] | None:
    """退路：解析「1. xxx」/「1、xxx」这种编号列表。"""
    out: list[str] = []
    for line in (raw or "").splitlines():
        s = line.strip()
        if not s:
            continue
        # 去掉 "1." "1、" "1）" "- " 之类前缀
        for sep in (". ", "、", "．", ")", "）", "- "):
            if sep in s[:4]:
                s = s.split(sep, 1)[1].strip()
                break
        else:
            if s[:1].isdigit():
                s = s.lstrip("0123456789").lstrip(".、．)） ").strip()
        if s:
            out.append(s)
    return out or None
