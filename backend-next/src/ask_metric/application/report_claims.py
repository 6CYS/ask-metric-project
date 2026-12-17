"""正文中有明确边界的量值与坐标。未签发的数字不从其他段落借证。"""

import re
import unicodedata
from calendar import monthrange
from collections.abc import Callable, Set
from datetime import date
from decimal import Decimal
from typing import Annotated, Literal, NamedTuple

from pydantic import BaseModel, ConfigDict, Field

from ask_metric.application.analysis_filter import source_threshold
from ask_metric.application.analysis_report_view import expanded_report_refs
from ask_metric.application.report_quantities import (
    MONEY_LITERAL_UNIT,
    QUANTITY_PATTERN,
    QUANTITY_UNIT_PATTERN,
    RANK_AMOUNT_FIELDS,
    RANK_COUNT_FIELDS,
    amount_in_yuan,
    parse_quantity,
)
from ask_metric.application.verified_findings import (
    PERIODS,
    analysis_comparison,
    baseline_refs,
    comparison_relation,
    published_base_code,
)
from ask_metric.core.errors import ApplicationError
from ask_metric.domain.analysis_methods import FilterCriterion
from ask_metric.domain.value_formatting import format_value
from ask_metric.domain.value_presentation import MONEY_UNIT_SCALES

REFERENCE_MODES = "|".join(
    (
        "cite",
        "signed",
        "change",
        "direction",
        "sample_count",
        *RANK_COUNT_FIELDS,
        *RANK_AMOUNT_FIELDS,
    )
)
REFERENCE_TOKEN = re.compile(r"\{\{([^{}|]+)(?:\|(" + REFERENCE_MODES + r"))?\}\}")
_QUANTITY = re.compile(QUANTITY_PATTERN)
# 跨单位、百分数及中文小数都要有来源。万和亿只作数量级，不能把“100万元”截为汉字金额。
_CN_DIGITS = "零〇一二两三四五六七八九十百千壹贰叁肆伍陆柒捌玖拾佰仟"
_CN_NUMBER = rf"[{_CN_DIGITS}半][{_CN_DIGITS}万亿点]*"
# 只有显式名次数量具有可核实的单位。文字序号不提供排名依据。
_RANK_QUANTITY = re.compile(rf"第[ \t*_]*(?:\d+|[{_CN_DIGITS}万亿]+)[ \t*_]*[名位]")
_VALUE_SEPARATORS = "为是：:="
_UNIT_SCALE = re.compile(rf"(?:^|[，。；])\s*单位换算(?:示例)?[{_VALUE_SEPARATORS}]\s*$")
# 成数与后续文字连写时边界不明，不能将普通词中的“一成”直接认作比例。
_CN_QUANTITY = re.compile(
    rf"(?:百分之{_CN_NUMBER}|{_CN_NUMBER}\s*(?:{MONEY_LITERAL_UNIT}|个百分点|倍|成(?:半|[零一二三四五六七八九])?(?:以上|以下|左右)?(?!\w)|[%％])"
    rf"|[{_CN_DIGITS}]+[十百千佰仟拾万亿][{_CN_DIGITS}万亿点]*\s*{QUANTITY_UNIT_PATTERN})"
)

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
_POINT = re.compile(r"(?<!\d)(\d{4})[-年](\d{1,2})(?:[-月](\d{1,2})(?!\d)日?|月末)")
# 仅处理紧贴数值的方向修饰，比较结论由引用对应的原值独立核对。
_SIGNS = {
    "增加": 1,
    "增长": 1,
    "上升": 1,
    "回升": 1,
    "减少": -1,
    "下降": -1,
    "回落": -1,
    "降低": -1,
    "持平": 0,
}
_VERB = "(?:" + "|".join(_SIGNS) + ")"
_SIGN = re.compile(_VERB + r"了?$")
CHANGE_WRAPPER = re.compile(
    rf"(?P<em>\*\*|__)?(?P<verb>{_VERB})(?(em)(?P=em))了?"
    r"(?P<opening>[ \t]*(?:\*\*|__)?[ \t]*)\Z"
)
RATE_WRAPPER = re.compile(
    r"(?P<label>[增降]幅)(?:\*\*|__)?[ \t]*(?:为|约为)?[ \t]*(?:\*\*|__)?[ \t]*\Z"
)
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


def unbound_quantity(text: str, matches: Callable[[str, str], bool]) -> bool:
    """括注的同量纲重复值由渲染器核对，不能用金额括注给另一个数量授信。"""

    def checked_note(note: re.Match[str]) -> str:
        for quantity in _QUANTITY.finditer(note[0]):
            literal = quantity[0]
            if literal.endswith(("户", "家", "人", "笔", "台", "张", "个")) and not matches(
                literal, note["ref"]
            ):
                return literal
        return " "

    text = LITERAL_FIRST.sub(checked_note, REFERENCE_FIRST.sub(checked_note, text))
    if _CN_QUANTITY.search(REFERENCE_TOKEN.sub(" ", text)):
        return True
    for quantity in _QUANTITY.finditer(text):
        literal = quantity[0]
        # 名次另按签发顺序校验；时间长度、次数和枚举不视为业务金额或实体数量。
        if literal.endswith(("名", "位", "天", "次")):
            continue
        left = text[: quantity.start()].rstrip("*_ \t")
        right = text[quantity.end() :].lstrip("*_ \t")
        if literal.endswith("个") and (left.endswith("第") or right.startswith(("月", "季度"))):
            continue
        # 只有明确独立标注的单位基数属于格式说明，不作为业务量值。
        if _UNIT_SCALE.search(left):
            scale = parse_quantity(literal)
            if scale and scale.value == 1 and scale.unit.endswith("元"):
                continue
        match = REFERENCE_TOKEN.match(text, len(text) - len(right))
        if not match or match[2] != "cite" or not matches(text[: match.start()], match[1]):
            return True
    return False


def unverified_measurement_period(metric: dict) -> bool:
    """目录介绍是说明文字，不能把其中一个词当作已核定的累计起点。"""
    return (
        metric.get("semantic_status") == "catalog_only"
        and metric.get("value_basis") == "当日数"
        and not metric.get("quantity_kind")
        and not metric.get("frequency")
    )


# 量名和值之间的分隔格式由坐标检查和展示共用，不能用连接符推断业务结论。
def _value_field(label: str) -> str:
    return label[:-1].rstrip() if label and label[-1] in _VALUE_SEPARATORS else label


def _period_field(label: str) -> tuple[str, str | None]:
    period = next((p for p in _PERIODS if label.endswith(p)), None)
    return (label[:-len(period)], _PERIODS[period]) if period else (label, None)


def check_coordinates(
    text: str,
    atoms: dict,
    metrics: dict,
    organizations: set[str],
    names: set[str],
    catalog_names: set[str],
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
        points = set()
        for point in _POINT.finditer(prefix):
            year, month = int(point[1]), int(point[2])
            if not 1 <= month <= 12:
                reject()
            day = int(point[3]) if point[3] else monthrange(year, month)[1]
            points.add((year, month, day))
        if len(points) == 1:
            actual = date.fromisoformat(atom["date"])
            if (actual.year, actual.month, actual.day) not in points:
                reject()
        direction = _SIGN.search(prefix)
        label = _SIGN.sub("", prefix).rstrip(_VALUE_SEPARATORS + " ").lstrip("，、；, ")
        comparison = analysis_comparison(atom, metrics[atom["metric_code"]])
        if direction and token[2] in {"change", "signed", "direction"} and comparison:
            value = Decimal(str(atom["value"]))
            if not same_direction(direction[0], value):
                raise ApplicationError(
                    "ANALYSIS_REPORT_NUMBER",
                    "方向与差额冲突，请用{{ref|change}}生成方向和幅度。",
                    status_code=422,
                )
        label, period = _period_field(label)
        # 先取引用前最长的正式指标标签，再核对相邻机构或本句唯一的机构。
        # 名称可能相互包含；有多个并列主体且未明确归属的，不凭出现顺序选择。
        # 完整字段已是另一正式指标时，不能将其当作当前指标的简称。
        full_label = label
        if atom.get("org_name") and label.startswith(atom["org_name"]):
            full_label = label[len(atom["org_name"]):].removeprefix("的").strip()
        metric = full_label if full_label in catalog_names else max(
            (name for name in names if label.endswith(name)), key=len, default=""
        )
        if not metric:
            # 量值近似符等不会改变所指指标。只在紧邻分句内绑定唯一的正式名称。
            field = label.rsplit("，", 1)[-1].rsplit(",", 1)[-1]
            candidates = {name for name in names if name in field}
            if candidates:
                longest = max(candidates, key=len)
                if all(name in longest for name in candidates):
                    metric = longest
        subject = label.removesuffix(metric).removesuffix("的").rstrip()
        org = max((name for name in organizations if subject.endswith(name)), key=len, default="")
        if not org:
            mentioned = {name for name in organizations if name in subject}
            distinct = {
                name for name in mentioned
                if not any(name != part and name in part for part in mentioned)
            }
            if len(distinct) == 1:
                org = distinct.pop()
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
        if period and (not comparison or period != comparison[0]):
            # 普通差额引用仍可由正式比较口径纠正；不可将当期数冒充变动。
            if token[2] == "direction" and not comparison:
                continue  # 已有方向校验针对未知比例口径给出具体修正方式。
            if not comparison and (metric or org or not label) or comparison and token[2]:
                reject()


def bind_comparison_values(text: str, displays: dict, atoms: dict, metrics: dict) -> str | None:
    """旧格式的变动额逐项绑定原值。不同范围的并列项只接受同日同指标。"""
    if any(mode != "change" or atoms[r]["type"] != "fact" for r, mode in displays.items()):
        return None
    coordinates = {(atoms[r]["org_code"], atoms[r]["date"]) for r in displays}
    peers = len(coordinates) > 1
    if peers and len({(atoms[r]["metric_code"], atoms[r]["date"]) for r in displays}) != 1:
        return None
    result = []
    start = 0
    for token in REFERENCE_TOKEN.finditer(text):
        prefix = text[start:token.start()]
        start = token.end()
        ref, mode = token.groups()
        if mode is not None or displays.get(ref) != "change":
            result.append(prefix + token[0])
            continue
        atom = atoms[ref]
        sign = CHANGE_WRAPPER.search(prefix)
        if sign:
            if not same_direction(sign["verb"], Decimal(str(atom["value"]))):
                return None
        elif not (peers and result):
            return None
        comparison = analysis_comparison(atom, metrics[atom["metric_code"]])
        if not comparison or any(
            label in prefix and comparison[0] != period for label, period in _PERIODS.items()
        ):
            return None
        result.append(prefix + "{{" + ref + "|change}}")
    return "".join([*result, text[start:]])


ORDER_LABELS = {"lt": "低于", "gt": "高于"}


def trailing_point(text: str, ref: str, day: str) -> str:
    """把唯一取值末尾与来源相同的日期归入坐标。附带的文字不提供期间依据。"""
    token = REFERENCE_TOKEN.search(text)
    if (not token or token[1] != ref or token[2] not in {None, "signed"}
            or REFERENCE_TOKEN.search(text, token.end())):
        return text
    suffix = text[token.end():]
    dates = list(_POINT.finditer(suffix))
    if len(dates) != 1 or suffix[dates[0].end():].strip(" \t。；*_)）"):
        return text
    point = dates[0]
    if (not point[3] or day != f"{int(point[1]):04}-{int(point[2]):02}-{int(point[3]):02}"
            or not numeric_text_supported(suffix[:point.start()], set())):
        return text
    closing = suffix[:len(suffix) - len(suffix.lstrip("*_"))]
    return f"截至{day}，" + text[:token.end()] + closing + "。"


def single_value_label(
    text: str, ref: str, atom: dict, metric: dict, organizations: dict[str, str], dates: set[str],
    *, bound_layout: bool,
) -> tuple[str, str] | None:
    """返回待替换的量名范围及其已授权坐标，校验中折叠过的数值部分不能用于展示。"""
    token = REFERENCE_TOKEN.search(text)
    if (not token or token[1] != ref or token[2] not in {None, "signed"}
            or REFERENCE_TOKEN.search(text, token.end())):
        return None
    day = atom["date"]
    org = organizations[atom["org_code"]]
    label = text[:token.start()].rstrip(" \t*_")
    if bound_layout:
        # 已核验的原文保留，只在同一报告有多个候选坐标时补上缺少的范围。
        dated = _POINT.search(label)
        heading = label[:dated.end()] if dated else ""
        rest = label[len(heading):].lstrip(" ，,")
        if len(dates) > 1 and not heading:
            heading = f"截至{day}"
        if len(organizations) > 1 and not rest.lstrip("*_").startswith(org):
            rest = org + "的" + rest
        if not rest or rest == org + "的":
            rest += metric["name"]
        return label, (heading + "，" if heading else "") + rest
    prefix = _value_field(label)
    # 来源只有一项也不能为任意前导语、其他机构或附带的名次授信。
    # 取值身份始终来自本轮签发记录，绝不从不完整量名反推指标。
    name: str = metric["name"]
    base = metric.get("base_name")
    plain = prefix.replace("**", "").replace("__", "")
    if base and plain.endswith(base) and not plain.endswith(name):
        name = base
    if prefix == label and not plain.endswith(name):
        return None
    outer = plain.removesuffix(name)
    if not numeric_text_supported(outer.replace(org, ""), {day}):
        return None
    # 删除不能核实的前导文字时，不能让同批的其他机构、日期共用这个值。
    scope = f"截至{day}，" if len(dates) > 1 or _POINT.search(outer) else ""
    if len(organizations) > 1 or org in outer:
        scope += org + "的"
    # 强调可以只包住量名，也可以连同引用一同闭合。替换量名时保留跨边界的开始标记。
    for mark in ("**", "__"):
        if prefix.count(mark) % 2:
            name = mark + name
        elif prefix.endswith(mark + name + mark):
            name = mark + name + mark
    return prefix, scope + name


def comparison_parts(
    text: str, tokens: list, declared: set[frozenset[str]], organizations: dict,
) -> list[str]:
    """旧稿以成对取值及其独立坐标定位。分隔文字不能用来认领一项关系。"""
    if (len(tokens) < 4 or len(tokens) % 2 or len(declared) < 2
            or len({r for pair in declared for r in pair}) != 2 * len(declared)):
        return [text]
    parts = []
    start = 0
    for last, following in zip(tokens[1:-1:2], tokens[2::2], strict=True):
        # 独立比较需要自己完整的机构或日期。保留前后全部原文，分别核对引用和单位。
        gap = text[last.end():following.start()]
        starts = [gap.index(name) for name in organizations.values() if name and name in gap]
        if point := _POINT.search(gap):
            starts.append(point.start() - (2 if gap[:point.start()].endswith("截至") else 0))
        if not starts:
            return [text]
        head = min(starts)
        head = len(gap[:head].rstrip("*_"))
        boundary = last.end() + head
        parts.append(text[start:boundary])
        start = boundary
    return [*parts, text[start:]]


def value_tail(text: str) -> str:
    return text.strip(" \n\t*_.，,、。；;")


def value_layout(
    text: str, atoms: dict, metrics: dict, organizations: dict, orders: dict[tuple[str, str], str],
    matched: set[tuple[str, str]] | None = None,
    *, presentations: dict | None = None, require_change_name: bool = False,
    missing_scope: set[str] | None = None,
) -> bool:
    """仅识别已绑定坐标的「标签 + 引用」格式。自由分析不在这里判断对错。"""
    offset = 0
    refs = list(REFERENCE_TOKEN.finditer(text))
    subjects = {atoms[token[1]].get("org_code") for token in refs}
    changes = {
        atoms[t[1]].get("metric_code") for t in refs
        if atoms[t[1]]["type"] == "fact"
        and analysis_comparison(atoms[t[1]], metrics[atoms[t[1]]["metric_code"]])
    }
    dated: set[int] = set()
    for index, match in enumerate(refs):
        ref, mode = match.groups()
        atom = atoms[ref]
        prefix = text[offset:match.start()]
        label = prefix.strip(" \t\n，、,*_")
        offset = match.end()
        if atom["type"] == "calculation" and atom.get("name") == "difference":
            if mode in {None, "signed"} and label.removesuffix("为").rstrip("：: ") in {
                "差额",
                "取值差额",
            }:
                continue
            if mode == "change" and label == "较前期" and len(atom.get("input_refs", [])) == 2:
                current, base = (atoms[r] for r in atom["input_refs"])
                if current["org_code"] == base["org_code"] and current["date"] > base["date"]:
                    continue
            return False
        if atom["type"] != "fact" or mode == "cite":
            return False
        metric = metrics[atom["metric_code"]]
        day = atom.get("date")
        organization = organizations.get(atom.get("org_code"))
        # 左右引用的顺序决定可用的连接文字。没有可复核的关系就只接受坐标标签。
        order = orders.get((refs[index - 1][1], ref)) if index else None
        connects = bool(order and label.startswith(order))
        if connects and order:
            # 关系后的强调标记属于右侧标签，不改变机构或原值的身份。
            label = label[len(order):].lstrip(" \t\n*_")
        if day and (point := _POINT.match(label.removeprefix("截至"))):
            actual = date.fromisoformat(day)
            if (int(point[1]), int(point[2]), int(point[3] or 0)) == (
                actual.year, actual.month, actual.day
            ):
                dated.add(index)
                label = label.removeprefix("截至")[point.end():].lstrip(" ，,")
        if connects:
            previous = refs[index - 1]
            if mode not in {None, "signed"} or previous[2] not in {None, "signed"}:
                return False
            if atoms[previous[1]].get("date") != day and not {index - 1, index} <= dated:
                return False
            if matched is not None:
                matched.add((previous[1], ref))
        if len(subjects) > 1 and (not organization or not label.startswith(organization)):
            return False
        if organization and label.startswith(organization):
            label = label[len(organization):].removeprefix("的").strip()
        label = label.replace("**", "").replace("__", "")
        field = _value_field(label)
        names = {metric.get("name"), metric.get("base_name")}
        if presentations and presentations.get(ref, {}).get("kind") == "raw":
            names.add("原值")
        if atom["metric_code"] in changes:
            # 单列变化的坐标需要独立成立。只将已经核对过的量名与期间用于保留原稿。
            if missing_scope is not None and field != metric.get("name"):
                base_name, period = _period_field(field)
                if period and value_tail(base_name) in {"", metric.get("base_name")}:
                    if period != analysis_comparison(atom, metric)[0]:
                        return False
                    if not base_name or base_name != value_tail(base_name):
                        missing_scope.add(ref)
                    continue
                missing_scope.add(ref)
            elif field and field == metric.get("base_name") and field != metric.get("name"):
                return False
            if require_change_name and mode in {None, "signed"} and field != metric.get("name"):
                return False
            if (require_change_name or len(changes) > 1) and field not in names:
                return False
        # 指标身份始终由引用决定。展示可缩写该引用已核实的量名。
        base = metric.get("base_name") or (metric.get("name") or "").removesuffix("当日数")
        if (
            not field
            or field in names
            or (
                len(field) >= 2
                and base.endswith(field)
                and not analysis_comparison(atom, metric)
            )
        ):
            continue
        comparison = analysis_comparison(atom, metric)
        if not comparison:
            return False
        # 修饰必须在原稿上紧邻取值，才能由 render 核验方向和幅度。
        # 仅清理标签后的匹配不能证明原文中隔着标点的断言。
        for period, code in _PERIODS.items():
            if code == comparison[0] and label.startswith(period):
                label = label[len(period):]
                break
        if not label or comparison[1] == "rate" and (
            (RATE_WRAPPER.search(prefix) and RATE_WRAPPER.fullmatch(label))
            or label.removesuffix("为") == "变动率"
        ):
            continue
        if mode == "change" and CHANGE_WRAPPER.search(prefix) and CHANGE_WRAPPER.fullmatch(label):
            continue
        return False
    tail = value_tail(text[offset:])
    if not tail:
        return True
    # 单位基数须占据整个附注，余下的断言不能借用该格式。
    if quantity := _QUANTITY.search(tail):
        scale = parse_quantity(quantity[0])
        return bool(
            quantity.end() == len(tail) and _UNIT_SCALE.fullmatch(tail[:quantity.start()])
            and scale and scale.value == 1 and scale.unit in MONEY_UNIT_SCALES
        )
    return False


class BoundValues(NamedTuple):
    refs: tuple[str, str]
    left: str
    right: str
    corrected_relation: str | None


def bound_value_pair(
    text: str, atoms: dict, metrics: dict, organizations: dict,
) -> BoundValues | None:
    """识别已绑定的两个独立取值。中间文字不提供方向证据，也不进入核实后的关系。"""
    tokens = list(REFERENCE_TOKEN.finditer(text))
    if len(tokens) != 2 or any(t[2] not in {None, "signed"} for t in tokens):
        return None
    left, right = tokens
    pair = left[1], right[1]
    a, b = (atoms.get(key, {}) for key in pair)
    if (any(item.get("type") != "fact" or item.get("value") is None for item in (a, b))
            or a["date"] != b["date"] or a["metric_code"] != b["metric_code"]
            or a["org_code"] == b["org_code"]):
        return None
    subject = organizations.get(b["org_code"])
    if not subject:
        return None
    # 两个坐标均须自足，右端从签发机构的原名开始。附加断言不能随关系一起发布。
    boundary = text.find(subject, left.end(), right.start())
    if boundary < 0:
        return None
    # 数值后的闭合标记和机构前的开启标记分别属于两端，不能随连接文字丢弃。
    gap = text[left.end():boundary]
    first = text[:left.end()] + gap[:len(gap) - len(gap.lstrip("*_"))]
    second = gap[len(gap.rstrip("*_")):] + text[boundary:]
    if not value_layout(
        first + "，" + second, atoms, metrics, organizations, {}, require_change_name=True,
    ):
        return None
    # 原值相等、展示舍入相同时也不得把已知错误方向转成正常列数。
    relation = comparison_relation(Decimal(str(a["value"])), Decimal(str(b["value"])))
    for key, label in ORDER_LABELS.items():
        if key == relation:
            continue
        matched: set[tuple[str, str]] = set()
        if (value_layout(text, atoms, metrics, organizations, {pair: label}, matched)
                and pair in matched):
            return BoundValues(pair, first, second, relation)
    return BoundValues(pair, first, second, None)


def comparison_column(label: str) -> tuple[str | None, str | None]:
    """只认完整列标签，不能根据正文或指标名称中的片段推断比较关系。"""
    roles = {"变动额": "difference", "增量": "difference", "变动率": "rate", "增幅": "rate"}
    for name, period in _PERIODS.items():
        field = label.removeprefix(name)
        if field != label and (field in roles or field in {"", "变动", "变化"}):
            return period, roles.get(field)
    return None, roles.get(label)


def same_direction(label: str, value: Decimal) -> bool:
    return _SIGNS.get(label.removesuffix("了")) == value.compare(0)


class NumericComparison(BaseModel):
    """核对模型声明的变化符号或两个操作数的数值关系，不解析业务文字。"""

    model_config = ConfigDict(extra="forbid")
    input_refs: tuple[str] | tuple[str, str]
    measure: Literal["value", "change", "magnitude", "rate"]
    # 模型可以只指定要比的量和顺序，由原值核算高低。显式断言仍必须逐项校验。
    relation: Literal[
        "lt", "eq", "gt", "same", "opposite", "offset", "order", "direction",
    ] = "order"

    def directional_magnitude(
        self, atoms: dict, metrics: dict, presentations: dict,
    ) -> tuple[str, str] | None:
        """仅绝对值比较能同时表达异号变动各自的方向和金额大小。"""
        if (self.measure not in {"magnitude", "value", "change"}
                or self.relation not in {"lt", "gt", "eq"} or len(self.input_refs) != 2):
            return None
        first, second = (atoms[r] for r in self.input_refs)
        if (first["org_code"] != second["org_code"] or first["date"] != second["date"]
                or not all(f["type"] == "fact"
                           and presentations.get(f["ref"], {}).get("verified_amount")
                           for f in (first, second))):
            return None
        a, b = (metrics[f["metric_code"]] for f in (first, second))
        signs = [Decimal(str(f["value"])).compare(0) for f in (first, second)]
        basis = analysis_comparison(first, a)
        if (basis and basis[1] == "difference" and basis == analysis_comparison(second, b)
                and a.get("value_basis") and a["value_basis"] == b.get("value_basis")
                and a.get("base_name") and b.get("base_name") and a["base_name"] != b["base_name"]
                and 0 not in signs and (signs[0] == signs[1] or self.measure == "magnitude")):
            return ("增加额" if signs[0] > 0 else "减少额",
                    "增加额" if signs[1] > 0 else "减少额")
        return None

    def relations(
        self,
        facts: dict[str, dict],
        metrics: dict,
        presentations: dict,
        pairs: Set[frozenset[str]],
    ) -> list[str]:
        refs = set(self.input_refs)
        if len(refs) != len(self.input_refs) or not refs <= facts.keys():
            return []
        expected = "difference" if self.measure in ("change", "magnitude") else self.measure
        if len(self.input_refs) == 1:
            # 单一正式变动额或变动率只与零比较，不借用上一期余额或另一指标。
            fact = facts[self.input_refs[0]]
            if fact["type"] != "fact":
                return []
            basis = analysis_comparison(fact, metrics[fact["metric_code"]])
            value = Decimal(str(fact["value"]))
            if (self.measure in ("change", "rate") and basis and basis[1] == expected
                    and fact.get("org_code") and fact.get("date") and value.is_finite()):
                return [comparison_relation(value, Decimal(0))]
            return []
        left, right = (facts[r] for r in self.input_refs)
        if not all(f.get("org_code") and f.get("date") for f in (left, right)):
            return []
        # 比较两笔签发差额时必须是同一对机构或日期，且运算顺序一致。
        derived = any(item["type"] == "calculation" for item in (left, right))
        amount_refs = list(self.input_refs)
        if derived:
            scopes = set()
            amount_refs = []
            for item in (left, right):
                parents = item.get("input_refs", [])
                if (item.get("name") != "difference" or len(parents) != 2
                        or not set(parents) <= facts.keys()):
                    return []
                scopes.add(tuple((facts[r]["org_code"], facts[r]["date"]) for r in parents))
                amount_refs.extend(parents)
            if len(scopes) != 1:
                return []
        a, b = (metrics[f["metric_code"]] for f in (left, right))
        basis = analysis_comparison(left, a)
        other = analysis_comparison(right, b)
        # 同一指标可以对照不同基期的变动额大小，不能把这种对照当成同一期间的运算。
        across_periods = (
            (self.measure == "magnitude" or self.measure == "change"
             and self.relation in {"same", "opposite", "direction"})
            and basis
            and other
            and basis[0] != other[0]
            and basis[1] == other[1] == "difference"
            and left["org_code"] == right["org_code"]
            and left["date"] == right["date"]
            and a.get("source_metric_code")
            and a["source_metric_code"] == b.get("source_metric_code")
            and (base := published_base_code(a["code"], a))
            and base == published_base_code(b["code"], b)
            and a.get("base_name")
            and a["base_name"] == b.get("base_name")
        )
        if a.get("frequency") != b.get("frequency"):
            return []
        same_series = (
            left["metric_code"] == right["metric_code"] and left["org_code"] == right["org_code"]
            and left["date"] != right["date"] and frozenset(self.input_refs) in pairs
        )
        if not across_periods and (
            basis != other or not same_series and left.get("base_date") != right.get("base_date")
        ):
            return []
        x, y = (Decimal(str(item["value"])) for item in (left, right))
        if not x.is_finite() or not y.is_finite():
            return []
        if (left["org_code"], left["date"]) != (right["org_code"], right["date"]):
            # 跨机构、跨观测日只能使用同一份完整查询已确认可比的原始坐标。
            if frozenset(self.input_refs) not in pairs:
                return []
        else:
            # 同机构、同一日跨指标只核对口径明确的金额。分类关系本身不能授权加总。
            if (left["metric_code"] == right["metric_code"]
                    or not all(presentations.get(ref, {}).get("verified_amount")
                               for ref in amount_refs)
                    or not across_periods and a.get("value_basis") != b.get("value_basis")
                    or not a.get("value_basis") or not b.get("value_basis")
                    or any(m.get("unit") not in MONEY_UNIT_SCALES or m["unit"] != f.get("unit")
                           for m, f in ((a, left), (b, right)))):
                return []
            x, y = amount_in_yuan(left, a["unit"]), amount_in_yuan(right, b["unit"])
        role = "difference" if derived else basis[1] if basis else "value"
        # 原值表示未经取绝对值的原数。两个同口径差额的原数仍可以直接比较。
        if role != expected and not (role == "difference" and self.measure == "value"):
            return []
        if self.measure == "magnitude":
            x, y = x.copy_abs(), y.copy_abs()
        relations = (
            [] if across_periods and self.measure == "change" else [comparison_relation(x, y)]
        )
        if self.measure in ("change", "rate"):
            if x.compare(0) == y.compare(0):
                relations.append("same")
            elif x.compare(0) * y.compare(0) == -1:
                relations.append("opposite")
        return relations


def displays_support_order(left: str, right: str, relation: str) -> bool:
    """用实际展示精度交叉核对原值顺序，跨金额单位先统一为元。"""
    a, b = parse_quantity(left), parse_quantity(right)
    if not a or not b:
        return False
    if a.unit in MONEY_UNIT_SCALES and b.unit in MONEY_UNIT_SCALES:
        x = amount_in_yuan({"value": a.value}, a.unit)
        y = amount_in_yuan({"value": b.value}, b.unit)
    elif a.unit == b.unit:
        x, y = a.value, b.value
    else:
        return False
    return comparison_relation(x, y) == relation


def comparison_sentence(
    check: NumericComparison, atoms: dict, metrics: dict, presentations: dict, organizations: dict,
    *, shared_scope: bool = False, continued: bool = False,
) -> str:
    """仅消费已通过 relations 校验的操作数。显示精度相同时附上原值。"""
    facts = [atoms[r] for r in check.input_refs]
    displays = [
        presentations.get(r, {}).get("display") or atoms[r].get("display")
        or str(atoms[r]["value"]) + (atoms[r].get("unit") or "") for r in check.input_refs
    ]
    amount = check.directional_magnitude(atoms, metrics, presentations)
    # 有符号差额越小，减少的金额越大。只转换展示坐标，目标判定仍使用原关系。
    relation = check.relation
    if (amount and relation != "eq" and check.measure != "magnitude"
            and Decimal(str(facts[0]["value"])) < 0):
        relation = "gt" if relation == "lt" else "lt"

    def magnitude(value):
        return value.lstrip("-−+") if amount or check.measure == "magnitude" else value

    displays = [magnitude(value) for value in displays]
    if (
        len(facts) == 2
        and relation in {"lt", "gt", "eq"}
        and not displays_support_order(displays[0], displays[1], relation)
    ):
        # 金额展示原单位，比例沿用后端换算后的未舍入值。
        displays = []
        for fact in facts:
            metric = metrics.get(fact.get("metric_code"), {})
            shown = presentations.get(fact["ref"], {})
            if shown.get("kind") == "raw":
                shown = format_value(fact, metric, None, user_display=True) or shown
            if shown.get("kind") == "ratio" and shown.get("value") is not None:
                precise = magnitude(str(shown["value"]))
                if "." in precise:
                    precise = precise.rstrip("0").rstrip(".")
                displays.append(f"精确值{precise}{shown['unit']}")
            else:
                unit = "" if fact.get("unit") in {"%", "％"} else fact.get("unit") or ""
                displays.append(f"原值{magnitude(str(fact['value']))}{unit}")

    def label(fact: dict, display: str) -> str:
        metric = metrics.get(fact.get("metric_code"), {})
        name = fact.get("label") or metric.get("name") or fact.get("metric_name")
        if check.measure == "magnitude":
            if fact.get("type") != "calculation":
                name = f"{name}的绝对值"
        org = organizations.get(fact["org_code"]) or fact.get("org_name") or fact["org_code"]
        period = fact["date"]
        if fact.get("type") == "calculation":
            current, base = (atoms[r] for r in fact["input_refs"])
            def axis(source):
                return (
                    source["date"]
                    + " "
                    + (organizations.get(source["org_code"]) or source["org_code"])
                )

            measure = "差额绝对值" if check.measure == "magnitude" else "差额"
            return f"{name}（{axis(current)}减{axis(base)}，{measure}{display}）"
        if fact.get("base_date"):
            period += "较" + fact["base_date"]
        return f"{period} {org}的{name}（{display}）"

    if amount:
        first, second = facts
        a, b = (metrics[f["metric_code"]] for f in facts)
        org = organizations.get(first["org_code"]) or first.get("org_name") or first["org_code"]
        prefix = "" if shared_scope and continued else f"{first['date']} {org}"
        label_order = "等于" if relation == "eq" else ORDER_LABELS[relation]
        return (f"{prefix}{a['value_basis']}，"
                f"{a['base_name']}的{amount[0]}（{displays[0]}）"
                f"{label_order}{b['base_name']}的{amount[1]}（{displays[1]}）。")

    left = label(facts[0], displays[0])
    if len(facts) == 1:
        return left + {"gt": "为正。", "lt": "为负。", "eq": "为零。"}[check.relation]
    right = label(facts[1], displays[1])
    if check.relation in ("lt", "gt"):
        return left + ORDER_LABELS[check.relation] + right + "。"
    # 同一对象的不同分项要说清各自增减，无法由符号推出贡献。跨对象仍保留独立坐标。
    related = check.relation == "same" and shared_scope and all(
        fact.get("value") is not None and Decimal(str(fact["value"])) for fact in facts
    )
    if (related or check.relation in {"offset", "opposite"}) and check.measure == "change" and all(
        f["type"] == "fact" and presentations.get(f["ref"], {}).get("verified_amount")
        for f in facts
    ):
        magnitudes = [value.lstrip("-−+") for value in displays]
        # 阈值文本不能与方向拼接。舍入掩盖抵消的严格大小时，两项均回到原值和原单位。
        if (not all(parse_quantity(value) for value in magnitudes)
                or check.relation == "offset"
                and not displays_support_order(magnitudes[0], magnitudes[1], "lt")):
            magnitudes = [
                f"{Decimal(str(fact['value'])).copy_abs():f}{fact['unit']}" for fact in facts
            ]
        parts: list[str] = []
        for fact, display in zip(facts, magnitudes, strict=True):
            metric = metrics[fact["metric_code"]]
            name = metric.get("base_name") or metric["name"]
            org = organizations.get(fact["org_code"]) or fact["org_name"]
            direction = "增加" if Decimal(str(fact["value"])) > 0 else "减少"
            prefix = "" if shared_scope and (continued or parts) else f"{fact['date']} {org}的"
            parts.append(f"{prefix}{name}{metric['value_basis']}{direction}{display}")
        if check.relation == "offset":
            return parts[0] + "，部分抵消了" + parts[1] + "的影响。"
        return parts[0] + ("，" if related else "，而") + parts[1] + "。"
    ending = {"eq": "相等", "same": "同号", "opposite": "异号"}[check.relation]
    return f"{left}与{right}{ending}。"


def numeric_text_supported(text: str, dates: set[str]) -> bool:
    """解读中只允许所引统计日与可展开的数值引用，禁止将裸数字当成已核实的事实。"""
    plain = REFERENCE_TOKEN.sub(" ", text)
    if any(c in plain for c in "\n\r{}[]<>|=") or unbound_quantity(plain, lambda *_: False):
        return False
    for day in dates:
        point = date.fromisoformat(day)
        plain = plain.replace(day, "").replace(
            f"{point.year}年{point.month}月{point.day}日", ""
        )
    return not _RANK_QUANTITY.search(plain) and not re.search(r"\d", plain)


class InquiryReview(BaseModel):
    """维度与对象只定位作者原文中的调查内容，不作为事实或展示文本。"""

    model_config = ConfigDict(extra="forbid", str_strip_whitespace=True)
    dimension: str = Field(min_length=1, max_length=50)
    subject: str = Field(min_length=1, max_length=80)


ProposedField = Annotated[str, Field(min_length=1, max_length=1000)] | None


class Investigation(BaseModel):
    """问题和查法属于计划。所选目录只证明对象存在，不能证明已执行或已查明。"""

    model_config = ConfigDict(extra="forbid", str_strip_whitespace=True)
    # 意见只解释为什么值得查及现有证据的局限，不能进入已核实的事实正文。
    # 核查价值可以独立表达，不要求作者先假定一种经营原因已经成立。
    decision: str | None = Field(default=None, max_length=1000)
    condition: str | None = Field(default=None, max_length=160)
    rationale: str | None = Field(default=None, max_length=320)
    question: str | None = Field(default=None, max_length=300)
    approach: str | None = Field(default=None, max_length=500)
    inspect: list[ProposedField] = Field(default_factory=list, max_length=4)
    group_by: list[ProposedField] = Field(default_factory=list, max_length=4)
    contrast: list[ProposedField] = Field(default_factory=list, max_length=4)

    sign: Literal["lt", "gt"] | None = None

    def resolve_plan(
        self, resolve: Callable[[str], dict], known: set[str], period: str | None,
    ) -> tuple[list[str], bool, list[str]]:
        """一次定位所有字段。问题和查法成对交付，目录导航不能为其签发结论。"""
        def valid_text(content: str | None) -> bool:
            # 校验时统一全角和分隔空白，展示时保留作者原文。
            plain = "".join(unicodedata.normalize("NFKC", content or "").split())
            return bool(
                plain and not REFERENCE_TOKEN.search(plain) and numeric_text_supported(plain, set())
            )

        issues = []
        if self.question is not None or self.approach is not None:
            for key, content in (("question", self.question), ("approach", self.approach)):
                if not valid_text(content):
                    issues.append(key)
        proposal = bool(self.question and self.approach and not issues)
        if self.decision is not None and (
            not proposal or len(self.decision) > 160 or not valid_text(self.decision)
        ):
            issues.append("decision")
        # 假设与含义必须成对，缺一项仍可交付独立成立的问题和查法。
        if self.condition is not None or self.rationale is not None:
            for key, content in (("condition", self.condition), ("rationale", self.rationale)):
                if not proposal or not valid_text(content):
                    issues.append(key)
        rows = []
        used = set()
        subject_valid = bool(self.inspect) or not (self.group_by or self.contrast)
        directory_valid = True
        for key, label, refs in (
            ("inspect", "核查", self.inspect),
            ("group_by", "分组", self.group_by),
            ("contrast", "对照", self.contrast),
        ):
            names = []
            for position, ref in enumerate(refs, 1):
                try:
                    field = resolve(ref) if ref else None
                except ApplicationError as error:
                    if (error.status_code in {401, 403} or error.code not in {
                        "ANALYSIS_BINDING_INVALID", "ANALYSIS_METADATA_CHANGED",
                    }):
                        raise
                    field = None
                if not field or field["code"] in used:
                    issues.append(f"{key}.{position}")
                    directory_valid = False
                    # 空短号和重复项没有引入新对象。已有绑定失效、主体缺失或
                    # 方向假设依赖的字段出错时，不能将原方案改成另一个问题。
                    if key == "inspect" or self.sign or (ref and not field):
                        subject_valid = False
                    continue
                used.add(field["code"])
                if self.sign and key == "inspect":
                    # 假设只提出可由现有方向筛选检验的问题。不接受自定阈值或另一基期，
                    # 也不能把已取得的值包装成与事实相反的待查方向。
                    basis = analysis_comparison({}, field)
                    if (not basis or (period and period != basis[0])
                            or not ref or len(ref) > 600):
                        issues.append("sign")
                        subject_valid = False
                        continue
                    criterion = FilterCriterion(
                        metric_ref=ref, basis="sign", operator=self.sign, value="0", unit="原值"
                    )
                    if source_threshold(criterion, field) is None:
                        issues.append("sign")
                        subject_valid = False
                        continue
                    if field["code"] in known:
                        issues.append("known")
                        subject_valid = False
                        continue
                    test = "＜" if self.sign == "lt" else "＞"
                    names.append(f"{field['name']} {test} 0 ？")
                else:
                    names.append(field["name"])
            if names:
                rows.append(label + "　" + "、".join(names))
        if not subject_valid or not (proposal or self.group_by or self.contrast or self.sign):
            return [], False, issues
        # 目录方案不完整时不展示残缺的操作，独立通过的问题与查法仍可展开。
        return rows if directory_valid else [], proposal, issues


class ModelInterpretation(BaseModel):
    """模型的业务解读独立于数值展示，不能为未查询的指标提供依据。"""

    model_config = ConfigDict(extra="forbid")
    text: str = Field(default="", min_length=1, max_length=1000)
    followup_codes: list[str] = Field(default_factory=list, max_length=8)
    evidence_refs: list[str] = Field(min_length=1, max_length=20)
    purpose: Literal["observation", "hypothesis", "follow_up"] = "observation"
    review: InquiryReview | None = None
    investigation: Investigation | None = None
    comparisons: list[NumericComparison] = Field(default_factory=list, max_length=20)

    def catalog_candidate(self, tokens: list[re.Match[str]], atoms: dict) -> bool:
        """无法解析的占位符没有取值身份，不能阻止独立说明按目录逐项复核。"""
        return (
            self.purpose == "observation" and not self.comparisons and not self.review
            and all(t[2] == "cite" or t[1] not in atoms for t in tokens)
        )

    def formal_display(self, parents: dict[str, str]) -> tuple[str, str] | None:
        """只有单项显式展示能独立核验，声明依据、引用标注和待查计划均不选入新值。"""
        if (self.purpose != "observation" or self.comparisons or self.review
                or self.investigation or self.followup_codes):
            return None
        tokens = REFERENCE_TOKEN.findall(self.text)
        values = [(ref, mode) for ref, mode in tokens if mode != "cite"]
        if len(values) != 1:
            return None
        ref, mode = values[0]
        linked = set(self.evidence_refs).union(item for item, _ in tokens)
        if (ref in parents and ref in self.evidence_refs and linked <= {ref, parents[ref]}
                and mode in {"", "change", "direction", "signed"}):
            return ref, mode or "signed"
        return None


def comparison_origins(
    sources: list[dict], metrics: dict, scoped_facts: set[str], selected: set[str]
) -> dict[str, str]:
    """表列原值、解读给出变动时，只接受同一回执上与该原值正式关联的比较项。"""
    origins = {}
    for source in sources:
        eligible = scoped_facts - baseline_refs(source) - set(source.get("withdrawn_refs", []))
        facts = [f for f in source["evidence_items"] if f["ref"] in eligible]
        anchors = {
            (f["org_code"], f["date"], f["metric_code"]): f["ref"]
            for f in facts if f["ref"] in selected
        }
        for fact in facts:
            ref = fact["ref"]
            if ref in selected:
                continue
            metric = metrics[fact["metric_code"]]
            code = published_base_code(fact["metric_code"], metric)
            parent = anchors.get((fact["org_code"], fact["date"], code))
            if (
                parent
                and code
                and code != fact["metric_code"]
                and analysis_comparison(fact, metric)
            ):
                origins[ref] = parent
    return origins


def checked_interpretations(
    notes: list[ModelInterpretation],
    atoms: dict[str, dict],
    metrics: dict,
    presentations: dict,
    *,
    available_links: set[str],
    navigation_refs: set[str],
    comparison_parents: dict[str, str],
    scoped_facts: set[str],
    calculation_refs: set[str],
    diagnostic: bool,
    attribution_scope: set[tuple[str, str]],
    pairs: Set[frozenset[str]],
    offsets: set[tuple[str, str]],
    revision_notes: list[dict[str, str]],
) -> tuple[dict[int, ModelInterpretation], dict[int, str], dict[str, dict[str, list[str]]]]:
    """解读只消费已选事实。逐段反馈缺失依据，不根据措辞替作者推断结论。"""
    interpretations: dict[int, ModelInterpretation] = {}
    interpretation_issues: dict[int, str] = {}
    comparison_feedback: dict[str, dict[str, list[str]]] = {}
    for index, insight in enumerate(notes, 1):
        text = insight.text.strip()
        plan = insight.investigation
        navigation = bool(insight.followup_codes or plan)
        if navigation:
            if (insight.purpose == "observation" or insight.review or insight.comparisons
                    or len(insight.evidence_refs) != 1
                    or insight.followup_codes and (plan or insight.purpose != "follow_up"
                        or len(set(insight.followup_codes)) != len(insight.followup_codes))):
                interpretation_issues[index] = "investigation" if plan else "followup"
                revision(revision_notes, text, "", "待查问题和已有结论需要分别提交")
                continue
            if plan and plan.sign and (insight.purpose != "hypothesis" or len(plan.inspect) != 1):
                interpretation_issues[index] = "investigation.sign"
                continue
        elif not text and not insight.comparisons:
            interpretation_issues[index] = "unbound"
            continue
        # 调查和比较各自绑定所声明的依据，附言不参与操作数选择。
        refs = dict.fromkeys(insight.evidence_refs)
        if insight.comparisons:
            operands_used = {r for check in insight.comparisons for r in check.input_refs}
            if refs.keys() - operands_used:
                interpretation_issues[index] = "reference"
                refs = {r: None for r in refs if r in operands_used}
        # 纯标注只能指向解读已声明的依据。旁路标注不替整段新增机构或指标。
        tokens = list(REFERENCE_TOKEN.finditer(text))
        observation = insight.purpose == "observation" and not insight.comparisons
        explanation = insight.catalog_candidate(tokens, atoms)
        if observation and not explanation:
            refs.update(dict.fromkeys(m[1] for m in tokens if m[1] in available_links))
        # 同一条解读可含多项独立比较。未知操作数只使对应比较失效，后面按原序号反馈。
        if insight.comparisons and refs.keys() - available_links - comparison_parents.keys():
            available = refs.keys() & (available_links | comparison_parents.keys())
            kept = {ref for check in insight.comparisons if set(check.input_refs) <= available
                    for ref in check.input_refs}
            if kept:
                refs = {ref: None for ref in refs if ref in kept}
        links = set(refs)
        direction_only = navigation_refs if navigation else set()
        if (not links.difference(comparison_parents) <= available_links | direction_only
                or len(links) > 20):
            interpretation_issues[index] = "reference"
            revision(revision_notes, text, "", "解读缺少本轮正文的可用事实引用")
            continue
        inputs = expanded_report_refs(atoms, links) - calculation_refs
        if not inputs or not inputs <= scoped_facts | direction_only:
            interpretation_issues[index] = "reference"
            revision(revision_notes, text, "", "解读所依据的计算输入不完整")
            continue
        coordinates = {(atoms[r]["org_code"], atoms[r]["date"]) for r in inputs}
        if attribution_scope and not coordinates <= attribution_scope:
            interpretation_issues[index] = "scope"
            revision(revision_notes, text, "", "补查事实的机构或统计日与所解释的变化不符")
            continue
        # 一个自然段可以分别解释不同基期。只有算式或单次比较要求操作数口径一致。
        operands = {r: atoms[r] for r in inputs | links}
        # 仅反馈声明中有误的操作序号和按原顺序可验证的关系，不透出内部引用。
        mismatches: dict[str, list[str]] = {}
        resolved: list[NumericComparison] = []
        for number, check in enumerate(insight.comparisons, 1):
            allowed = (check.relations(operands, metrics, presentations, pairs)
                       if set(check.input_refs) <= links else [])
            if (check.measure == "change" and "opposite" in allowed
                    and len(check.input_refs) == 2 and check.input_refs in offsets):
                allowed.append("offset")
            # 只替未断言结果的操作求值。方向不能代替高低，更不能自动升级为抵消。
            if (check.relation in {"order", "direction"} and not text
                    and insight.purpose == "observation"):
                candidates = ({"lt", "eq", "gt"} if check.relation == "order"
                              else {"same", "opposite"})
                matches = [relation for relation in allowed if relation in candidates]
                if len(matches) == 1:
                    check = check.model_copy(update={"relation": matches[0]})
            if check.relation not in allowed:
                mismatches[str(number)] = allowed
            else:
                resolved.append(check)
        if mismatches:
            comparison_feedback[str(index)] = mismatches
            interpretation_issues[index] = "comparison"
            revision(revision_notes, text, "", "比较操作数、原值关系或口径不符")
            # 已独立核验的关系只保留自己的操作数，不沿用整段文字、无效关系或其依据。
            if not resolved or insight.purpose != "observation" or insight.review:
                continue
            refs = dict.fromkeys(ref for check in resolved for ref in check.input_refs)
            links = set(refs)
            inputs = expanded_report_refs(atoms, links) - calculation_refs
            coordinates = {(atoms[r]["org_code"], atoms[r]["date"]) for r in inputs}
            text = ""
        if insight.comparisons:
            insight = insight.model_copy(update={"comparisons": resolved})
        if len(coordinates) > 1 and (insight.comparisons or insight.purpose == "observation"):
            compared = {r for check in insight.comparisons
                        if frozenset(check.input_refs) in pairs for r in check.input_refs}
            if not insight.comparisons:
                # 可比坐标只允许保留说明。缺失的比较仍由报告按最终交付的关系单独判定。
                compared.update(ref for pair in pairs if pair <= links for ref in pair)
            # 同一笔已校验的跨行或跨期运算已绑定两个原值，无需模型重复声明关系。
            compared.update(
                operand for ref in links & calculation_refs
                if atoms[ref].get("name") in {"difference", "change_rate"}
                for operand in atoms[ref]["input_refs"]
            )
            # 综述可以并列不同指标各自的最新值。只有跨机构或同一指标跨日
            # 才要求逐对绑定，不能把不同指标的发布日期当成趋势的起止点。
            required = inputs
            if not diagnostic and len({org for org, _ in coordinates}) == 1:
                by_metric: dict[str, set[str]] = {}
                for ref in inputs:
                    code = atoms[ref]["metric_code"]
                    family = metrics[code].get("source_metric_code") or code
                    by_metric.setdefault(family, set()).add(ref)
                required = {
                    ref for group in by_metric.values()
                    if len({atoms[r]["date"] for r in group}) > 1 for ref in group
                }
            # 起止点覆盖不能代替区间内逐段比较。跨机构可比集合不要求两两穷举。
            edges = {frozenset(check.input_refs) for check in insight.comparisons}
            edges.update(
                frozenset(atoms[r]["input_refs"]) for r in links & calculation_refs
                if atoms[r].get("name") in {"difference", "change_rate"}
            )
            temporal = {
                (atoms[ref]["org_code"], atoms[ref]["metric_code"])
                for edge in edges if len({atoms[r]["date"] for r in edge}) > 1
                for ref in edge
            }
            missing_edge = any(
                pair <= required and pair not in edges
                and len({atoms[r]["date"] for r in pair}) == 2
                and any((atoms[r]["org_code"], atoms[r]["metric_code"]) in temporal for r in pair)
                for pair in pairs
            )
            if missing_edge or not required <= compared:
                interpretation_issues[index] = "comparison"
                revision(revision_notes, text, "", "跨机构或跨统计日的解读未绑定对应比较")
                continue
        display = insight.formal_display(comparison_parents)
        # 单项正式变动的独立原值按有符号值核验。保留完整前后文，不能裁掉基期或方向。
        if display:
            # 同项及其主项的纯标注已逐项检查归属，不再作为额外展示值处理。
            text = REFERENCE_TOKEN.sub(
                lambda token: "" if token[2] == "cite" else token[0] if token[2]
                else "{{" + token[1] + "|signed}}", text,
            )
        # 正式变动和纯说明分别按原始字段、逐条目录内容交付。换行不构成数字，
        # 这里只检查数量，原文中的段落与标注仍须按对应的展示路径核实。
        quantity_text = " ".join(text.splitlines()) if (
            display or explanation or insight.purpose != "observation"
        ) else text
        if not insight.comparisons and (
            not numeric_text_supported(quantity_text, {day for _, day in coordinates})
            or any(m[1] not in links for m in tokens)
        ):
            issue = "attachment" if navigation else "number"
            if explanation and any(m[1] not in links for m in tokens):
                issue = "citation"
            interpretation_issues[index] = issue
            revision(revision_notes, text, "", "解读中的日期、数值或引用缺少本段依据")
            if navigation:
                text = ""
            elif not (display or explanation):
                continue
        insight = insight.model_copy(update={"text": text, "evidence_refs": list(refs)})
        # 同一关系可能分别来自完整项和局部恢复项，交付时按实际保留的证据去重。
        if navigation or insight.comparisons or insight not in interpretations.values():
            interpretations[index] = insight
    return interpretations, interpretation_issues, comparison_feedback
