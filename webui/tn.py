"""
离线文本正则化（Text Normalization）。

## 为什么需要自己写

CosyVoice 的 `frontend.text_normalize` 在中文分支里，只有 `text_frontend=='ttsfrd'`
或 `'wetext'` 时才会调用正则化模型，否则数字原样进 tokenizer：

    「今天30度，花了100块」→ 模型看到 "30" / "100"，容易读成「三零」「一零零」

而两条官方路径在这台机器上都走不通：

- `ttsfrd`：官方只提供 `cp310-cp310-linux_x86_64.whl`，Windows 无法安装
- `wetext`：运行时要从 ModelScope 拉 `pengzhendong/wetext` 的 .fst 资源，
  该仓库已私有（匿名访问 403/401），`Normalizer()` 初始化直接抛异常

CosyVoice 的 `frontend.py` 用裸 `except:` 包住了 wetext 初始化，失败后静默降级成
`text_frontend=''`。表面能用，但数字、金额、日期、单位全都不规范化。

## 怎么接进来

`frontend.py` 对 `zh_tn_model` / `en_tn_model` 的唯一要求是有一个 `.normalize()`
方法。所以不需要改 CosyVoice 源码，也不用装 wetext 资源，只要在模型加载后：

    model.frontend.zh_tn_model = ChineseNormalizer()
    model.frontend.en_tn_model = EnglishNormalizer()
    model.frontend.text_frontend = 'wetext'

就会走中文分支的规范化路径，同时保留后续的分句逻辑（这点很重要：如果把
`text_frontend` 参数传 False，分句也会被跳过，长文本会整段塞进去）。

## 覆盖范围

中文：整数/小数/负数、年份、百分比、金额、时间、分数、区间、常见单位
英文：整数/小数/年份、常见单位、符号
"""
from __future__ import annotations

import re

_CN_DIGITS = "零一二三四五六七八九"
_CN_UNITS = ["", "十", "百", "千"]
_CN_BIG = ["", "万", "亿", "万亿"]

# 英文数字词
_EN_ONES = [
    "zero", "one", "two", "three", "four", "five", "six", "seven", "eight", "nine",
    "ten", "eleven", "twelve", "thirteen", "fourteen", "fifteen", "sixteen",
    "seventeen", "eighteen", "nineteen",
]
_EN_TENS = ["", "", "twenty", "thirty", "forty", "fifty", "sixty", "seventy", "eighty", "ninety"]


# ---------------------------------------------------------------- 中文数字

def _four_digits(chunk: str) -> str:
    """把 1~4 位数字转成中文读法（千、百、十、个）。"""
    out = ""
    pending_zero = False
    length = len(chunk)
    for i, ch in enumerate(chunk):
        digit = int(ch)
        pos = length - i - 1  # 3=千 2=百 1=十 0=个
        if digit == 0:
            pending_zero = True
            continue
        if pending_zero and out:
            out += "零"
        pending_zero = False
        out += _CN_DIGITS[digit] + _CN_UNITS[pos]
    return out


def int_to_chinese(number: int) -> str:
    """整数转中文读法。1234 → 一千二百三十四；100001 → 十万零一"""
    if number == 0:
        return "零"
    if number < 0:
        return "负" + int_to_chinese(-number)
    # _CN_BIG 只到「万亿」（10^12 组），更大的数（订单号/天文数字）逐位读，
    # 否则下面 _CN_BIG[idx] 会 IndexError 直接把合成请求打成 500
    if number >= 10 ** (4 * len(_CN_BIG)):
        return digits_to_chinese(str(number))

    digits = str(number)
    # 从右往左每 4 位一组
    groups: list[str] = []
    while digits:
        groups.append(digits[-4:])
        digits = digits[:-4]

    parts: list[str] = []
    for idx in range(len(groups) - 1, -1, -1):
        chunk = groups[idx]
        value = int(chunk)
        if value == 0:
            # 整组为零：只在后面还有非零组时补一个零
            if parts and not parts[-1].endswith("零"):
                parts.append("零")
            continue
        text = _four_digits(chunk)
        # 组内不足 4 位（高位组）且前面已有内容时，若该组首位为 0 要补零
        if parts and len(chunk) < 4 and chunk[0] == "0":
            text = "零" + text
        elif parts and value < 1000 and len(groups) > 1 and idx < len(groups) - 1:
            text = "零" + text
        parts.append(text + _CN_BIG[idx])

    result = "".join(parts).rstrip("零")
    # 中文习惯：10~19 读「十X」而不是「一十X」
    if result.startswith("一十"):
        result = result[1:]
    return result or "零"


def digits_to_chinese(digits: str) -> str:
    """逐位读，用于年份、电话号码。2026 → 二零二六"""
    return "".join(_CN_DIGITS[int(ch)] for ch in digits if ch.isdigit())


# ---------------------------------------------------------------- 英文数字

def _en_below_thousand(n: int) -> str:
    words: list[str] = []
    if n >= 100:
        words.append(_EN_ONES[n // 100] + " hundred")
        n %= 100
        if n:
            words.append("and")
    if n >= 20:
        words.append(_EN_TENS[n // 10] + (("-" + _EN_ONES[n % 10]) if n % 10 else ""))
    elif n > 0:
        words.append(_EN_ONES[n])
    return " ".join(words)


def int_to_english(number: int) -> str:
    if number == 0:
        return "zero"
    if number < 0:
        return "minus " + int_to_english(-number)
    scales = [(10**9, "billion"), (10**6, "million"), (1000, "thousand")]
    words: list[str] = []
    remaining = number
    for scale, name in scales:
        if remaining >= scale:
            words.append(_en_below_thousand(remaining // scale) + " " + name)
            remaining %= scale
    if remaining:
        words.append(_en_below_thousand(remaining))
    return " ".join(w for w in words if w)


# ---------------------------------------------------------------- 中文正则化

# 单位与符号映射（使用时按长度倒序匹配，长单位优先）
_CN_SYMBOLS = [
    ("km/h", "公里每小时"), ("KM/H", "公里每小时"), ("m/s", "米每秒"),
    ("km²", "平方千米"), ("km2", "平方千米"), ("m²", "平方米"), ("m2", "平方米"),
    ("cm²", "平方厘米"), ("mm²", "平方毫米"),
    ("km³", "立方千米"), ("m³", "立方米"), ("m3", "立方米"), ("cm³", "立方厘米"),
    ("kg", "千克"), ("KG", "千克"), ("mg", "毫克"), ("ml", "毫升"), ("mL", "毫升"),
    ("km", "千米"), ("cm", "厘米"), ("mm", "毫米"), ("nm", "纳米"),
    ("kB", "KB"), ("MB", "兆字节"), ("GB", "吉字节"), ("TB", "太字节"),
    ("℃", "摄氏度"), ("°C", "摄氏度"), ("℉", "华氏度"), ("°F", "华氏度"),
    ("Ω", "欧姆"), ("μm", "微米"), ("µm", "微米"),
]


class ChineseNormalizer:
    """接口与 wetext.Normalizer 对齐：只需要一个 normalize(text) 方法。"""

    def __init__(self, remove_erhua: bool = False, enable_0_to_9: bool = False):
        # 这两个参数是 wetext 的接口，保留签名以便无缝替换，当前实现未使用
        self.remove_erhua = remove_erhua
        self.enable_0_to_9 = enable_0_to_9

    def normalize(self, text: str) -> str:
        if not text:
            return text
        t = text

        # 1. 千分位先去掉，避免 "1,000" 被当成区间
        #    注意不能用 \b 断言：Python 的 \w 默认匹配中文，数字后跟「个」时
        #    \b 不成立，1,000个 就删不掉逗号（踩过）
        t = re.sub(r"(?<=\d),(?=\d{3}(?!\d))", "", t)

        # 2. 时间 12:30 / 8:05 —— 必须在区间和比例之前处理
        t = re.sub(r"(?<!\d)(\d{1,2}):(\d{2})(?!\d)", self._time, t)

        # 3. 年份 2026年（逐位读）
        t = re.sub(r"(?<!\d)(\d{4})年", lambda m: digits_to_chinese(m.group(1)) + "年", t)
        t = re.sub(r"(?<!\d)(\d{4})月", lambda m: digits_to_chinese(m.group(1)) + "月", t)

        # 4. 日期 2026-12-05 / 2026/12/05 → 2026年12月5日
        t = re.sub(r"(?<!\d)(\d{4})[-/](\d{1,2})[-/](\d{1,2})(?!\d)",
                   lambda m: f"{digits_to_chinese(m.group(1))}年{int_to_chinese(int(m.group(2)))}月"
                             f"{int_to_chinese(int(m.group(3)))}日", t)

        # 5. 百分比 30% → 百分之三十
        t = re.sub(r"(\d+(?:\.\d+)?)%", lambda m: "百分之" + self._number_cn(m.group(1)), t)

        # 6. 温度 -5℃ 会在单位替换前先处理符号。
        #    前置断言排除「数字或连字符」：区间写法「10-20℃」不能被读成「十负二十」，
        #    它交给第 9 步的区间规则 →「十到二十摄氏度」。
        t = re.sub(r"(?<![\d.-])(-?\d+(?:\.\d+)?)\s*(?:℃|°C)",
                   lambda m: _cn_sign(m.group(1)) + "摄氏度", t)
        t = re.sub(r"(?<![\d.-])(-?\d+(?:\.\d+)?)\s*(?:℉|°F)",
                   lambda m: _cn_sign(m.group(1)) + "华氏度", t)

        # 7. 金额 ¥100 / ￥99.5 / 100元
        t = re.sub(r"[¥￥]\s*(\d+(?:\.\d+)?)", lambda m: self._number_cn(m.group(1)) + "元", t)
        t = re.sub(r"\$\s*(\d+(?:\.\d+)?)", lambda m: self._number_cn(m.group(1)) + "美元", t)

        # 8. 分数 1/2 → 二分之一（分母先读）
        t = re.sub(r"(?<!\d)(\d+)\s*/\s*(\d+)(?!\d)",
                   lambda m: self._number_cn(m.group(2)) + "分之" + self._number_cn(m.group(1)), t)

        # 9. 区间 3-5 / 3~5 / 3—5
        t = re.sub(r"(?<=\d)\s*[-~～—–]\s*(?=\d)", "到", t)

        # 10. 单位替换（此时数字还没转中文，单位先换掉）。
        #     必须按长度倒序：'cm²' 要排在 'm²' 之前，否则「5cm²」会先命中 'm²'
        #     变成「五c平方米」（原表里长单位反而写在短的后面）。
        for src, dst in sorted(_CN_SYMBOLS, key=lambda pair: -len(pair[0])):
            t = t.replace(src, dst)

        # 11. 长数字串（手机号、身份证、订单号）逐位读，不要当数值念
        t = re.sub(r"(?<!\d)\d{10,}(?!\d)", lambda m: digits_to_chinese(m.group(0)), t)

        # 12. 剩余普通过数字
        t = re.sub(r"-?\d+(?:\.\d+)?", lambda m: _cn_sign(m.group(0)) if m.group(0).startswith("-")
                   else self._number_cn(m.group(0)), t)
        return t

    @staticmethod
    def _time(match: re.Match) -> str:
        hour, minute = int(match.group(1)), int(match.group(2))
        if minute == 0:
            return f"{int_to_chinese(hour)}点"
        if minute == 30:
            return f"{int_to_chinese(hour)}点半"
        if minute < 10:
            # 中文习惯：8:05 读「八点零五分」，不是「八点五分」
            return f"{int_to_chinese(hour)}点零{int_to_chinese(minute)}分"
        return f"{int_to_chinese(hour)}点{int_to_chinese(minute)}分"

    @staticmethod
    def _number_cn(raw: str) -> str:
        """把「整数」或「带小数的数」转成中文读法。"""
        if not raw:
            return raw
        negative = raw.startswith("-")
        body = raw.lstrip("-")
        if "." in body:
            whole, frac = body.split(".", 1)
            text = int_to_chinese(int(whole)) + "点" + digits_to_chinese(frac)
        else:
            text = int_to_chinese(int(body))
        return ("负" + text) if negative else text

    def contains_chinese(self, string: str) -> bool:
        return any("\u4e00" <= ch <= "\u9fff" for ch in string)


def _cn_sign(raw: str) -> str:
    return ChineseNormalizer._number_cn(raw)


# ---------------------------------------------------------------- 英文正则化

_EN_UNITS = [
    ("km/h", "kilometers per hour"), ("m/s", "meters per second"),
    ("km", "kilometers"), ("cm", "centimeters"), ("mm", "millimeters"),
    ("kg", "kilograms"), ("mg", "milligrams"), ("ml", "milliliters"),
    ("MHz", "megahertz"), ("GHz", "gigahertz"), ("kHz", "kilohertz"),
    ("GB", "gigabytes"), ("MB", "megabytes"), ("TB", "terabytes"),
    ("℃", "degrees Celsius"), ("°C", "degrees Celsius"),
    ("℉", "degrees Fahrenheit"), ("°F", "degrees Fahrenheit"),
]


class EnglishNormalizer:
    def normalize(self, text: str) -> str:
        if not text:
            return text
        t = text
        t = re.sub(r"(?<=\d),(?=\d{3}(?!\d))", "", t)
        t = re.sub(r"(?<!\d)(\d{1,2}):(\d{2})(?!\d)", self._time, t)
        # 单位替换要在「4 位数字」规则之前：那条规则会把 2000 变成 "two thousand"，
        # 之后就再也匹配不到紧跟在数字后的单位（2000kg 会读成 two thousandkg）。
        # 也只替换紧跟数字的单位，避免误伤普通单词。
        for src, dst in sorted(_EN_UNITS, key=lambda pair: -len(pair[0])):
            t = re.sub(r"(?<=\d)\s*" + re.escape(src), " " + dst, t)
        # 金额/百分比/分数要在「4 位数字当成年份」之前：否则 $2000 会先命中
        # 年份规则变成「$two thousand」，$ 原样留下、dollars 也丢了。
        t = re.sub(r"(\d+(?:\.\d+)?)%", lambda m: self._num(m.group(1)) + " percent", t)
        t = re.sub(r"[¥￥]\s*(\d+(?:\.\d+)?)", lambda m: self._num(m.group(1)) + " yuan", t)
        t = re.sub(r"\$\s*(\d+(?:\.\d+)?)", lambda m: self._num(m.group(1)) + " dollars", t)
        t = re.sub(r"(?<!\d)(\d+)\s*/\s*(\d+)(?!\d)",
                   lambda m: self._num(m.group(1)) + " over " + self._num(m.group(2)), t)
        # 只把 1900–2099 的「整数」当成年份。否则 1234 这种普通数字会被读成
        # "twelve oh four"（踩过）；2000.5 这类小数要留给最后的数字规则，
        # 不然小数点会被切开变成 "two thousand.five"。
        t = re.sub(r"(?<![\d.])(\d{4})(?![\d.])",
                   lambda m: self._year(m.group(1)) if 1900 <= int(m.group(1)) <= 2099
                   else int_to_english(int(m.group(1))), t)
        t = re.sub(r"(?<=\d)\s*[-~～—–]\s*(?=\d)", " to ", t)
        t = re.sub(r"-?\d+(?:\.\d+)?",
                   lambda m: ("minus " + self._num(m.group(0)[1:])) if m.group(0).startswith("-")
                   else self._num(m.group(0)), t)
        return t

    @staticmethod
    def _num(raw: str) -> str:
        negative = raw.startswith("-")
        body = raw.lstrip("-")
        if "." in body:
            whole, frac = body.split(".", 1)
            text = int_to_english(int(whole)) + " point " + " ".join(_EN_ONES[int(d)] for d in frac)
        else:
            text = int_to_english(int(body))
        return ("minus " + text) if negative else text

    @staticmethod
    def _year(raw: str) -> str:
        """英文年份读法：2026 → twenty twenty-six；1984 → nineteen eighty-four

        1904 这种个位年份读「nineteen oh four」；2000 特判为 two thousand。
        """
        n = int(raw)
        if n == 2000:
            # 特殊：1900 读 nineteen hundred 没问题，但 2000 要读 two thousand
            return "two thousand"
        if raw[2:] == "00":
            return int_to_english(n // 100) + " hundred"
        if raw[1:] == "000":
            return int_to_english(n // 1000) + " thousand"
        if n < 2000:
            low = n % 100
            if low < 10:
                return int_to_english(n // 100) + " oh " + _EN_ONES[low]
            return int_to_english(n // 100) + " " + int_to_english(low)
        high, low = int(raw[:2]), int(raw[2:])
        if low == 0:
            return int_to_english(high) + " hundred"
        if low < 10:
            return int_to_english(high) + " oh " + _EN_ONES[low]
        return int_to_english(high) + " " + int_to_english(low)

    @staticmethod
    def _time(match: re.Match) -> str:
        hour, minute = int(match.group(1)), int(match.group(2))
        if minute == 0:
            return f"{int_to_english(hour)} o'clock"
        if minute < 10:
            return f"{int_to_english(hour)} oh {_EN_ONES[minute]}"
        return f"{int_to_english(hour)} {int_to_english(minute)}"


def install(model) -> str:
    """给已加载的 CosyVoice 模型装上本模块的 normalizer。

    返回实际生效的实现名，便于 /health 与日志里核对。
    """
    frontend = getattr(model, "frontend", None)
    if frontend is None:
        return "none"
    # ttsfrd 是官方首选（有的话），不覆盖
    if getattr(frontend, "text_frontend", "") == "ttsfrd":
        return "ttsfrd"
    # wetext 资源可用时也不用我们的（质量更高），但本机拉不到资源
    if getattr(frontend, "text_frontend", "") == "wetext":
        return "wetext"
    frontend.zh_tn_model = ChineseNormalizer()
    frontend.en_tn_model = EnglishNormalizer()
    frontend.text_frontend = "wetext"  # 借用这个分支标记，走规范化 + 分句
    return "builtin"
