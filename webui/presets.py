"""
预置 instruct 指令清单。

为什么不用直接 import cosyvoice.utils.common.instruct_list：
1. 那个列表只有 CV3 的措辞（"You are a helpful assistant. 请用广东话表达。<|endofprompt|>"）
2. CV2 的官方示例措辞完全不同（"用四川话说这句话<|endofprompt|>"）
3. 前端在模型还没加载时就要能拿到清单

CV2 与 CV3 的 instruct 语义不同，混用会得到跑偏的语气，所以两套分开维护。
"""

# (id, 中文标签, 类别)
_DIALECTS = [
    ("yue", "广东话"),
    ("dongbei", "东北话"),
    ("gansu", "甘肃话"),
    ("guizhou", "贵州话"),
    ("henan", "河南话"),
    ("hubei", "湖北话"),
    ("hunan", "湖南话"),
    ("jiangxi", "江西话"),
    ("minnan", "闽南话"),
    ("ningxia", "宁夏话"),
    ("shanxi", "山西话"),
    ("shaanxi", "陕西话"),
    ("shandong", "山东话"),
    ("shanghai", "上海话"),
    ("sichuan", "四川话"),
    ("tianjin", "天津话"),
    ("yunnan", "云南话"),
]

_OTHERS = [
    ("loud", "大声", "音量"),
    ("soft", "轻声", "音量"),
    ("slow", "放慢语速", "语速"),
    ("fast", "加快语速", "语速"),
    ("happy", "开心", "情感"),
    ("sad", "伤心", "情感"),
    ("angry", "生气", "情感"),
    ("peppa", "小猪佩奇风格", "风格"),
    ("robot", "机器人", "风格"),
]

_CV3_TEMPLATES = {
    "dialect": "You are a helpful assistant. 请用{label}表达。<|endofprompt|>",
    "loud": "You are a helpful assistant. Please say a sentence as loudly as possible.<|endofprompt|>",
    "soft": "You are a helpful assistant. Please say a sentence in a very soft voice.<|endofprompt|>",
    "slow": "You are a helpful assistant. 请用尽可能慢地语速说一句话。<|endofprompt|>",
    "fast": "You are a helpful assistant. 请用尽可能快地语速说一句话。<|endofprompt|>",
    "happy": "You are a helpful assistant. 请非常开心地说一句话。<|endofprompt|>",
    "sad": "You are a helpful assistant. 请非常伤心地说一句话。<|endofprompt|>",
    "angry": "You are a helpful assistant. 请非常生气地说一句话。<|endofprompt|>",
    "peppa": "You are a helpful assistant. 我想体验一下小猪佩奇风格，可以吗？<|endofprompt|>",
    "robot": "You are a helpful assistant. 你可以尝试用机器人的方式解答吗？<|endofprompt|>",
}


def _build(family: str) -> list[dict]:
    items: list[dict] = []
    cv3 = family != "cosyvoice2"

    for key, label in _DIALECTS:
        text = _CV3_TEMPLATES["dialect"].format(label=label) if cv3 else f"用{label}说这句话<|endofprompt|>"
        items.append({"id": f"dialect_{key}", "label": label, "category": "方言", "text": text})

    for key, label, category in _OTHERS:
        if cv3:
            text = _CV3_TEMPLATES[key]
        elif category == "语速":
            text = f"用{'很慢' if key == 'slow' else '很快'}的语速说这句话<|endofprompt|>"
        elif category == "音量":
            text = f"用{'很大' if key == 'loud' else '很小'}的音量说这句话<|endofprompt|>"
        else:
            text = f"用{label}的语气说这句话<|endofprompt|>"
        items.append({"id": key, "label": label, "category": category, "text": text})
    return items


_CACHE: dict[str, list[dict]] = {}


def presets(family: str = "cosyvoice3") -> list[dict]:
    family = family if family in {"cosyvoice", "cosyvoice2", "cosyvoice3"} else "cosyvoice3"
    if family not in _CACHE:
        _CACHE[family] = _build(family)
    return _CACHE[family]
