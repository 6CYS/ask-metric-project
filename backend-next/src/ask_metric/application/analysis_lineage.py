"""从本轮已核验的正式差额及下钻关系编排归因图。"""

from collections.abc import Collection
from dataclasses import dataclass
from datetime import date
from decimal import ROUND_HALF_UP, Decimal, localcontext

from ask_metric.application.business_overview import month_end
from ask_metric.application.metric_semantics import MetricSemantics
from ask_metric.application.verified_findings import PERIODS, comparison_direction
from ask_metric.domain.value_formatting import ValueFormat, format_value
from ask_metric.domain.value_presentation import MONEY_UNIT_SCALES


def _baseline(day: date, period: str, topic: bool) -> date | None:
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
) -> dict[str, str]:
    codes = [parent, *components]
    if any(code not in proof for code in codes):
        return {}
    with localcontext() as context:
        # 同时覆盖金额的整数位与小数位，核对使用源精度，最后才舍入展示的占比。
        values = [value for code in codes for value in proof[code]]
        context.prec = max(60, max(value.adjusted() for value in values)
                           - min(int(value.as_tuple().exponent) for value in values) + 12)
        for code in codes:
            current, prior, difference = proof[code]
            if current - prior != difference:
                return {}
        total = proof[parent][2]
        if not total or any(sum(proof[code][i] for code in components) != proof[parent][i]
                            for i in (0, 1)):
            return {}
        return {code: _percent(proof[code][2] * 100 / total) for code in components}


@dataclass
class LineageEvidence:
    graph: dict
    changes: dict[str, str]
    comparison_note: str
    amounts: dict[str, Decimal]

    def paragraph(self) -> str:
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
        details = main + "分项来看，" + "，".join(parts) + "。"
        return scope + details + self.comparison_note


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
    baseline = _baseline(date.fromisoformat(actual_date), period, bool(metric.get("analysis_hint")))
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
    if len(composition_groups) == 1:
        components = next(iter(composition_groups))
        for code, percent in _contributions(proof, parent, components).items():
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
    return LineageEvidence(graph, changes, comparison_note, amounts)


def build_report_lineage(
    semantics: MetricSemantics, sources: list[dict], parent_ref: str,
    *, reference_sources: list[dict] | None = None, presentations: dict | None = None,
) -> dict | None:
    evidence = report_lineage_evidence(
        semantics, sources, parent_ref, reference_sources=reference_sources,
        presentations=presentations,
    )
    return evidence.graph if evidence else None
