"""
预置 instruct 指令清单。

为什么不用直接 import cosyvoice.utils.common.instruct_list：
1. 那个列表只有 CV3 的措辞（"You are a helpful assistant. 请用广东话表达。<|endofprompt|>"）
2. CV2 的官方示例措辞完全不同（"用四川话说这句话<|endofprompt|>"）
3. 前端在模型还没加载时就要能拿到清单

CV2 与 CV3 的 instruct 语义不同，混用会得到跑偏的语气，所以两套分开维护。

## official 字段的用途

`official: true` 表示这条指令的措辞**来自 CosyVoice 官方
`cosyvoice/utils/common.py` 的 instruct_list**，是官方验证过有效的。
`official: false` 是我按同样的句式扩展出来的（语气/风格类），
措辞风格一致但**没有官方背书**，效果需要自己试。

前端据此把两者分开展示，避免用户把"我编的指令"当成"官方能力"。
"""

# ---------------------------------------------------------------- 方言（官方 17 种）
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

# ---------------------------------------------------------------- 语言（扩展）
_LANGS = [
    ("en", "英语"),
    ("ja", "日语"),
    ("ko", "韩语"),
]

# ---------------------------------------------------------------- 情感（官方 3 + 扩展 5）
_EMOTIONS = [
    ("happy", "开心", True, "请非常开心地说一句话"),
    ("sad", "伤心", True, "请非常伤心地说一句话"),
    ("angry", "生气", True, "请非常生气地说一句话"),
    ("surprised", "惊讶", False, "请非常惊讶地说一句话"),
    ("fearful", "害怕", False, "请用害怕的语气说一句话"),
    ("calm", "平静", False, "请用平静舒缓的语气说一句话"),
    ("excited", "兴奋", False, "请用非常兴奋的语气说一句话"),
    ("disgusted", "厌恶", False, "请用厌恶的语气说一句话"),
]

# ---------------------------------------------------------------- 语速（官方 2 + 扩展 3）
_SPEEDS = [
    ("slowest", "很慢", True, "请用尽可能慢地语速说一句话"),
    ("slow", "慢", False, "请用比较慢的语速说一句话"),
    ("normal", "正常", False, "请用正常语速说一句话"),
    ("fast", "快", False, "请用比较快的语速说一句话"),
    ("fastest", "很快", True, "请用尽可能快地语速说一句话"),
]

# ---------------------------------------------------------------- 音量（官方 2 + 扩展 3）
_VOLUMES = [
    ("loudest", "很大声", False, "请用尽可能大的音量说一句话"),
    ("loud", "大声", True, "Please say a sentence as loudly as possible"),
    ("normal", "正常", False, "请用正常音量说一句话"),
    ("soft", "轻声", True, "Please say a sentence in a very soft voice"),
    ("whisper", "耳语", False, "请用耳语的音量说一句话"),
]

# ---------------------------------------------------------------- 风格（官方 2 + 扩展 5）
_STYLES = [
    ("peppa", "小猪佩奇", True, "我想体验一下小猪佩奇风格，可以吗？"),
    ("robot", "机器人", True, "你可以尝试用机器人的方式解答吗？"),
    ("news", "新闻播音", False, "请用新闻联播播音员的语气说一句话"),
    ("poetry", "诗歌朗诵", False, "请用诗歌朗诵的语气说一句话"),
    ("coquettish", "撒娇", False, "请用撒娇的语气说一句话"),
    ("serious", "严肃", False, "请用非常严肃的语气说一句话"),
    ("narration", "旁白", False, "请用纪录片旁白的语气说一句话"),
]

# 英文原句的官方条目，CV3 也必须用英文原文（官方 instruct_list 里就是这么写的）
_CV3_RAW = {
    "loud": "Please say a sentence as loudly as possible",
    "soft": "Please say a sentence in a very soft voice",
}

_CV3_PREFIX = "You are a helpful assistant. "
_EOP = "<|endofprompt|>"


def _cv3(sentence: str) -> str:
    return f"{_CV3_PREFIX}{sentence}。{_EOP}" if not sentence.endswith(("。", ".", "？", "！")) else f"{_CV3_PREFIX}{sentence}{_EOP}"


def _cv3_raw(sentence: str) -> str:
    return f"{_CV3_PREFIX}{sentence}.{_EOP}"


def _cv2(sentence_zh: str) -> str:
    """CV2 的官方措辞更口语：「用四川话说这句话<|endofprompt|>」。"""
    return f"{sentence_zh}{_EOP}"


def _build(family: str) -> list[dict]:
    """每条预设同时给出两种形态：

    - `text`     ：单独使用时的完整指令（保留官方原始措辞）
    - `fragment` ：只保留"要求"那一句，用于**跨类别组合**时拼接
                   （「四川话 + 开心 + 很快」→ 一个 instruct 里拼三句）

    只选一条时用 `text`，保证与官方措辞完全一致；选多条时才用 `fragment` 拼。
    """
    items: list[dict] = []
    is_cv3 = family == "cosyvoice3"

    # ---- 方言
    for key, label in _DIALECTS:
        frag = f"请用{label}表达" if is_cv3 else f"用{label}说这句话"
        text = _cv3(frag) if is_cv3 else _cv2(frag)
        items.append({
            "id": f"dialect_{key}", "label": label, "category": "方言",
            "official": True, "text": text, "fragment": frag,
        })

    # ---- 语言
    for key, label in _LANGS:
        frag = f"请用{label}表达" if is_cv3 else f"用{label}说这句话"
        text = _cv3(frag) if is_cv3 else _cv2(frag)
        items.append({
            "id": f"lang_{key}", "label": label, "category": "语言",
            "official": False, "text": text, "fragment": frag,
        })

    # ---- 情感 / 语速 / 风格：整句本身就是 fragment
    for bucket, prefix, table in (
        ("情感", "emotion", _EMOTIONS),
        ("语速", "speed", _SPEEDS),
        ("风格", "style", _STYLES),
    ):
        for key, label, official, sentence in table:
            text = _cv3(sentence) if is_cv3 else _cv2(sentence)
            items.append({
                "id": f"{prefix}_{key}", "label": label, "category": bucket,
                "official": official, "text": text, "fragment": sentence,
            })

    # ---- 音量：官方两条是英文原句，fragment 保持英文
    for key, label, official, sentence in _VOLUMES:
        frag = _CV3_RAW[key] if (is_cv3 and key in _CV3_RAW) else sentence
        if is_cv3:
            text = _cv3_raw(_CV3_RAW[key]) if key in _CV3_RAW else _cv3(sentence)
        else:
            text = _cv2(sentence)
        items.append({
            "id": f"volume_{key}", "label": label, "category": "音量",
            "official": official, "text": text, "fragment": frag,
        })

    return items


_CACHE: dict[str, list[dict]] = {}

# 前端的展示顺序
CATEGORY_ORDER = ["方言", "语言", "情感", "语速", "音量", "风格"]

# 多类别组合时的拼接规则，随预设一起下发，避免客户端硬编码前缀
_COMPOSE = {
    "cosyvoice3": {"prefix": _CV3_PREFIX, "join": "，", "suffix": "。" + _EOP},
    "cosyvoice2": {"prefix": "", "join": "，", "suffix": _EOP},
}


def compose_rule(family: str) -> dict:
    """跨类别组合多条预设时，用这个规则把 fragment 拼成一个 instruct。

    CV3 必须只出现一次 <|endofprompt|>，所以不能把每条预设的完整 text 直接连起来
    （那样会出现多个 endofprompt，llm.py 的断言虽然过得去，但语义会乱）。
    """
    return dict(_COMPOSE.get(family) or _COMPOSE["cosyvoice3"])


def compose(fragments: list[str], family: str = "cosyvoice3") -> str:
    rule = compose_rule(family)
    body = rule["join"].join(f for f in fragments if f)
    return f"{rule['prefix']}{body}{rule['suffix']}"


def presets(family: str = "cosyvoice3") -> list[dict]:
    family = family if family in {"cosyvoice", "cosyvoice2", "cosyvoice3"} else "cosyvoice3"
    if family not in _CACHE:
        items = _build(family)
        rank = {c: i for i, c in enumerate(CATEGORY_ORDER)}
        # 只按类别排；同一类别内保持 _build 里的书写顺序
        # （语速必须是 很慢→慢→正常→快→很快，按 official 分组会打乱成 很慢→很快→慢）
        # Python 的 sort 是稳定的，所以这个只键排序天然保留定义顺序。
        items.sort(key=lambda x: rank.get(x["category"], 99))
        _CACHE[family] = items
    return _CACHE[family]
