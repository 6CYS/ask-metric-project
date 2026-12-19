"""数值运算语义独立于展示单位；不从数值大小推断单位或比例编码。"""

from collections.abc import Collection

from ask_metric.domain.value_presentation import MONEY_UNIT_SCALES

COMPARISON_PERIODS = {"较同期": "yoy", "较上月": "mom", "较年初": "ytd"}
# 正式目录还包括季度口径，通用分析步骤支持的比较方法仍按其既有契约。
CATALOG_PERIODS = {**COMPARISON_PERIODS, "较上季": "qoq"}
AMOUNT_DIFFERENCE_PERIODS = CATALOG_PERIODS


def catalog_comparison_role(atom: dict, metric: dict) -> str | None:
    """仅为已有正式事实解释展示单位，不从指标名推断比较基期或签发新判断。"""
    hint = metric.get("analysis_hint") or {}
    if (atom.get("type") != "fact" or atom.get("comparison") or hint.get("comparison")
            or atom.get("value_policy", metric.get("value_policy")) == "source_raw_v1"
            or is_ordinal_metric(metric)):
        return None
    basis = metric.get("value_basis") or ""
    period = basis[:-2] if basis.endswith(("增幅", "增量")) else basis
    if period not in CATALOG_PERIODS:
        return None
    # 旧目录有的只登记基期，增幅身份仍取正式指标定义。
    rate = basis.endswith("增幅") or basis == period and metric.get("name", "").endswith("增幅")
    role = "rate" if rate else "difference"
    declared = atom.get("comparison_role") or hint.get("comparison_role")
    return role if not declared or declared == role else None


def is_raw_amount_base(metric: dict) -> bool:
    if metric.get("value_policy") == "source_raw_v1":
        # 历史绑定可沿用原比较关系，展示金额仍须有签发单位。
        return (not metric.get("source_value_encoding") and metric.get("quantity_kind") != "ratio"
                and not is_ordinal_metric(metric) and metric.get("value_basis") in {None, "", "当日数"}
                and (metric.get("base_name") or metric.get("name", "")).endswith(("金额", "余额")))
    return (metric.get("value_policy") != "source_raw_v1"
            and metric.get("unit") in MONEY_UNIT_SCALES
            and metric.get("value_basis") in {None, "", "当日数"})


def raw_amount_difference_base(metric: dict, bindings: Collection[dict]) -> str | None:
    period = AMOUNT_DIFFERENCE_PERIODS.get(metric.get("value_basis") or "")
    source, base_name = metric.get("source_metric_code"), metric.get("base_name")
    hint = metric.get("analysis_hint") or {}
    if (not period or not source or not base_name
            or hint.get("comparison_role", "difference") != "difference"
            or hint.get("comparison", period) != period):
        return None
    raw = metric.get("value_policy") == "source_raw_v1"
    if raw and (metric.get("source_value_encoding") or metric.get("quantity_kind") == "ratio"
                or is_ordinal_metric(metric)):
        return None
    if raw and "source_amount_base_code" in metric:
        return metric["source_amount_base_code"]
    if not raw and metric.get("unit") not in MONEY_UNIT_SCALES:
        return None
    # 旧回执未保存目录中的同源基础指标，只能用当时实际绑定的口径复核。
    bases = {item["code"]: item for item in bindings
             if item.get("source_metric_code") == source and item.get("base_name") == base_name
             and item.get("value_basis") == "当日数"}
    if len(bases) == 1:
        base = next(iter(bases.values()))
        if not raw and is_raw_amount_base(base) and base.get("unit") == metric.get("unit"):
            return base["code"]
    return None


def is_raw_amount_difference(metric: dict, bindings: Collection[dict]) -> bool:
    return raw_amount_difference_base(metric, bindings) is not None


def is_ordinal_metric(metric: dict) -> bool:
    if metric.get("value_policy") == "source_raw_v1":
        if kind := metric.get("quantity_kind"):
            return kind == "ranking"
        return (metric.get("value_basis") == "排名" or (metric.get("base_name") or "").endswith("排名")
                or not metric.get("value_basis") and metric.get("name", "").endswith("排名"))
    return metric.get("unit") == "名"


def comparison_encoding_confirmed(metric: dict) -> bool:
    if metric.get("value_policy") == "source_raw_v1":
        # 同一正式口径的原值差额和相对变化不需要缩放。不得解释为百分点。
        return True
    return bool(metric.get("unit")) and (
        metric["unit"] not in {"%", "％"} or metric.get("value_encoding") in {"ratio", "percent"}
    )
