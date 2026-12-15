"""正文中有明确边界的量值与坐标。未签发的数字不从其他段落借证。"""

import re
from calendar import monthrange
from collections.abc import Callable
from datetime import date
from decimal import Decimal

from ask_metric.application.report_quantities import (
    QUANTITY_PATTERN,
    RANK_AMOUNT_FIELDS,
    parse_quantity,
)
from ask_metric.application.verified_findings import (
    PERIODS,
    analysis_comparison,
    comparison_direction,
)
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
_RELATION = re.compile(
    r"(?:^|[，,])\s*(?P<clause>(?:两(?:家(?:机构)?|者|项(?:指标)?)|双方)?的?"
    r"(?:(?:变动|变化)?方向(?P<relation>相反|不同|一致|相同)|"
    rf"均(?P<sign>{_VERB})))(?=[，,。；\n]|$)"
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


def sample_size(sources: list[dict]) -> int | None:
    """无单独引用的样本量只认同一批有效机构，不能按行数或授权名单计数。"""
    samples: set[frozenset[str]] = set()
    for source in sources:
        if any(task.get("truncated") for task in source.get("tasks", [])):
            return None
        groups: dict[tuple, set[str]] = {}
        for fact in source["evidence_items"]:
            if fact["type"] == "fact" and fact.get("value") is not None and fact.get("org_code"):
                groups.setdefault((fact["metric_code"], fact["date"]), set()).add(fact["org_code"])
        samples.update(frozenset(group) for group in groups.values())
    return len(samples.pop()) if len(samples) == 1 else None


def unbound_quantity(
    text: str, matches: Callable[[str, str], bool], sample: int | None = None
) -> bool:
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
    for quantity in _QUANTITY.finditer(text):
        literal = quantity[0]
        # 名次另按签发顺序校验；时间长度、次数和枚举不视为业务金额或实体数量。
        if literal.endswith(("名", "位", "天", "次")):
            continue
        left = text[: quantity.start()].rstrip("*_ \t")
        right = text[quantity.end() :].lstrip("*_ \t")
        if literal.endswith("个") and (left.endswith("第") or right.startswith(("月", "季度"))):
            continue
        if literal.endswith("家") and sample is not None and right.startswith("机构"):
            count = parse_quantity(literal)
            if count and count.value == sample and re.search(r"(?:覆盖|样本)(?:为|共|有)?$", left):
                continue
        # 只有明确独立标注的单位基数属于格式说明，不作为业务量值。
        if re.search(r"(?:^|[，。；])\s*单位换算(?:示例)?[：:为]\s*$", left):
            scale = parse_quantity(literal)
            if scale and scale.value == 1 and scale.unit.endswith("元"):
                continue
        match = REFERENCE_TOKEN.match(text, len(text) - len(right))
        if not match or match[2] != "cite" or not matches(text[: match.start()], match[1]):
            return True
    return False


_CUMULATIVE_BASIS = re.compile(
    r"(?:本[年月季]|[年月季]度|报表日|(?:自)?(?:\d{4}年)?[年月季]初[至到]"
    r"(?:今|报表日|\d{1,2}月\d{1,2}日)的?)累计"
    r"(?:口径|值|数|金额|(?=[）)])|(?P<metric>[^，。；！？、（）()\n]+))"
)
_DEFINITION = re.compile(r"(?:属于|反映|[为是按：:]|[（(])(?:[\u4e00-\u9fff]+表)?$")
_SUBJECT = re.compile(r"(?:[该本此这](?:个|项)?(?:指标|数值?|值)?)?")


def unverified_measurement_period(metric: dict) -> bool:
    """目录介绍是说明文字，不能把其中一个词当作已核定的累计起点。"""
    return (
        metric.get("semantic_status") == "catalog_only"
        and metric.get("value_basis") == "当日数"
        and not metric.get("quantity_kind")
        and not metric.get("frequency")
    )


def declares_accumulation(text: str, refs: set[str], atoms: dict, metrics: dict) -> bool:
    """只核对有明确主语和口径标签的定义。优先正式名称，否则使用本句或相邻观测。"""
    if text.rstrip().endswith(("?", "？")):
        return False
    clean = re.sub(r"[ *\t]", "", text)
    for basis in _CUMULATIVE_BASIS.finditer(clean):
        prefix = clean[: basis.start()].rsplit("，", 1)[-1]
        subject = _DEFINITION.sub("", prefix)
        if prefix.endswith(("（", "(")) or subject != prefix:
            subject = _DEFINITION.sub("", subject.removesuffix("报表日取值"))
        # 口径修饰后置指标时以正式名称或当日值别名定位，不借用上句的增量引用。
        label = basis["metric"] or subject.removesuffix("指标")
        named = {
            code
            for code, metric in metrics.items()
            if label and (label in (metric["name"], metric.get("base_name"))
                          or label + "当日值" in (metric.get("aliases") or []))
        }
        if basis["metric"] and (not named or not _SUBJECT.fullmatch(subject)):
            continue
        local = list(REFERENCE_TOKEN.finditer(subject))
        if local:
            subject = subject[local[-1].end() :].removesuffix("反映的")
        if not named and not _SUBJECT.fullmatch(subject):
            continue
        relevant = {local[-1][1]} if local else refs
        codes = named or {atoms[ref].get("metric_code") for ref in relevant}
        if any(unverified_measurement_period(metrics.get(code, {})) for code in codes):
            return True
    return False


_BASIS_LABEL = "(?:" + "|".join(_PERIODS) + ")"
_CHANGE_AMOUNT = rf"(?:{_VERB}额|变动额)"
_MOVEMENT_LABEL = rf"(?:{_CHANGE_AMOUNT}|{_VERB}幅度|增幅|降幅)"
# 聚合排序需对齐每一个指标。无量纲的涨跌幅与带金额单位的变动额分别核验。
PEER_ORDER = re.compile(
    rf"(?:(?P<amount>{_CHANGE_AMOUNT}|[增降]幅金额)(?:都|均)|"
    r"(?P<rate>[增降]幅|变动率)(?:都|均|明显)?)"
    r"(?:[更最较][大小高低]|[大小高低]于[^，。；！？]+)$"
)
_PERIOD_ORDER = re.compile(
    rf"(?P<a>{_BASIS_LABEL})的?{_MOVEMENT_LABEL}(?:大|小|高|低|等)于"
    rf"(?P<b>{_BASIS_LABEL})的?{_MOVEMENT_LABEL}(?=[，,。；]|$)"
)


def period_amount_order(
    text: str, shown: set[str], atoms: dict, metrics: dict, presentations: dict,
) -> str:
    """核对已展示的同一指标跨基期比较。只比较金额，不能借累计差额推断单月走势。"""
    if len(shown) != 2 or text.rstrip().endswith(("?", "？")):
        return ""
    claim = _PERIOD_ORDER.match(text.strip(" *\t"))
    if not claim or _PERIODS[claim["a"]] == _PERIODS[claim["b"]]:
        return ""
    amounts = {}
    coordinates = set()
    for ref in shown:
        fact = atoms[ref]
        metric = metrics.get(fact.get("metric_code"), {})
        comparison = analysis_comparison(fact, metric)
        if (not comparison or comparison[1] != "difference" or fact.get("value") is None
                or not presentations.get(ref, {}).get("verified_amount")
                or not metric.get("source_metric_code") or metric.get("unit") != fact.get("unit")):
            return ""
        coordinates.add((fact["org_code"], fact["date"], metric["source_metric_code"],
                         metric["base_name"], fact["unit"], metric.get("frequency")))
        amounts[comparison[0]] = Decimal(str(fact["value"]))
    keys = [_PERIODS[claim[x]] for x in ("a", "b")]
    if len(coordinates) != 1 or set(keys) != amounts.keys():
        return ""
    a, b = (amounts[k] for k in keys)
    label = comparison_direction(a)
    if not a or label != comparison_direction(b):
        return ""
    order = {-1: "小于", 0: "等于", 1: "大于"}[int(a.copy_abs().compare(b.copy_abs()))]
    refs = "".join("{{" + ref + "|cite}}" for ref in sorted(shown))
    return f"{claim['a']}{label}额{order}{claim['b']}{label}额{refs}。"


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
    """保留明确绑定到变动额的原句。跨机构并列时要求同日同指标。"""
    pairs: dict[tuple, set[str]] = {}
    for ref, mode in displays.items():
        item = atoms[ref]
        if item["type"] != "fact":
            return None
        if mode != "change":
            continue
        pairs.setdefault((item["metric_code"], item["date"]), set()).add(item["org_code"])
    single_scope = any(len(group) == 1 for group in pairs.values())
    if single_scope and (
        set(displays.values()) != {"change"}
        or len({(atoms[ref]["org_code"], atoms[ref]["date"]) for ref in displays}) != 1
    ):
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
        sign = _SIGN.search(before)
        if single_scope and (
            not sign
            or not before[: sign.start()].endswith(tuple(_PERIODS))
            or not same_direction(sign[0], Decimal(str(atom["value"])))
        ):
            return None
        if sign:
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
    return _SIGNS.get(label.removesuffix("了")) == value.compare(0)


# 先确定两个操作数，再解释它们之间的比较运算符。问句、条件和否定不作为断言。
_ORDER = re.compile(r"^(?:[，,]\s*)?(?P<op>[高低大小等]于)")
_CHANGE_TO = re.compile(r"(?P<op>[升降涨跌增减]|" + _VERB + r")(?:到|至)$")
_PATH = re.compile(
    rf"(?:^|[，,])(?P<path>先[升降涨跌增减]后[升降涨跌增减]|(?:持续|连续){_VERB})"
    r"(?=[，,。；\n]|$)"
)


def _observation_claim(text: str, facts: list[dict], metrics: dict) -> str:
    """只核实同一指标的相邻原值。时序以已展示日期为界，不外推缺失月份。"""
    if text.rstrip().endswith(("？", "?")):
        return text
    tokens = list(REFERENCE_TOKEN.finditer(text))
    if tokens and [m[1] for m in tokens] != [item["ref"] for item in facts]:
        return text
    values = [Decimal(str(f["value"])) for f in facts]
    moves = [int(b.compare(a)) for a, b in zip(values, values[1:], strict=False)]
    if facts[0]["org_code"] != facts[1]["org_code"]:
        order = {-1: "高于", 0: "等于", 1: "低于"}[moves[0]]
        # 指代关系只认两笔原值之后紧邻的比较分句，不借用后面的数据解释前文。
        offset = tokens[-1].end() if tokens else 0
        text = text[:offset] + re.sub(
            r"^(?P<sep>[，,]?)前者[高低大小等]于后者(?=[，,。；\n]|$)",
            r"\g<sep>前者" + order + "后者",
            text[offset:],
        )
        if not tokens:
            return text
        start, end = tokens[0].end(), tokens[1].start()
        match = _ORDER.match(text[start:end])
        if match:
            # 右操作数只能有自身机构、指标名及简单连接符，不能借第二条引用比较其他对象。
            right = facts[1]
            metric = metrics[right["metric_code"]]
            label = text[start + match.end() : end].removeprefix(right["org_name"])
            label = label.removeprefix("的").removesuffix("为").strip()
            base = metric.get("base_name") or right["metric_name"]
            if label in ("", right["metric_name"], base) or (
                base.endswith(label) and text[: tokens[0].start()].endswith(label)
            ):
                return text[: start + match.start("op")] + order + text[start + match.end() :]
        return text

    # 从后往前局部替换，引用位置不变。先升后降等结论须与整段轨迹相符。
    for i in range(len(tokens) - 1, 0, -1):
        start, end = tokens[i - 1].end(), tokens[i].start()
        link = text[start:end]
        match = _CHANGE_TO.search(link)
        if match:
            op = match["op"]
            sign = _SIGNS.get(op, 1 if op in "升涨增" else -1)
            if sign != moves[i - 1]:
                verb = {-1: "降至", 0: "持平于", 1: "升至"}[moves[i - 1]]
                text = text[: start + match.start()] + verb + text[end:]
    claim = _PATH.search(text)
    if claim:
        path = [v for i, v in enumerate(moves) if not i or v != moves[i - 1]]
        if path in ([1, -1], [-1, 1]):
            shape = "先升后降" if path[0] > 0 else "先降后升"
        elif len(path) == 1:
            shape = "所列时点" + {-1: "依次下降", 0: "持平", 1: "依次上升"}[path[0]]
        else:
            shape = "所列时点有波动"
        text = text[: claim.start("path")] + shape + text[claim.end("path") :]
    return text


def comparison_conclusion(
    text: str, prior: set[str], atoms: dict, metrics: dict, observations: list[dict]
) -> tuple[str, str]:
    """核对可比原值或正式变动，第二项是重排时可保留的直接结论。"""
    if observations:
        return _observation_claim(text, observations, metrics), ""
    match = _RELATION.search(text)
    # 余额等背景值不提供变动方向，结论之后的引用也不能给它补证。
    tokens = list(REFERENCE_TOKEN.finditer(text, 0, match.start() if match else len(text)))
    if not match:
        if len(tokens) != 2 or text.rstrip().endswith(("？", "?")):
            return text, ""
        # 直接高低比较缺少两笔可比原值，交由调用方按带日期的原值分别展示。
        if all(t[2] in {None, "signed"} for t in tokens) and _ORDER.match(
            text[tokens[0].end() : tokens[1].start()]
        ):
            return "", ""
        if not all(t[2] == "direction" for t in tokens) or not text[tokens[-1].end() :].strip(
            "，,。； \n"
        ):
            return text, ""
    preceding = {token[1] for token in tokens}
    if len(preceding) == len(prior) == 1:
        preceding.update(prior)
    candidates = []
    for ref in preceding or prior:
        fact = atoms[ref]
        if fact["type"] == "fact" and fact.get("value") is not None:
            comparison = analysis_comparison(fact, metrics[fact["metric_code"]])
            if comparison:
                candidates.append((fact, comparison))
    if len(candidates) != 2:
        return text, ""
    (left, left_basis), (right, right_basis) = candidates
    same_metric = left["metric_code"] == right["metric_code"]
    same_org = left["org_code"] == right["org_code"]
    if (
        left_basis != right_basis
        or left["date"] != right["date"]
        or left.get("base_date") != right.get("base_date")
        or not (same_metric ^ same_org)  # 只允许改变主体或指标之一。
    ):
        if not match:
            return text, ""
        head = text[: match.start()]
        tail = text[match.end() :]
        return (head + tail if head else tail.lstrip("，,。；")), ""
    a, b = (Decimal(str(item["value"])).compare(0) for item in (left, right))
    relation = "一致" if a == b else "相反" if a and b else "不同"
    if not match:
        # 方向占位符按事实投影时只复原这个可证关系，不把草稿中的因果猜测一并放行。
        return text, "两项变动方向" + relation + "。"
    if sign := match["sign"]:
        if a == b == _SIGNS[sign]:
            return text, match["clause"] + "。"
        verified = "变动方向" + relation
        return text[: match.start("clause")] + verified + text[match.end() :], verified + "。"
    if (match["relation"] in ("一致", "相同") and a == b) or (
        match["relation"] == "不同" and a != b
    ):
        relation = match["relation"]
    return (
        text[: match.start("relation")] + relation + text[match.end() :],
        match["clause"].removesuffix(match["relation"]) + relation + "。",
    )


def paired_change_clause(
    draft: str,
    facts: dict[str, dict],
    metrics: dict[str, dict],
) -> tuple[str, str, str] | None:
    """只提取两个紧邻的完整量值短句，不能连带放行前因、后果或其他手写数字。"""
    previous = None
    for part in re.split(r"([，,。；\n])", draft):
        if part in {"，", ","}:
            continue
        clause = part.strip().replace("**", "")
        token = REFERENCE_TOKEN.search(clause)
        fact = facts.get(token[1]) if token else None
        if not token or not fact or token[2] not in (None, "change"):
            previous = None
            continue
        metric = metrics[fact["metric_code"]]
        period = analysis_comparison(fact, metric)
        prefix = clause[: token.start()].rstrip()
        sign = _SIGN.search(prefix)
        value = Decimal(fact["value"])
        if (
            not period
            or period[1] != "difference"
            or not value
            or (sign and not same_direction(sign[0], value))
        ):
            previous = None
            continue
        # 只允许本引用自己的完整名称、目录别名及对应比较期间。
        label = (prefix[: sign.start()] if sign else prefix).lstrip("但而")
        names = {metric["name"], metric.get("base_name"), *(metric.get("aliases") or [])}
        basis = next((p for p in _PERIODS if label.endswith(p)), None)
        if (basis and _PERIODS[basis] != period[0]) or not (
            label in names or (basis and label.removesuffix(basis) in names)
        ):
            previous = None
            continue
        tail = clause[token.end() :].strip()
        # 表内列出精确金额，紧接的分析只保留经原值核实的比较措辞。
        subject = prefix[: sign.start()] if sign else prefix
        bound = subject + "{{" + token[1] + "|direction}}"
        if previous and tail in {"更多", "更少"}:
            other, prior, text = previous
            if prior.compare(0) == value.compare(0) and value.copy_abs().compare(
                prior.copy_abs()
            ) == (1 if tail == "更多" else -1):
                return other, token[1], text + "，" + bound + "得" + tail + "。"
        previous = None if tail else (token[1], value, bound)
    return None
