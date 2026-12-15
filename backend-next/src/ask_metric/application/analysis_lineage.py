"""从本轮已核验的正式差额及下钻关系编排归因图。"""

from collections.abc import Collection
from dataclasses import dataclass
from datetime import date
from decimal import ROUND_HALF_UP, Decimal, localcontext

from ask_metric.application.analysis_report_view import NarrativeParagraph
from ask_metric.application.business_overview import month_end
from ask_metric.application.metric_semantics import GROWTH_RATE_PERIODS, MetricSemantics
from ask_metric.application.report_claims import REFERENCE_TOKEN, paired_change_clause
from ask_metric.application.verified_findings import (
    PERIODS,
    analysis_comparison,
    comparison_direction,
)
from ask_metric.domain.value_formatting import ValueFormat, format_value
from ask_metric.domain.value_presentation import MONEY_UNIT_SCALES


def formal_comparison_baseline(day: date, period: str, topic: bool) -> date | None:
    if period == "ytd":
        return date(day.year - 1, 12, 31)
    # 领域正式差额沿用经营概览的上月末及上年同期口径。其他目录仅在完整月末核对。
    if not topic and day != month_end(day):
        return None
    if period == "mom":
        return month_end(day, -1)
    if period == "yoy":
        prior_end = month_end(day, -12)
        return (prior_end if day == month_end(day)
                else prior_end.replace(day=min(day.day, prior_end.day)))
    return None


def _base_code(semantics: MetricSemantics, difference: dict) -> str | None:
    identity = difference.get("source_metric_code") or "", difference.get("base_name") or ""
    bases = semantics.source_bases.get(identity, [])
    return bases[0] if len(bases) == 1 else None


def _can_show_change(metric: dict) -> bool:
    unit = metric.get("unit")
    raw = not unit and metric.get("value_policy") == "source_raw_v1"
    return (metric.get("quantity_kind") not in {"ratio", "ranking"}
            and not (metric.get("source_value_encoding") or metric.get("value_encoding"))
            and (unit in MONEY_UNIT_SCALES or raw))


def _unexplained_change(total_direction: str, observed_directions: set[str]) -> str:
    if observed_directions and total_direction != "持平" and total_direction not in observed_directions:
        return f"已查分项的变动无法解释总额为何{total_direction}。"
    return ""


def _change_amount(fact: dict, metric: dict, presentations: dict) -> Decimal | None:
    unit = metric.get("unit")
    if unit in MONEY_UNIT_SCALES:
        return _yuan(fact, unit)
    # 只用指标定义或已核验的未舍入金额。展示文本和未明单位的原值不能比较大小。
    amount = presentations.get(fact["ref"], {})
    if (amount.get("verified_amount") is True and amount.get("kind") == "money"
            and amount.get("unit") in MONEY_UNIT_SCALES):
        return _yuan(amount, amount["unit"])
    return None


def _leading_child(parent: str, children: Collection[str], amounts: dict[str, Decimal]) -> str | None:
    if len(children) < 2 or parent not in amounts or not all(code in amounts for code in children):
        return None
    total = amounts[parent]
    first, second = sorted(children, key=amounts.__getitem__, reverse=total > 0)[:2]
    if amounts[first] == amounts[second]:
        return None
    return first if (total > 0 and amounts[first] > 0 or total < 0 and amounts[first] < 0) else None


@dataclass(frozen=True)
class ClassifiedChange:
    parent_code: str
    parent_name: str
    direction: str
    children: tuple[tuple[str, str, str], ...]
    leader: str | None

    def describe(self, periods: list[str]) -> str:
        movements: dict[str, list[str]] = {}
        names = {}
        for code, name, direction in self.children:
            movements.setdefault(direction, []).append(name)
            names[code] = name
        details = []
        if self.leader and len(movements) == 1:
            label = "增量最大" if self.direction == "增加" else "减少金额最大"
            details.append(names[self.leader] + label)
            others = [name for code, name, _ in self.children if code != self.leader]
            details.append("、".join(others) + ("也" if len(others) == 1 else "均") + self.direction)
        else:
            for direction in sorted(movements, key=lambda change: change != self.direction):
                group = movements[direction]
                qualifier = "均" if len(group) > 1 else ("也" if direction == self.direction else "则")
                details.append("、".join(group) + qualifier + direction)
            if self.leader:
                label = "增量最大" if self.direction == "增加" else "减少金额最大"
                details.append("其中" + names[self.leader] + label)
        bases = "、".join(periods) + ("均" if len(periods) > 1 else "")
        return (f"{self.parent_name}{bases}{self.direction}。从已查分项看，" + "，".join(details) + "。"
                + _unexplained_change(self.direction, set(movements)))


def classified_change_note(
    semantics: MetricSemantics, facts: list[dict], metrics: dict[str, dict],
    presentations: dict | None = None,
) -> tuple[ClassifiedChange, set[str]] | None:
    """仅概括同一比较下实际引用的直接分项；分类关系不能证明金额构成。"""
    scopes = {(a["org_code"], a["date"], metrics[a["metric_code"]]["value_basis"]) for a in facts}
    if len(facts) < 2 or len(scopes) != 1:
        return None
    by_base = {}
    for fact in facts:
        metric = metrics[fact["metric_code"]]
        base = _base_code(semantics, metric)
        if base and _can_show_change(metric) and _can_show_change(semantics.descriptor(base)):
            if base in by_base:
                return None
            by_base[base] = fact
    if len(by_base) < 2:
        return None
    groups: dict[str, set[str]] = {}
    comparable_groups = []
    for relation in semantics.discovery_relations():
        parent = relation["parent"]
        if parent not in by_base or relation.get("kind", "classification") not in {"classification", "composition"}:
            continue
        children = by_base.keys() & (set(relation["children"]) - {parent})
        if children:
            groups.setdefault(parent, set()).update(children)
            # 宽泛的导航关系允许描述方向；比较大小须有同一专题拆分或已审核的分组。
            if relation.get("origin") == "topic" or relation.get("status") == "approved":
                comparable_groups.append(children)
    if len(groups) != 1:
        return None
    parent, children = next(iter(groups.items()))
    total = by_base[parent]
    total_metric = metrics[total["metric_code"]]
    total_direction = comparison_direction(Decimal(str(total["value"])))
    movements = []
    amounts = {}
    refs = {total["ref"]}
    for code, fact in by_base.items():
        if code != parent and code not in children:
            continue
        metric = metrics[fact["metric_code"]]
        amount = _change_amount(fact, metric, presentations or {})
        if amount is not None:
            amounts[code] = amount
        if code != parent:
            name = metric["base_name"]
            direction = comparison_direction(Decimal(str(fact["value"])))
            movements.append((code, name, direction))
            refs.add(fact["ref"])
    leader = _leading_child(parent, children, amounts) if children in comparable_groups else None
    return ClassifiedChange(parent, total_metric["base_name"], total_direction,
                            tuple(sorted(movements)), leader), refs


def _display(atom, descriptor, unit, presentations, *, signed: bool) -> str:
    formatted = presentations.get(atom["ref"])
    if formatted is None:
        spec = ValueFormat(ref=atom["ref"], kind="money" if unit else "raw")
        formatted = format_value(atom, descriptor, spec, user_display=True)
    assert formatted is not None  # 图节点已限定为含有限数值的事实。
    sign = "+" if signed and Decimal(atom["value"]) > 0 else ""
    return f'{sign}{formatted["display"]}' + ("（原值）" if formatted["kind"] == "raw" else "")


def _yuan(atom: dict, unit: str) -> Decimal:
    amount = Decimal(atom["value"])
    with localcontext() as context:
        context.prec = max(60, len(amount.as_tuple().digits) + 12)
        return amount * MONEY_UNIT_SCALES[unit]


def _percent(value: Decimal) -> str:
    quantum = Decimal("0.01")
    if not value:
        return "0.00"
    if abs(value) < quantum:
        quantum = Decimal(1).scaleb(value.adjusted() - 1)
    return format(value.quantize(quantum, rounding=ROUND_HALF_UP), "f")


def _contributions(
    proof: dict[str, tuple[Decimal, Decimal, Decimal]],
    parent: str, components: frozenset[str],
) -> tuple[dict[str, str], str]:
    codes = [parent, *components]
    if any(code not in proof for code in codes):
        return {}, ""
    with localcontext() as context:
        # 同时覆盖金额的整数位与小数位，核对使用源精度，最后才舍入展示的占比。
        values = [value for code in codes for value in proof[code]]
        context.prec = max(60, max(value.adjusted() for value in values)
                           - min(int(value.as_tuple().exponent) for value in values) + 12)
        for code in codes:
            current, prior, difference = proof[code]
            if current - prior != difference:
                return {}, ""
        total = proof[parent][2]
        residual = total - sum(proof[code][2] for code in components)
        if residual:
            return {}, (
                f"总项变动减去已核定分项变动后，未解释差额为{residual:,f}元，暂不列贡献占比。"
            )
        if any(sum(proof[code][i] for code in components) != proof[parent][i] for i in (0, 1)):
            return {}, "两期余额未能分别对平，暂不列贡献占比。"
        if not total:
            return {}, ""
        return {code: _percent(proof[code][2] * 100 / total) for code in components}, ""


@dataclass
class LineageEvidence:
    graph: dict
    changes: dict[str, str]
    comparison_note: str
    org_code: str
    amounts: dict[str, Decimal]
    leading_child: str | None
    reconciliation: str = ""

    def paragraph(self, *, detail_only: bool = False) -> str:
        graph = self.graph
        parent = graph["parent"]

        def change(node: dict) -> str:
            return "{{" + self.changes[node["metric_code"]] + "|change}}"

        parts = []
        for node in graph["children"]:
            detail = node["metric_name"] + change(node)
            if "contribution_pct" in node:
                denominator = "净增量" if self.amounts[parent["metric_code"]] > 0 else "净减少额"
                detail += f'（占本期{denominator}的{node["contribution_pct"]}%）'
            parts.append(detail)
        scope = f'{graph["date"]}，{graph["org_name"]}的'
        main = f'{parent["metric_name"]}{graph["comparison"]}{change(parent)}。'
        details = main + "分项来看，" + "，".join(parts) + "。" + self.reconciliation
        return details if detail_only else scope + details + self.comparison_note


def compare_lineage_periods(items: list[LineageEvidence]) -> str:
    """同一组分项在不同基期的变动可直接比较，倍数的分母是另一分项的变动额。"""
    if len(items) < 2:
        return ""
    first = items[0]
    graph = first.graph
    children = {node["metric_code"]: node["metric_name"] for node in graph["children"]}
    parent = graph["parent"]["metric_code"]
    scope = (first.org_code, graph["date"], parent)
    periods: dict[str, tuple[str, str]] = {}
    for item in items:
        view = item.graph
        leader = item.leading_child
        if (leader is None or item.changes.keys() != first.changes.keys()
                or (item.org_code, view["date"], view["parent"]["metric_code"]) != scope):
            return ""
        direction = "增量" if item.amounts[leader] > 0 else "减少金额"
        periods[view["comparison"]] = (leader, direction)
    if len(periods) != len(items):
        return ""
    opening = f'截至{graph["date"]}，在{graph["org_name"]}{graph["parent"]["metric_name"]}的已查分项中，'
    if len(set(periods.values())) > 1:
        return opening + "，".join(
            f"{basis}是{children[code]}{direction}最大" for basis, (code, direction) in periods.items()
        ) + "。"
    leader, direction = next(iter(periods.values()))
    conclusion = f"{children[leader]}在各比较期间的{direction}均最大。"
    if len(children) != 2:
        return opening + conclusion
    other = next(code for code in children if code != leader)
    ratios = {}
    for item in items:
        left, right = item.amounts[leader], item.amounts[other]
        if not right or (left > 0) != (right > 0):
            return opening + conclusion
        ratio = abs(left / right)
        ratios[item.graph["comparison"]] = format(ratio, ".1f").removesuffix(".0")
    # 两个分项同向且跨期差距可见时才展示倍数；分母始终是另一分项的变动额。
    if len(set(ratios.values())) == 1:
        return opening + conclusion
    comparisons = "，".join(f"{basis}约{value}倍" for basis, value in ratios.items())
    return (opening + f'{children[leader]}的{direction}在各比较期间均高于{children[other]}的{direction}。'
            f'两者的{direction}之比，{comparisons}。')


def report_lineage_evidence(
    semantics: MetricSemantics, sources: list[dict], parent_ref: str,
    *, reference_sources: list[dict] | None = None, presentations: dict | None = None,
    include_same_scope_children: bool = False,
) -> LineageEvidence | None:
    """主查询确定归因目标；显式归因可使用同轮补查的直接分项差额。"""
    presentations = presentations or {}
    facts = [atom for source in sources for atom in source["evidence_items"]
             if atom["type"] == "fact" and atom.get("value") is not None]
    anchor = next((atom for atom in facts if atom["ref"] == parent_ref), None)
    if not anchor:
        return None
    metrics = {item["code"]: item for source in sources for item in source["metric_descriptors"]}
    metric = metrics[anchor["metric_code"]]
    basis = metric.get("value_basis")
    parent = _base_code(semantics, metric)
    if basis not in PERIODS.values() or parent is None:
        return None
    relations = [r for r in semantics.discovery_relations()
                 if r["parent"] == parent and r.get("kind", "classification") != "ratio"]
    children = list(dict.fromkeys(child for r in relations for child in r["children"]))
    if not children:
        return None
    # 同一正式基础指标和比较口径只有唯一目录绑定才可取数。快照、增幅不会混入。
    bindings = {
        item["base_metric_code"]: item for item in semantics.bind_comparisons(
            [parent, *children], allow_raw_observations=True,
        )
        if item["value_basis"] == basis and _base_code(semantics, item) == item["base_metric_code"]
    }
    if bindings.get(parent, {}).get("code") != metric["code"]:
        return None
    actual_date = anchor["date"]
    facts_by_key = {(atom["metric_code"], atom["date"]): atom
                    for atom in facts if atom["org_code"] == anchor["org_code"]}
    if include_same_scope_children:
        scope_id = next((source.get("scope_id") for source in sources
                         if any(atom["ref"] == parent_ref for atom in source["evidence_items"])), None)
        child_changes = {bindings[child]["code"] for child in children if child != parent and child in bindings}
        for source in reference_sources or []:
            if not scope_id or source.get("scope_id") != scope_id:
                continue
            for fact in source["evidence_items"]:
                if (fact["type"] == "fact" and fact.get("value") is not None
                        and fact["org_code"] == anchor["org_code"] and fact["date"] == actual_date
                        and fact["metric_code"] in child_changes):
                    facts_by_key.setdefault((fact["metric_code"], actual_date), fact)
    base_metrics = {code: semantics.descriptor(code) for code, item in bindings.items()
                    if (item["code"], actual_date) in facts_by_key and _can_show_change(item)}
    candidates = [code for code, base in base_metrics.items() if _can_show_change(base)]
    if parent not in candidates or len(candidates) < 2:
        return None
    composition_groups = {
        frozenset(r["children"]) for r in relations if r.get("kind") == "composition"
        and r.get("status") == "approved" and r.get("usage") != "navigation_only"
    }
    period = bindings[parent]["comparison_period"]
    baseline = formal_comparison_baseline(
        date.fromisoformat(actual_date), period, bool(metric.get("analysis_hint"))
    )
    # 已授权的背景余额只参与两期核对，不扩展本轮展示的指标或余额。
    history_balances = {}
    prior_date = baseline.isoformat() if baseline else None
    if baseline and composition_groups:
        for source in reference_sources or []:
            for fact in source["evidence_items"]:
                if (fact["type"] == "fact" and fact.get("value") is not None
                        and fact["org_code"] == anchor["org_code"]
                        and fact["date"] in (actual_date, prior_date)
                        and fact["metric_code"] in base_metrics):
                    history_balances[(fact["metric_code"], fact["date"])] = fact
    nodes = {}
    proof = {}
    changes = {}
    amounts = {}
    for code in candidates:
        base_metric, binding = base_metrics[code], bindings[code]
        difference = facts_by_key[binding["code"], actual_date]
        change_unit, base_unit = binding.get("unit"), base_metric.get("unit")
        changes[code] = difference["ref"]
        amount = _change_amount(difference, binding, presentations)
        if amount is not None:
            amounts[code] = amount
        node = {"metric_code": code,
                "metric_name": base_metric.get("base_name") or base_metric["name"],
                "change_raw": str(difference["value"]),
                "change_display": _display(difference, binding, change_unit, presentations,
                                           signed=True)}
        nodes[code] = node
        current = facts_by_key.get((code, actual_date))
        if current:
            node["balance_display"] = _display(current, base_metric, base_unit, presentations,
                                               signed=False)
        current = current or history_balances.get((code, actual_date))
        prior = facts_by_key.get((code, prior_date)) or history_balances.get((code, prior_date))
        if (composition_groups and current and prior and base_unit in MONEY_UNIT_SCALES
                and change_unit in MONEY_UNIT_SCALES):
            proof[code] = (_yuan(current, base_unit), _yuan(prior, base_unit),
                           _yuan(difference, change_unit))
    reconciliation = ""
    if len(composition_groups) == 1:
        components = next(iter(composition_groups))
        percentages, reconciliation = _contributions(proof, parent, components)
        for code, percent in percentages.items():
            nodes[code]["contribution_pct"] = percent
    graph = {
        "org_name": anchor["org_name"], "date": actual_date, "comparison": basis,
        "parent": nodes[parent], "children": [nodes[code] for code in children if code in nodes],
    }
    comparison_note = _unexplained_change(
        comparison_direction(Decimal(graph["parent"]["change_raw"])),
        {comparison_direction(Decimal(child["change_raw"])) for child in graph["children"]},
    )
    compared = [code for code in candidates if code != parent]
    leading_child = _leading_child(parent, compared, amounts)
    if leading_child:
        label = "增量最大" if amounts[parent] > 0 else "减少金额最大"
        comparison_note = f'已查分项中，{nodes[leading_child]["metric_name"]}{label}'
        opposite = [nodes[code]["metric_name"] for code in compared
                    if amounts[code] and (amounts[code] > 0) != (amounts[parent] > 0)]
        if opposite:
            direction = "减少" if amounts[parent] > 0 else "增加"
            comparison_note += f'，{"、".join(opposite)}则逆向{direction}'
        comparison_note += "。"
    return LineageEvidence(
        graph, changes, comparison_note, anchor["org_code"], amounts, leading_child, reconciliation,
    )


def build_report_lineage(
    semantics: MetricSemantics, sources: list[dict], parent_ref: str,
    *, reference_sources: list[dict] | None = None, presentations: dict | None = None,
    include_same_scope_children: bool = False,
) -> dict | None:
    evidence = report_lineage_evidence(
        semantics, sources, parent_ref, reference_sources=reference_sources,
        presentations=presentations, include_same_scope_children=include_same_scope_children,
    )
    return evidence.graph if evidence else None


def comparison_anchors(sources: list[dict]) -> list[dict]:
    """比较目标来自已授权的执行步骤，不能要求正文再展示一次当期值。"""
    anchors: list[dict] = []
    for source in sources:
        bindings = {ref for step in source["plan"]["steps"] if step["method"] == "compare"
                    for ref in step["metric_refs"]}
        codes = {m["code"] for m in source["metric_descriptors"] if m["binding_ref"] in bindings}
        anchors.extend(fact for fact in source["evidence_items"]
                       if fact["type"] == "fact" and fact.get("metric_code") in codes)
    return anchors


def _amount_unit(fact: dict, metrics: dict, presentations: dict) -> tuple | None:
    shown = presentations.get(fact["ref"], {})
    original = fact.get("unit")
    if (shown.get("verified_amount") and original in MONEY_UNIT_SCALES
            and original == metrics[fact["metric_code"]].get("unit")):
        return original, shown.get("unit")
    return None


def ordered_changes(
    first: dict, second: dict, metrics: dict, presentations: dict,
) -> tuple[dict, dict] | None:
    """比较同口径的正式增减额，不从舍入展示值或增幅推导。"""
    left, right = (metrics[f["metric_code"]] for f in (first, second))
    period = analysis_comparison(first, left)
    unit = _amount_unit(first, metrics, presentations)
    if (not period or period[1] != "difference" or period != analysis_comparison(second, right)
            or not first.get("org_code") or not first.get("date")
            or any(m.get("value_basis") != PERIODS[period[0]] for m in (left, right))
            or not unit or unit != _amount_unit(second, metrics, presentations)
            or any(first.get(k) != second.get(k) for k in ("org_code", "date", "base_date"))
            or left.get("frequency") != right.get("frequency")
            or not left.get("base_name") or not right.get("base_name")
            or left["base_name"] == right["base_name"]):
        return None
    a, b = (Decimal(f["value"]) for f in (first, second))
    if a == b or comparison_direction(a) != comparison_direction(b):
        return None
    return (first, second) if a.copy_abs() > b.copy_abs() else (second, first)


def _spread_matches_change(larger: dict, smaller: dict, observed: dict) -> bool:
    """同口径分项仅核对金额差距，不由数值吻合推断构成公式或因果。"""
    with localcontext() as ctx:
        ctx.prec = 64
        high, low, total = (
            _yuan(f, f["unit"]).copy_abs() for f in (larger, smaller, observed)
        )
        cent = Decimal("0.01")
        gap = (high - low).quantize(cent, rounding=ROUND_HALF_UP)
        return bool(gap and gap == total.quantize(cent, rounding=ROUND_HALF_UP))


def change_subject(metric: dict, period: str) -> str:
    """只有同一期间的正式别名可用作正文简称，保持基础指标的完整限定语。"""
    name = str(metric["base_name"])
    short = name.removesuffix("金额")
    title = {"yoy": "同比", "mom": "环比"}.get(period)
    return short if short and title and short + title in (metric.get("aliases") or []) else name


def _observation_pair(
    semantics: MetricSemantics, comparable: set[tuple], parent: tuple, *, nested: bool = False,
) -> tuple[tuple[tuple, ...], tuple | None]:
    """只在主项下钻路径中取唯一完整的两项同级对照。导航可经过未取值的中间项。"""
    codes = {}
    for key in comparable:
        bases = semantics.source_bases.get(key, [])
        if len(bases) == 1:
            codes[bases[0]] = key
    if parent not in codes.values():
        return (), None
    branches: dict[str, set[str]] = {}
    for relation in semantics.discovery_relations():
        # 可按正式构成关系对账的主项仍由原血缘路径处理。
        if (nested and codes.get(relation["parent"]) == parent
                and relation.get("kind") == "composition" and relation.get("status") == "approved"
                and relation.get("usage") != "navigation_only"):
            return (), None
        if relation.get("kind", "classification") in {"classification", "composition"}:
            branches.setdefault(relation["parent"], set()).update(relation["children"])

    pending = [code for code, key in codes.items() if key == parent]
    visited: set[str] = set()
    pairs = []
    while pending:
        code = pending.pop()
        if code in visited:
            continue
        visited.add(code)
        children = branches.get(code, set())
        pending.extend(children - visited)
        if (code in codes and (not nested or codes[code] != parent)
                and len(children) == 2 and code not in children
                and all(c in codes and codes[c] != parent for c in children)):
            pairs.append((tuple(sorted(codes[c] for c in children)), codes[code]))
    return pairs[0] if len(pairs) == 1 else ((), None)


def formal_rate_period(fact: dict, metric: dict, shown: dict) -> str | None:
    """正式增幅有独立的目录口径。原值、百分点或矛盾的角色不能作变动率。"""
    if (shown.get("kind") != "ratio" or shown.get("unit") != "%"
            or shown.get("encoding_unconfirmed")):
        return None
    basis = GROWTH_RATE_PERIODS.get(metric.get("value_basis", ""))
    comparison = analysis_comparison(fact, metric)
    if comparison:
        if comparison[1] != "rate" or basis and comparison[0] != basis:
            return None
        return str(comparison[0])
    return basis


_PERIOD_TITLES = {"yoy": "同比", "mom": "环比", "ytd": "年初以来"}


def _change_table(focus: list[tuple], changes: dict, rates: dict) -> str:
    """增幅和增量各自对齐。没有签发的格子不能按零值补全。"""
    columns = [
        (title + label, group, mode)
        for p, title in _PERIOD_TITLES.items() if p in changes
        for label, group, mode in (
            ("变动", changes[p], "change"), ("变动率", rates.get(p, {}), "signed")
        )
        if any(k in group for k in focus)
    ]
    lines = ["| 指标 | " + " | ".join(label for label, _, _ in columns) + " |",
             "|---|" + "---:|" * len(columns)]
    for key in focus:
        if any(c in key[1] for c in "|\r\n{}"):
            return ""
        cells = [
            "{{" + group[key]["ref"] + "|" + mode + "}}" if key in group else "—"
            for _, group, mode in columns
        ]
        lines.append("| " + key[1] + " | " + " | ".join(cells) + " |")
    return "\n".join(lines)


def peer_change_summary(
    facts: list[dict], metrics: dict, presentations: dict, labels: dict[str, str],
) -> list[NarrativeParagraph]:
    """多指标比较被手写差额或重复引用破坏时，按指标横比，避免在同一家机构内跨指标比大小。"""
    if len(labels) != 2:
        return []
    levels: dict[tuple, dict] = {}
    changes: dict[tuple, dict] = {}
    coordinates = set()
    periods = set()
    for fact in facts:
        if fact["type"] != "fact" or fact.get("value") is None:
            return []
        metric = metrics[fact["metric_code"]]
        unit = _amount_unit(fact, metrics, presentations)
        family = metric.get("source_metric_code"), metric.get("base_name")
        if not unit or not all(family) or not fact.get("date"):
            return []
        coordinates.add((fact["date"], unit, metric.get("frequency")))
        comparison = analysis_comparison(fact, metric)
        if not comparison and metric.get("value_basis") == "当日数":
            row = levels.setdefault(family, {})
        elif (comparison and comparison[1] == "difference"
              and metric.get("value_basis") == PERIODS[comparison[0]]):
            periods.add((comparison[0], fact.get("base_date")))
            row = changes.setdefault(family, {})
        else:
            return []
        if fact["org_code"] in row:
            return []
        row[fact["org_code"]] = fact
    names = [*labels.values(), *(key[1] for key in levels)]
    if (len(levels) < 2 or len(coordinates) != 1 or len(periods) != 1
            or levels.keys() != changes.keys()
            or len({k[1] for k in levels}) != len(levels)
            or any(c in name for name in names for c in "|{}\r\n")):
        return []
    left, right = labels
    basis = _PERIOD_TITLES[next(iter(periods))[0]]
    lines = [f"| 指标 | {labels[left]} | {labels[right]} |", "|---|---:|---:|"]
    findings = []
    for group, mode in ((levels, "signed"), (changes, "change")):
        comparisons: dict[str, list[str]] = {}
        for key, row in group.items():
            if row.keys() != labels.keys() or row[left]["metric_code"] != row[right]["metric_code"]:
                return []
            a, b = (Decimal(str(row[o]["value"])) for o in labels)
            title = key[1]
            if group is levels:
                more, less = (left, right) if a > b else (right, left)
                claim = ("两家的{}相同" if a == b
                         else labels[more] + "的{}高于" + labels[less])
            elif a == b:
                claim = "两家的{}变动额相同"
            elif a.compare(0) == b.compare(0):
                leader = left if a.copy_abs() > b.copy_abs() else right
                claim = labels[leader] + "的{}" + comparison_direction(a) + "更多"
            else:
                claim = ("{}方面，" + labels[left] + comparison_direction(a)
                         + "、" + labels[right] + comparison_direction(b))
            comparisons.setdefault(claim, []).append(title)
            cells = ["{{" + row[o]["ref"] + "|" + mode + "}}" for o in labels]
            label = title if group is levels else title + basis + "变动"
            lines.append(f"| {label} | {cells[0]} | {cells[1]} |")
        prefix = "" if group is levels else f"按{basis}变动额看，"
        claims = [claim.format("、".join(items)) for claim, items in comparisons.items()]
        findings.append(prefix + "，".join(claims) + "。")
    refs = [f["ref"] for f in facts]
    citations = "".join("{{" + ref + "|cite}}" for ref in refs)
    return [
        {"text": "".join(findings) + citations, "evidence_refs": refs},
        {"text": "\n".join(lines), "evidence_refs": refs},
        {"text": "以上比较的是金额变化，不能据此判断变动率的高低。" + citations,
         "evidence_refs": refs},
    ]


def supporting_changes(facts: list[dict], metrics: dict, presentations: dict) -> str:
    """主项未经选择或没有完整拆分关系时，补充的正式变动额仍可对照，不推定因果。"""
    if len(facts) < 3:
        return ""
    coordinates = {
        (f["org_code"], f["date"], metrics[f["metric_code"]].get("frequency"),
         _amount_unit(f, metrics, presentations)) for f in facts
    }
    if len(coordinates) != 1 or not next(iter(coordinates))[-1]:
        return ""
    changes: dict[str, dict[tuple, dict]] = {}
    rows: dict[str, tuple] = {}
    for fact in facts:
        metric = metrics[fact["metric_code"]]
        period = analysis_comparison(fact, metric)
        if not period or period[1] != "difference":
            return ""
        key = metric["source_metric_code"], metric["base_name"]
        group = changes.setdefault(period[0], {})
        if key in group or rows.setdefault(key[1], key) != key:
            return ""
        if group and next(iter(group.values())).get("base_date") != fact.get("base_date"):
            return ""
        group[key] = fact
    return _change_table(list(rows.values()), changes, {}) if len(rows) > 1 else ""


def period_observations(
    facts: list[dict], metrics: dict[str, dict], anchors: list[dict], presentations: dict,
    questions: set[str], *, semantics: MetricSemantics, draft: str,
    drill_facts: list[dict] | None = None,
) -> list[NarrativeParagraph]:
    """按本轮选中的指标族和正式期间核对草稿。下钻关系只选对照对象，不签发贡献。"""
    if not facts or len({(f.get("org_code"), f.get("date")) for f in facts}) != 1:
        return []

    def family(fact: dict) -> tuple:
        metric = metrics[fact["metric_code"]]
        return metric.get("source_metric_code"), metric.get("base_name")

    parents = {family(f) for f in anchors if f["type"] == "fact"
               and f["org_code"] == facts[0]["org_code"] and f["date"] == facts[0]["date"]}
    if len(parents) != 1 or not all(parent := next(iter(parents))):
        return []

    # 同一行只能来自一个指标族；基期原值、正式差额和增幅不能互相代替。
    changes: dict[str, dict[tuple, dict]] = {}
    rates: dict[str, dict[tuple, dict]] = {}
    balances: dict[tuple, dict] = {}
    for fact in facts:
        if fact["type"] != "fact" or fact.get("value") is None or not all(key := family(fact)):
            return []
        metric = metrics[fact["metric_code"]]
        basis = metric.get("value_basis") or ""
        period = analysis_comparison(fact, metric)
        if period and period[1] == "difference" and basis == PERIODS[period[0]]:
            group = changes.setdefault(period[0], {})
            if key in group:
                return []
            group[key] = fact
        elif basis == "当日数" and not period and key not in balances:
            balances[key] = fact
        else:
            basis_period = formal_rate_period(fact, metric, presentations.get(fact["ref"], {}))
            if not basis_period or key in rates.get(basis_period, {}):
                return []
            rates.setdefault(basis_period, {})[key] = fact

    titles = _PERIOD_TITLES
    periods = [p for p in titles if p in changes]
    if not periods or not rates.keys() <= changes.keys():
        return []
    if drill_facts is not None:
        # 逐层补查只补齐已引用的同级对照，不因取到更多值扩展指标或期间。
        main_refs = {g[parent]["ref"] for g in changes.values() if parent in g}
        if main_refs != {f["ref"] for f in anchors}:
            return []
        pair, owner = _observation_pair(
            semantics, set().union(*changes.values()), parent, nested=True,
        )
        if not pair:
            return []
        for period, group in changes.items():
            for key in pair:
                if key in group:
                    continue
                matches = [
                    f for f in drill_facts
                    if f["org_code"] == facts[0]["org_code"] and f["date"] == facts[0]["date"]
                    and family(f) == key
                    and metrics[f["metric_code"]].get("value_basis") == PERIODS[period]
                    and analysis_comparison(f, metrics[f["metric_code"]]) == (period, "difference")
                ]
                if len(matches) == 1:
                    candidate = matches[0]
                    main = group.get(parent)
                    if (main and candidate.get("base_date") == main.get("base_date")
                            and _amount_unit(candidate, metrics, presentations)
                            == _amount_unit(main, metrics, presentations)
                            and metrics[candidate["metric_code"]].get("frequency")
                            == metrics[main["metric_code"]].get("frequency")):
                        group[key] = candidate
    for period, group in changes.items():
        main = group.get(parent)
        period_rates = rates.get(period, {})
        if not main or not period_rates.keys() <= group.keys():
            return []
        for fact in [*group.values(), *period_rates.values()]:
            if (fact.get("base_date") != main.get("base_date")
                    or metrics[fact["metric_code"]].get("frequency")
                    != metrics[main["metric_code"]].get("frequency")):
                return []

    def token(fact: dict, mode: str = "change") -> str:
        return "{{" + str(fact["ref"]) + "|" + mode + "}}"

    def named(fact: dict) -> bool:
        metric = metrics[fact["metric_code"]]
        labels = (metric["name"], metric.get("base_name"), *(metric.get("aliases") or []))
        return any(label and label in question for label in labels for question in questions)

    def direction(fact: dict) -> str:
        return str(comparison_direction(Decimal(fact["value"])))

    common = set.intersection(*(set(group) for group in changes.values()))
    # 正式单位、展示单位和基期在每行每列均一致，才可比较大小、并排展示。
    def unit(fact: dict) -> tuple | None:
        return _amount_unit(fact, metrics, presentations)

    units = {unit(group[parent]) for group in changes.values()}
    comparable = {
        key for key in (common if drill_facts is None else common.union(pair))
        if len(units) == 1 and None not in units
        and all(unit(group[key]) in units for group in changes.values() if key in group)
    }
    if len({key[1] for key in comparable}) != len(comparable):
        return []

    # 下钻关系和原值决定表内对照。草稿可提供已核实的措辞，不能改变对照对象。
    if drill_facts is None:
        pair, owner = _observation_pair(semantics, comparable, parent)
    elif not {parent, owner, *pair} <= comparable or not any(
        set(pair) <= group.keys() for group in changes.values()
    ):
        return []
    rows: list[NarrativeParagraph] = []

    def add(text: str) -> None:
        refs = list(dict.fromkeys(m[1] for m in REFERENCE_TOKEN.finditer(text)))
        rows.append({"text": text, "evidence_refs": refs})

    def movement(fact: dict, period: str) -> str:
        key = family(fact)
        text = str(names[key]) + token(fact)
        if rate := rates.get(period, {}).get(key):
            text += "（变动率" + token(rate, "signed") + "）"
        return text

    mains = [changes[p][parent] for p in periods]
    focus = [parent]
    if owner:
        if owner != parent:
            focus.append(owner)
        focus.extend(dict.fromkeys(k for group in changes.values() for k in group if k in pair))
    # 导航关系决定重点对照，不应排除正文已引用且能与变动额对齐的增幅。
    focus.extend(
        k for k, fact in changes[periods[0]].items()
        if k in comparable and k not in focus
        and (not owner or len(common) <= 4 or named(fact) or any(k in g for g in rates.values()))
    )
    table = (
        (len(periods) > 1 or drill_facts is not None)
        and len(focus) > 1 and set(focus) <= comparable
    )

    # 正文可用正式期间别名，表内保留完整基础名。补齐的对照项无需草稿再写一遍。
    names = {k: k[1] for group in changes.values() for k in group}
    for p, group in changes.items():
        for k, fact in group.items():
            metric = metrics[fact["metric_code"]]
            short = change_subject(metric, p)
            if short != k[1] and sum(key[1].startswith(short) for key in names) == 1:
                names[k] = short
                continue
            for alias in metric.get("aliases") or []:
                label = alias.removesuffix(titles[p])
                if (label and label != alias and alias in draft and k[1].startswith(label)
                        and sum(key[1].startswith(label) for key in names) == 1):
                    names[k] = label
                    break

    # 同向时比较变动额绝对值，不把增减额当成增幅；相等、反向或持平时各述其变化。
    contrasts = {}
    if pair:
        for p in periods:
            if not set(pair) <= changes[p].keys():
                continue
            first, second = (changes[p][k] for k in pair)
            if contrast := ordered_changes(first, second, metrics, presentations):
                contrasts[p] = contrast
    # 两期主项都已核实而分项不齐时，先并列总项，避免把某一期的解释沿用到另一期。
    uneven = any(len(group) == 1 for group in changes.values()) and any(
        len(group) > 1 for group in changes.values()
    )
    overview = uneven and parent in comparable
    lead = names[parent]
    if parent in balances:
        lead += "为" + token(balances[parent], "signed") + "，"
    if table:
        if len(periods) > 1 and len(set(map(direction, mains))) == 1:
            lead += "、".join(titles[p] for p in periods) + "均" + direction(mains[0])
        else:
            lead += "，".join(titles[p] + direction(changes[p][parent]) for p in periods)
        lead += "".join(token(f, "cite") for f in mains)
        # 变动方向和相对大小都发生变化时，先说明同一分项相对不同基期的表现。
        if (len(periods) == len(contrasts) == 2
                and family(contrasts[periods[0]][0]) == family(contrasts[periods[1]][1])
                and direction(contrasts[periods[0]][0]) != direction(contrasts[periods[1]][0])):
            before, after = periods
            a, _ = contrasts[before]
            b, counterpart = contrasts[after]
            lead += (f"。{names[family(a)]}{titles[before]}{direction(a)}，"
                     f"{titles[after]}{direction(counterpart)}，但{names[family(b)]}"
                     f"{titles[after]}{direction(b)}得更多"
                     + token(a, "cite") + token(counterpart, "cite") + token(b, "cite"))
        elif contrasts:
            lead += "。" + "，".join(
                f"{names[family(more)]}{titles[p]}{direction(more)}得更多"
                + token(more, "cite") + token(less, "cite")
                for p, (more, less) in contrasts.items()
            )
        add(lead + "。")
        aligned = _change_table(focus, changes, rates)
        if not aligned:
            return []
        add(aligned)
    elif overview:
        lead += "，".join(
            PERIODS[p] + token(changes[p][parent])
            + ("（" + titles[p] + "变动率" + token(rate, "signed") + "）"
               if (rate := rates.get(p, {}).get(parent)) else "")
            for p in periods
        )
        add(lead + "。")

    peers = pair or tuple(k for k in focus if k != parent)
    for p in periods:
        group = changes[p]
        main = group[parent]
        text = f"**{titles[p]}**　"
        if not (table or overview):
            text += parent[1] + PERIODS[p] + token(main) + "。"
        if uneven and len(group) == 1:
            text += f"缺少同口径的{titles[p]}分项，暂时无法拆解这项变化。" + token(main, "cite")
        # 原句只在该基期、该表行已核实的情况下保留，不能据此推断另一基期的重点。
        proposal = paired_change_clause(
            draft, {group[k]["ref"]: group[k] for k in peers if k in group}, metrics,
        ) if table else None
        if pair and not set(pair) <= group.keys():
            missing = "、".join(names[k] for k in pair if k not in group)
            text += f"缺少{missing}的同口径变动额，暂无法比较两项变化。" + token(main, "cite")
        elif proposal:
            text += proposal[2]
        elif table and p in contrasts:
            larger, smaller = contrasts[p]
            change = direction(larger)
            text += (names[family(larger)] + "的" + change + "额大于"
                     + names[family(smaller)] + "的" + change + "额。"
                     + token(larger, "cite") + token(smaller, "cite"))
        elif table and not pair:
            # 缺少完整下钻关系时，仅对照表中真实方向，不把相关指标认作贡献项。
            trend = direction(main)
            different = [k for k in focus if direction(group[k]) != trend]
            if not different:
                text += f"表中各项均{trend}。"
            elif len(different) == 1:
                other = different[0]
                text += f"表中仅{names[other]}{direction(group[other])}，其余指标均{trend}。"
            else:
                text += f"{names[parent]}{trend}，各项变动方向不一。"
            text += "".join(token(group[k], "cite") for k in focus)
        elif pair:
            text += "，".join(movement(group[k], p) for k in pair) + "。"
        if owner and owner != parent:
            observed = group[owner]
            if p in contrasts and _spread_matches_change(*contrasts[p], observed):
                text += movement(observed, p) + "，与两项变动额的差距相符"
                main_change = Decimal(main["value"]).copy_abs()
                intermediate = Decimal(observed["value"]).copy_abs()
                if direction(main) == direction(observed) and main_change != intermediate:
                    size = "较小" if main_change < intermediate else "较大"
                    text += f"。相比之下，{names[parent]}的{direction(main)}额{size}"
                    text += token(main, "cite")
                text += "。"
            else:
                text += movement(observed, p) + "。"
        if not (overview or table) and (rate := rates.get(p, {}).get(parent)):
            text += names[parent] + "变动率为" + token(rate, "signed") + "。"
        # 同向观察只举例或列出点名项，其余引用随本段保留。
        others = [f for k, f in group.items() if k != parent]
        if overview and len(others) > 2 and all(
            unit(f) == unit(main) and direction(f) == direction(main) for f in others
        ):
            examples = [f for f in others if named(f)] or others[:1]
            text += "本次核对的其他指标也均" + direction(main) + "，其中"
            text += "，".join(movement(f, p) for f in examples) + "。"
            add(text + "".join(token(f, "cite") for f in others if f not in examples))
            continue
        for key, fact in group.items():
            if key in (parent, owner, *pair) or table and key in focus:
                continue
            if not pair or named(fact):
                if (not pair and len(group) == 2 and unit(main) and unit(main) == unit(fact)
                        and direction(main) != direction(fact)
                        and "持平" not in (direction(main), direction(fact))):
                    text += "与总项反向，"
                text += movement(fact, p) + "。"
        if REFERENCE_TOKEN.search(text):
            add(text)

    displayed = {ref for row in rows for ref in row["evidence_refs"]}
    values = [f for f in balances.values() if f["ref"] not in displayed
              and (not (pair or table) or named(f))]
    if values:
        add("，".join(family(f)[1] + "为" + token(f, "signed") for f in values) + "。")
    if pair:
        follow_up = [titles[p] + "重点核对" + names[family(more)]
                     for p, (more, _) in contrasts.items()]
        checks = "，".join(follow_up) or "分别核对" + "、".join(names[k] for k in pair)
        suggestion = f"**建议核查**　{checks}，对照同口径明细，确认变化集中在哪些项目。"
        add(suggestion + "".join(token(group[k], "cite") for group in changes.values()
                                 for k in pair if k in group))
    displayed = {ref for row in rows for ref in row["evidence_refs"]}
    remaining = [f for f in facts if f["ref"] not in displayed]
    if remaining:
        rows[-1]["text"] += "其他取值详见明细。" + "".join(token(f, "cite") for f in remaining)
        rows[-1]["evidence_refs"].extend(f["ref"] for f in remaining)
    return rows
