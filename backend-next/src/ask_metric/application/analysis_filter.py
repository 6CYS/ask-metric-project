"""在已授权的原始查询事实上执行同日机构筛选，不以展示值参与比较。"""

import json
import logging
from collections import defaultdict
from collections.abc import Collection
from decimal import Decimal, InvalidOperation, localcontext
from operator import ge, gt, le, lt

from ask_metric.core.config import PROJECT_DIR
from ask_metric.core.runtime_resources import runtime_config_dir
from ask_metric.domain.analysis_methods import AnalysisStep, FilterCriterion
from ask_metric.domain.metric_value_semantics import (
    AMOUNT_DIFFERENCE_PERIODS,
    COMPARISON_PERIODS,
    is_ordinal_metric,
    raw_amount_difference_base,
)
from ask_metric.domain.value_presentation import MONEY_UNIT_SCALES

_COMPARISONS = {
    "gt": (gt, "超过"), "gte": (ge, "不低于"), "lt": (lt, "低于"), "lte": (le, "不超过"),
}
_COUNT_UNITS = {"个", "户", "人", "笔", "家", "张", "台", "次", "天"}


def file_filter_registry() -> dict:
    config = runtime_config_dir()
    path = config / "inquiry-topics.json"
    if not path.exists() and config == PROJECT_DIR / "config":
        # 源码检出与 Agent 共用同一份注册表，部署包在构建时复制这份资源。
        path = config.parent.parent / "agent-service" / "config" / "inquiry-topics.json"
    try:
        document = json.loads(path.read_text(encoding="utf-8"))
        return document if isinstance(document, dict) else {}
    except (OSError, ValueError):
        logging.getLogger(__name__).warning("filter_units_registry_unavailable")
        return {}


def confirmed_yuan_codes(
    document: dict, metrics: Collection[dict], topic_units: dict[str, set[str]],
) -> set[str]:
    rows = document.get("metrics") if isinstance(document, dict) else None
    units: dict[str, tuple[str, str] | None] = {}
    for key, row in rows.items() if isinstance(rows, dict) else ():
        if not isinstance(row, dict) or not isinstance(code := row.get("code"), str):
            continue
        # 同一编码重复、配置身份不符时，该注册表不能证明一个唯一的源单位。
        if (code in units or key != row.get("key")
                or row.get("change") not in ("value", "mom_amount", "yoy_amount")):
            units[code] = None
        else:
            name, unit = row.get("name"), row.get("unit")
            units[code] = (name, unit) if isinstance(name, str) and isinstance(unit, str) else None
    confirmed = set()
    for metric in metrics:
        code = metric["code"]
        allowed = topic_units.get(code)
        if allowed is not None and "元" not in allowed:
            continue
        if code in units:
            if units[code] == (metric["name"], "元"):
                confirmed.add(code)
        elif allowed == {"元"}:
            confirmed.add(code)
    # 未单独登记的差额沿用唯一同源基础指标的已登记单位。差额自身登记冲突时不能继承。
    for metric in metrics:
        code = metric["code"]
        if (code not in units and code not in topic_units
                and raw_amount_difference_base(metric, metrics, verified_amount_codes=confirmed) in confirmed):
            confirmed.add(code)
    return confirmed


def source_threshold(
    criterion: FilterCriterion, metric: dict, bindings: Collection[dict] = (),
) -> Decimal | None:
    unit = {"亿": "亿元", "万": "万元", "％": "%"}.get(criterion.unit, criterion.unit)
    raw = metric.get("value_policy") == "source_raw_v1"
    source_unit = metric.get("unit")
    encoding = metric.get("source_value_encoding" if raw else "value_encoding")
    if is_ordinal_metric(metric):
        return None
    if criterion.basis == "sign":
        if (not raw and source_unit in MONEY_UNIT_SCALES
                and metric.get("value_basis") in AMOUNT_DIFFERENCE_PERIODS
                and (metric.get("analysis_hint") or {}).get("comparison_role", "difference") == "difference"
                or raw and raw_amount_difference_base(metric, bindings)):
            return Decimal(0)
        basis = metric.get("value_basis") or ""
        period = COMPARISON_PERIODS.get(basis.removesuffix("增幅"))
        hint = metric.get("analysis_hint") or {}
        if (basis.endswith("增幅") and period and (raw or source_unit in {"%", "％"})
                and encoding in {"ratio", "percent"}
                and hint.get("comparison", period) == period
                and hint.get("comparison_role", "rate") == "rate"):
            return Decimal(0)
        return None
    with localcontext() as ctx:
        ctx.prec = 64
        threshold = Decimal(criterion.value)
        if (unit in {"%", "比值"} and encoding in {"ratio", "percent"}
                and (raw or source_unit in {"%", "％"})):
            if unit == "%" and encoding == "ratio":
                return threshold / 100
            if unit == "比值" and encoding == "percent":
                return threshold * 100
            return threshold
        if unit in MONEY_UNIT_SCALES and not encoding and metric.get("quantity_kind") != "ratio":
            if raw:
                source_unit = metric.get("source_unit")
            if source_unit in MONEY_UNIT_SCALES:
                return threshold * MONEY_UNIT_SCALES[unit] / MONEY_UNIT_SCALES[source_unit]
        if not raw and source_unit == unit and unit in _COUNT_UNITS:
            return threshold
    return None


def filter_organizations(step: AnalysisStep, context, result, verified_dates, source_units):
    metrics = context["bindings"]
    tests = []
    labels = []
    for criterion in step.criteria:
        metric = metrics[criterion.metric_ref]
        threshold = source_threshold(
            criterion, {**metric, "source_unit": source_units.get(criterion.metric_ref)},
            metrics.values(),
        )
        if threshold is None:
            result["gaps"].append(f"{metric['name']}与阈值单位“{criterion.unit}”的口径无法确认，未执行筛选。")
            return
        compare, label = _COMPARISONS[criterion.operator]
        tests.append((metric["code"], compare, threshold))
        name = metric["name"]
        if metric.get("value_basis") == "当日数" and metric.get("base_name"):
            name = metric["base_name"]
        if criterion.basis == "sign":
            labels.append(name + ("为正" if criterion.operator == "gt" else "为负"))
        else:
            labels.append(f"{name}{label}{criterion.value}{criterion.unit}")

    # 仅签发所有指标的基础查询均成功、未经截断的日期。查询成功后个别机构缺数仍是未知。
    day_sets = [verified_dates.get(ref, set()) for ref in step.metric_refs]
    dates = set.intersection(*day_sets)
    if not dates:
        result["gaps"].append("没有取得全部筛选指标同日、完整的查询回执，无法确定符合条件的机构数。")
        return
    if dates != set.union(*day_sets):
        result["gaps"].append("部分统计日未取得全部筛选指标的完整回执，仅列示可核实日期。")

    organizations = list(dict.fromkeys(context["org_codes"]))
    facts: dict[tuple[str, str], dict[str, dict]] = defaultdict(dict)
    conflicts = set()
    day_refs = defaultdict(list)
    for fact in result["facts"]:
        if fact["role"] != "current" or fact["org_code"] not in organizations:
            continue
        key = (fact["date"], fact["org_code"])
        code = fact["metric_code"]
        day_refs[fact["date"]].append(fact["fact_id"])
        bound = metrics[fact["binding_ref"]]
        if (code != bound["code"] or fact.get("value_policy", bound.get("value_policy"))
                != bound.get("value_policy") or
                (bound.get("value_policy") != "source_raw_v1" and fact.get("unit") != bound["unit"])
                or (code in facts[key] and facts[key][code]["fact_id"] != fact["fact_id"])):
            conflicts.add(key)
        facts[key][code] = fact

    for day in sorted(dates):
        covered, matched, missing = [], [], []
        for org in organizations:
            key = (day, org)
            row = facts.get(key, {})
            if key in conflicts or any(code not in row for code, _, _ in tests):
                missing.append(org)
                continue
            try:
                values = {code: Decimal(row[code]["value"]) for code, _, _ in tests}
            except (InvalidOperation, TypeError, ValueError):
                values = {}
            if not values or not all(value.is_finite() for value in values.values()):
                conflicts.add(key)
                missing.append(org)
                continue
            covered.append(org)
            if all(compare(values[code], threshold) for code, compare, threshold in tests):
                matched.append(org)
        if not covered:
            result["gaps"].append(f"{day}没有机构具备全部条件的可核验值，无法确定符合条件的机构数。")
            continue
        if any((day, org) in conflicts for org in missing):
            result["gaps"].append(f"{day}部分机构的同日数值或单位无法确认，未纳入筛选。")
        condition = "且".join(labels)
        names = "、".join(context["org_names"][org] for org in matched)
        text = (f"{day}，所选{len(organizations)}家机构中，{len(covered)}家具备全部条件的有效数据。"
                f"其中{len(matched)}家满足{condition}")
        text += f"，分别为{names}。" if names else "。"
        if missing:
            text += f"另有{len(missing)}家数据缺失或无法核实，未纳入判断。"
        result["observations"].append({
            "type": "filter", "date": day, "source_units": source_units,
            "criteria": [c.model_dump() for c in step.criteria],
            "covered_org_codes": covered, "matched_org_codes": matched,
            "missing_org_codes": missing,
            "count": len(matched), "fact_refs": list(dict.fromkeys(day_refs[day])), "text": text,
        })
