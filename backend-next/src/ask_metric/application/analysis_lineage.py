"""从本轮已核验的正式差额及下钻关系编排归因图。"""

from collections.abc import Callable
from datetime import date
from decimal import ROUND_HALF_UP, Decimal, localcontext

from ask_metric.application.analysis_filter import confirmed_yuan_codes
from ask_metric.application.business_overview import month_end
from ask_metric.application.metric_semantics import MetricSemantics
from ask_metric.application.verified_findings import PERIODS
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


def _unit(metric: dict, confirmed_yuan: set[str]) -> str | None:
    if metric.get("value_policy") == "source_raw_v1":
        return "元" if metric["code"] in confirmed_yuan else None
    return metric.get("unit")


def _base_code(semantics: MetricSemantics, difference: dict) -> str | None:
    identity = difference.get("source_metric_code") or "", difference.get("base_name") or ""
    bases = semantics.source_bases.get(identity, [])
    return bases[0] if len(bases) == 1 else None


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


def build_report_lineage(
    semantics: MetricSemantics, sources: list[dict], parent_ref: str, registry: Callable[[], dict],
    *, reference_sources: list[dict] | None = None, presentations: dict | None = None,
) -> dict | None:
    """主范围确定归因目标与变化。已鉴权的参考来源仅补对应机构及基期的分项余额。"""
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
        item["base_metric_code"]: item for item in semantics.bind_comparisons([parent, *children])
        if item["value_basis"] == basis and _base_code(semantics, item) == item["base_metric_code"]
    }
    if bindings.get(parent, {}).get("code") != metric["code"]:
        return None
    actual_date = anchor["date"]
    facts_by_key = {(atom["metric_code"], atom["date"]): atom
                    for atom in facts if atom["org_code"] == anchor["org_code"]}
    candidates = [code for code, item in bindings.items() if (item["code"], actual_date)
                  in facts_by_key and item.get("quantity_kind") not in {"ratio", "ranking"}
                  and not (item.get("source_value_encoding") or item.get("value_encoding"))
                  and (item.get("value_policy") == "source_raw_v1"
                       or item.get("unit") in MONEY_UNIT_SCALES)]
    if parent not in candidates or len(candidates) < 2:
        return None
    base_metrics = {code: semantics.descriptor(code) for code in candidates}
    composition_groups = {
        frozenset(r["children"]) for r in relations if r.get("kind") == "composition"
        and r.get("status") == "approved" and r.get("usage") != "navigation_only"
    }
    bound = [*base_metrics.values(), *(bindings[code] for code in candidates)]
    confirmed = confirmed_yuan_codes(registry(), bound, semantics.topic_units) if (
        (composition_groups or not presentations)
        and any(item.get("value_policy") == "source_raw_v1" for item in bound)
    ) else set()
    period = bindings[parent]["comparison_period"]
    baseline = _baseline(date.fromisoformat(actual_date), period, bool(metric.get("analysis_hint")))
    prior_facts = {code: fact for (code, day), fact in facts_by_key.items() if day == str(baseline)}
    if baseline and composition_groups:
        for source in reference_sources or []:
            for fact in source["evidence_items"]:
                if (fact["type"] == "fact" and fact.get("value") is not None
                        and fact["org_code"] == anchor["org_code"] and fact["date"] == str(baseline)
                        and fact["metric_code"] in base_metrics):
                    prior_facts[fact["metric_code"]] = fact
    nodes = {}
    proof = {}
    for code in candidates:
        base_metric, binding = base_metrics[code], bindings[code]
        difference = facts_by_key[binding["code"], actual_date]
        change_unit, base_unit = _unit(binding, confirmed), _unit(base_metric, confirmed)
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
        prior = prior_facts.get(code)
        if (composition_groups and current and prior and base_unit in MONEY_UNIT_SCALES
                and change_unit in MONEY_UNIT_SCALES):
            proof[code] = (_yuan(current, base_unit), _yuan(prior, base_unit),
                           _yuan(difference, change_unit))
    if len(composition_groups) == 1:
        components = next(iter(composition_groups))
        for code, percent in _contributions(proof, parent, components).items():
            nodes[code]["contribution_pct"] = percent
    return {
        "org_name": anchor["org_name"], "date": actual_date, "comparison": basis,
        "parent": nodes[parent], "children": [nodes[code] for code in children if code in nodes],
    }
