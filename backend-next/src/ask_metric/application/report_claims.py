"""正文中有明确边界的量值与坐标。未签发的数字不从其他段落借证。"""

import re
from collections.abc import Callable
from datetime import date
from decimal import Decimal

from ask_metric.application.report_quantities import (
    QUANTITY_PATTERN,
    RANK_AMOUNT_FIELDS,
    parse_quantity,
)
from ask_metric.application.verified_findings import PERIODS, analysis_comparison
from ask_metric.core.errors import ApplicationError

RANK_COUNT_FIELDS = ("higher_count", "lower_count", "equal_count")
REFERENCE_MODES = "|".join(
    (
        "cite",
        "signed",
        "change",
        "direction",
        *RANK_COUNT_FIELDS,
        *RANK_AMOUNT_FIELDS,
    )
)
REFERENCE_TOKEN = re.compile(r"\{\{([^{}|]+)(?:\|(" + REFERENCE_MODES + r"))?\}\}")
_QUANTITY = re.compile(QUANTITY_PATTERN)

# 校验和展示共用同一套数量括注语法，避免把未经过展示校验的手写值误当成已绑定。
_MARKUP = r"(?:\*\*|__|\*|_)?"
_MODES = "|".join(("signed", "change", *RANK_AMOUNT_FIELDS))
_REFERENCE = rf"{_MARKUP}\{{\{{(?P<ref>[^{{}}|]+)(?:\|(?P<mode>{_MODES}))?\}}\}}{_MARKUP}"
_LITERAL = rf"{_MARKUP}(?P<literal>{QUANTITY_PATTERN}){_MARKUP}"
_PLAIN = rf"{_MARKUP}{QUANTITY_PATTERN}{_MARKUP}"
_EQUIVALENT = r"[ \t]*[，,]?[ \t]*(?:即|折合|=|＝)[ \t]*"


def _bracket(inner: str) -> str:
    return rf"[ \t]*[（(][ \t]*(?:即[ \t]*)?(?:[约≈][ \t]*)?{inner}[ \t]*[）)]"


_NOTES = _bracket(rf"{_PLAIN}(?:{_EQUIVALENT}{_PLAIN})?")
RANK_NOTE = re.compile(_REFERENCE + _bracket(rf"{_MARKUP}\{{\{{(?P<rank>[^{{}}|]+)\}}\}}{_MARKUP}"))
AMOUNT_NOTE = re.compile(
    _bracket(_LITERAL + rf"(?:{_EQUIVALENT}{_MARKUP}(?P<other>{QUANTITY_PATTERN}){_MARKUP})?")
)
REFERENCE_FIRST = re.compile(rf"(?P<reference>{_REFERENCE})(?P<notes>(?:{_NOTES})+)")
LITERAL_FIRST = re.compile(
    rf"(?P<first>{_LITERAL})"
    + _bracket(rf"(?P<reference>{_REFERENCE})")
    + rf"(?P<notes>(?:{_NOTES})*)"
)
_PERIODS = {**{value: key for key, value in PERIODS.items()}, "同比": "yoy", "环比": "mom"}
_POINT = re.compile(r"(?:^|[，,：:])\s*(?:截至|在)?(\d{4})[-年](\d{1,2})[-月](\d{1,2})日?\s*[，,]?")
_SIGN = re.compile(r"(?:增加|减少|上升|下降|回落|降低|持平)(?:了)?$")
# 记录的片段只复用固定业务词汇和占位符，任何自由文本、主体、编号和数值均不进入日志。
_PUBLIC_PART = re.compile(
    r"\{\{[^{}]+\}\}|"
    + QUANTITY_PATTERN
    + r"|较同期|较上月|较年初|同比|环比|增加|减少|下降|上升|持平|下滑|增幅|降幅|"
    r"统计日|当期值|基期|约为|差额|分项|同期|上月|原因|贡献|核实|比较|原值|对账|[，。；]"
)


def revision(notes: list[dict[str, str]], before: str, after: str, reason: str) -> None:
    if len(notes) >= 8 or before == after:
        return

    def excerpt(text: str) -> str:
        parts = []
        cursor = 0
        for match in _PUBLIC_PART.finditer(text[:800]):
            if match.start() > cursor:
                parts.append("…")
            part = match[0]
            if part.startswith("{{"):
                part = "〔引用〕"
            elif _QUANTITY.fullmatch(part):
                part = re.sub(r"^[+\d.,，eE/ \t-]+", "〔数值〕", part)
            parts.append(part)
            cursor = match.end()
        if cursor < len(text):
            parts.append("…")
        return "".join(parts)[:120]

    item = {
        "before": excerpt(before) or "未提供片段",
        "after": excerpt(after) or "已省略",
        "reason": reason,
    }
    if item not in notes:
        notes.append(item)


def unbound_quantity(text: str, cited: Callable[[str, re.Match[str]], bool]) -> bool:
    """括号内外的重复展示由渲染器核对；其余量值必须紧邻已签发的相同取值。"""
    text = LITERAL_FIRST.sub(" ", REFERENCE_FIRST.sub(" ", text))
    for quantity in _QUANTITY.finditer(text):
        literal = quantity[0]
        if not literal.endswith(("元", "亿", "倍", "个百分点", "%", "％", "户", "笔", "张")):
            continue
        left = text[: quantity.start()].rstrip("*_ \t")
        right = text[quantity.end() :].lstrip("*_ \t")
        # 只有明确独立标注的单位基数属于格式说明，不作为业务量值。
        if re.search(r"(?:^|[，。；])\s*单位换算(?:示例)?[：:为]\s*$", left):
            scale = parse_quantity(literal)
            if scale and scale.value == 1 and scale.unit.endswith("元"):
                continue
        match = REFERENCE_TOKEN.match(text, len(text) - len(right))
        if not match or match[2] != "cite" or not cited(text, match):
            return True
    return False


# 只识别口径标签，不从句首措辞推断它是否属于正式指标。引用的期间由目录结构决定。
_CUMULATIVE_BASIS = re.compile(r"(?:本年|本季|本月|年度|季度|月度|报表日)累计(?:口径|值|数|金额)")


def unverified_measurement_period(metrics: dict) -> bool:
    """目录介绍是说明文字，不能把其中一个词当作已核定的累计起点。"""
    if len(metrics) != 1:
        return False
    metric = next(iter(metrics.values()))
    return (
        metric.get("semantic_status") == "catalog_only"
        and metric.get("value_basis") == "当日数"
        and not metric.get("quantity_kind")
        and not metric.get("frequency")
    )


def declares_accumulation(text: str) -> bool:
    clean = re.sub(r"[ *_\t]", "", text)
    # 口径标签本身是定义；普通量名只核对与实际值绑定或作为括注释义的部分。
    for basis in _CUMULATIVE_BASIS.finditer(clean):
        if basis[0].endswith("口径") or REFERENCE_TOKEN.search(text):
            return True
        if clean[basis.end() :].startswith(("）", ")")):
            return True
    return False


def check_coordinates(
    text: str,
    atoms: dict,
    metrics: dict,
    organizations: set[str],
    names: set[str],
) -> None:
    """只解析紧邻直接引用的唯一正式标签与明确统计日。对照、计算和不确定别名不猜归属。"""

    def reject() -> None:
        raise ApplicationError(
            "ANALYSIS_REPORT_REFERENCE",
            "机构和指标标签、统计日或比较期间与取值引用不一致。请核对本句的正式取值来源。",
            status_code=422,
        )

    start = 0
    for token in REFERENCE_TOKEN.finditer(text):
        atom = atoms[token[1]]
        prefix = text[start : token.start()].replace("*", "").replace("__", "").strip()
        start = token.end()
        if atom["type"] != "fact" or atom.get("value") is None:
            continue
        if token[2] == "cite":
            quantity = re.search(r"(?:" + QUANTITY_PATTERN + r")$", prefix)
            if not quantity:
                continue
            prefix = prefix[: quantity.start()].rstrip()
        points = {tuple(map(int, point.groups())) for point in _POINT.finditer(prefix)}
        if len(points) == 1:
            actual = date.fromisoformat(atom["date"])
            if (actual.year, actual.month, actual.day) not in points:
                reject()
        direction = _SIGN.search(prefix)
        label = _SIGN.sub("", prefix).rstrip("为是：:= ").lstrip("，、；, ")
        comparison = analysis_comparison(atom, metrics[atom["metric_code"]])
        if direction and token[2] == "signed" and comparison:
            value = Decimal(str(atom["value"]))
            if not same_direction(direction[0], value):
                raise ApplicationError(
                    "ANALYSIS_REPORT_NUMBER",
                    "方向与差额冲突，请用{{ref|change}}生成方向和幅度。",
                    status_code=422,
                )
        period = next((p for p in _PERIODS if label.endswith(p)), None)
        if period:
            label = label[: -len(period)]
        # 先取引用前最长的正式指标标签，再核对相邻机构或本句唯一的机构。
        # 名称可能相互包含；有多个并列主体且未明确归属的，不凭出现顺序选择。
        metric = max((name for name in names if label.endswith(name)), key=len, default="")
        subject = label.removesuffix(metric).removesuffix("的").rstrip()
        org = max((name for name in organizations if subject.endswith(name)), key=len, default="")
        if metric and not org:
            mentioned = {name for name in organizations if name in subject}
            if len(mentioned) == 1:
                org = mentioned.pop()
        if metric and metric not in (
            atom["metric_name"],
            metrics[atom["metric_code"]].get("base_name"),
        ):
            reject()
        if org and org != atom["org_name"]:
            # 比较中前一引用可以是参照值，但须有同日同指标的本机构事实，不能只靠后缀豁免。
            other = next(REFERENCE_TOKEN.finditer(text, start), None)
            peer = atoms[other[1]] if other and other[2] != "cite" else {}
            if not (
                text[start:].startswith("的")
                and peer.get("type") == "fact"
                and peer.get("org_name") == org
                and peer.get("date") == atom["date"]
                and peer.get("metric_code") == atom["metric_code"]
                and peer.get("value") is not None
            ):
                reject()
        if period and (not comparison or _PERIODS[period] != comparison[0]):
            # 普通差额引用仍可由正式比较口径纠正；不可将当期数冒充变动。
            if token[2] == "direction" and not comparison:
                continue  # 已有方向校验针对未知比例口径给出具体修正方式。
            if not comparison and (metric or org or not label) or comparison and token[2]:
                reject()


def bind_comparison_values(text: str, displays: dict, atoms: dict, metrics: dict) -> str | None:
    """只替换直接修饰幅度的引用；并列的两项须是同日、同指标的两个机构。"""
    pairs: dict[tuple, set[str]] = {}
    for ref in displays:
        item = atoms[ref]
        if item["type"] != "fact":
            return None
        pairs.setdefault((item["metric_code"], item["date"]), set()).add(item["org_code"])
    if not all(len(group) > 1 for group in pairs.values()):
        return None
    last = None
    pieces = []
    start = 0
    for token in REFERENCE_TOKEN.finditer(text):
        prefix = text[start : token.start()]
        start = token.end()
        ref = token[1]
        if displays[ref] != "change" or token[2] == "change":
            pieces.append(prefix + token[0])
            last = None
            continue
        atom = atoms[ref]
        before = prefix.rstrip(" *_")
        comparison = analysis_comparison(atom, metrics[atom["metric_code"]])
        if not comparison or any(
            key in before and value != comparison[0] for key, value in _PERIODS.items()
        ):
            return None
        if _SIGN.search(before):
            last = atom if "分别" in before else None
        elif (
            last
            and before in {"、", "和", "及", "与"}
            and last["date"] == atom["date"]
            and last["org_code"] != atom["org_code"]
            and last["metric_code"] == atom["metric_code"]
        ):
            last = None
        elif before.endswith(("（", "(")) and text[start:].startswith(("）", ")")):
            # 括号中的变动幅度必须和紧邻的方向一致，不能留下与数值矛盾的原判断。
            direction = _SIGN.search(before[:-1].removesuffix("幅度"))
            if not direction or not same_direction(direction[0], Decimal(str(atom["value"]))):
                return None
            last = None
        else:
            return None
        pieces.append(prefix + "{{" + ref + "|change}}")
    return "".join([*pieces, text[start:]])


def same_direction(label: str, value: Decimal) -> bool:
    sign = label.removesuffix("了")
    return (sign == "持平") == value.is_zero() and (sign in {"增加", "上升"}) == (value > 0)
