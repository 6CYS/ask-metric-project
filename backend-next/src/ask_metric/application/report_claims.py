"""正文中有明确边界的量值与坐标。未签发的数字不从其他段落借证。"""

import re
from calendar import monthrange
from collections.abc import Callable
from datetime import date
from decimal import Decimal
from typing import Literal

from pydantic import BaseModel, ConfigDict, Field

from ask_metric.application.analysis_report_view import expanded_report_refs
from ask_metric.application.report_quantities import (
    MONEY_LITERAL_UNIT,
    QUANTITY_PATTERN,
    QUANTITY_UNIT_PATTERN,
    RANK_AMOUNT_FIELDS,
    amount_in_yuan,
    parse_quantity,
)
from ask_metric.application.verified_findings import (
    PERIODS,
    analysis_comparison,
    comparison_relation,
)
from ask_metric.core.errors import ApplicationError
from ask_metric.domain.value_presentation import MONEY_UNIT_SCALES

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
# 跨单位、百分数及中文小数都要有来源。万和亿只作数量级，不能把“100万元”截为汉字金额。
_CN_DIGITS = "零〇一二两三四五六七八九十百千壹贰叁肆伍陆柒捌玖拾佰仟"
_CN_NUMBER = rf"[{_CN_DIGITS}半][{_CN_DIGITS}万亿点]*"
_CN_QUANTITY = re.compile(
    rf"(?:百分之{_CN_NUMBER}|{_CN_NUMBER}\s*(?:{MONEY_LITERAL_UNIT}|个百分点|倍|[%％])"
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


def unverified_measurement_period(metric: dict) -> bool:
    """目录介绍是说明文字，不能把其中一个词当作已核定的累计起点。"""
    return (
        metric.get("semantic_status") == "catalog_only"
        and metric.get("value_basis") == "当日数"
        and not metric.get("quantity_kind")
        and not metric.get("frequency")
    )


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
        if period and (not comparison or _PERIODS[period] != comparison[0]):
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
    relation: Literal["lt", "eq", "gt", "same", "opposite"]

    def relations(
        self,
        facts: dict[str, dict],
        metrics: dict,
        presentations: dict,
        pairs: set[frozenset[str]],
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
            self.measure == "magnitude"
            and basis
            and other
            and basis[0] != other[0]
            and basis[1] == other[1] == "difference"
            and left["org_code"] == right["org_code"]
            and left["date"] == right["date"]
            and a.get("source_metric_code")
            and a["source_metric_code"] == b.get("source_metric_code")
            and a.get("base_name")
            and a["base_name"] == b.get("base_name")
        )
        if a.get("frequency") != b.get("frequency"):
            return []
        if not across_periods and (
            basis != other or left.get("base_date") != right.get("base_date")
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
        relations = [comparison_relation(x, y)]
        if self.measure in ("change", "rate"):
            if x.compare(0) == y.compare(0):
                relations.append("same")
            elif x.compare(0) * y.compare(0) == -1:
                relations.append("opposite")
        return relations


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
    return not re.search(r"\d", plain)


class ModelInterpretation(BaseModel):
    """模型的业务解读独立于数值展示，不能为未查询的指标提供依据。"""

    model_config = ConfigDict(extra="forbid")
    text: str = Field(min_length=1, max_length=1000)
    evidence_refs: list[str] = Field(min_length=1, max_length=20)
    comparisons: list[NumericComparison] = Field(default_factory=list, max_length=20)


def comparison_origins(
    sources: list[dict], metrics: dict, scoped_facts: set[str], selected: set[str]
) -> dict[str, str]:
    """表列原值、解读给出变动时，只接受同一回执上与该原值正式关联的比较项。"""
    origins = {}
    for source in sources:
        facts = [f for f in source["evidence_items"] if f["ref"] in scoped_facts]
        anchors = {
            (f["org_code"], f["date"], f["metric_code"]): f["ref"]
            for f in facts if f["ref"] in selected
        }
        for fact in facts:
            ref = fact["ref"]
            if ref in selected:
                continue
            metric = metrics[fact["metric_code"]]
            code = metric.get("source_metric_code")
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
    comparison_parents: dict[str, str],
    scoped_facts: set[str],
    calculation_refs: set[str],
    diagnostic: bool,
    attribution_scope: set[tuple[str, str]],
    pairs: set[frozenset[str]],
    revision_notes: list[dict[str, str]],
) -> tuple[dict[int, ModelInterpretation], dict[int, str], dict[str, dict[str, list[str]]]]:
    """解读只消费已选事实。逐段反馈缺失依据，不根据措辞替作者推断结论。"""
    interpretations: dict[int, ModelInterpretation] = {}
    interpretation_issues: dict[int, str] = {}
    comparison_feedback: dict[str, dict[str, list[str]]] = {}
    for index, insight in enumerate(notes, 1):
        text = insight.text.strip()
        # 段中明写的占位符本身也是引用。只合并已由本轮事实正文独立选中的值。
        refs = dict.fromkeys(insight.evidence_refs)
        refs.update(dict.fromkeys(
            m[1] for m in REFERENCE_TOKEN.finditer(text) if m[1] in available_links
        ))
        links = set(refs)
        if not links.difference(comparison_parents) <= available_links or len(links) > 20:
            interpretation_issues[index] = "reference"
            revision(revision_notes, text, "", "解读缺少本轮正文的可用事实引用")
            continue
        inputs = expanded_report_refs(atoms, links) - calculation_refs
        if not inputs or not inputs <= scoped_facts:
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
        for number, check in enumerate(insight.comparisons, 1):
            allowed = (check.relations(operands, metrics, presentations, pairs)
                       if set(check.input_refs) <= links else [])
            if check.relation not in allowed:
                mismatches[str(number)] = allowed
        if mismatches:
            comparison_feedback[str(index)] = mismatches
            interpretation_issues[index] = "comparison"
            revision(revision_notes, text, "", "比较操作数、原值关系或口径不符")
            continue
        if len(coordinates) > 1:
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
        dates = {day for _, day in coordinates}
        # 独立判断以解读项为边界。不能删掉一个数字后，按标点把依赖它的推论重新接回原文。
        if not numeric_text_supported(text, dates) or any(
            m[1] not in links for m in REFERENCE_TOKEN.finditer(text)
        ):
            interpretation_issues[index] = "number"
            revision(revision_notes, text, "", "解读中的日期、数值或引用缺少本段依据")
            continue
        insight = insight.model_copy(update={"text": text, "evidence_refs": list(refs)})
        if insight not in interpretations.values():
            interpretations[index] = insight
    return interpretations, interpretation_issues, comparison_feedback
