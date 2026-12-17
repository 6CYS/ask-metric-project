"""数值运算语义独立于展示单位；不从数值大小推断单位或比例编码。"""

from collections.abc import Collection

from ask_metric.domain.value_presentation import MONEY_UNIT_SCALES

COMPARISON_PERIODS = {"较同期": "yoy", "较上月": "mom", "较年初": "ytd"}
GROWTH_RATE_PERIODS = {
    f"{basis}增幅": period for basis, period in {**COMPARISON_PERIODS, "较上季": "qoq"}.items()
}
# 正式金额差额还包括季度口径；通用分析步骤支持的比较方法仍按其既有契约。
AMOUNT_DIFFERENCE_PERIODS = {**COMPARISON_PERIODS, "较上季": "qoq"}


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


def ranking_descending(metric: dict, position: str) -> bool:
    """执行、回读和展示共用数值排序。正式名次的数值越小越靠前。"""
    return (position == "top") != is_ordinal_metric(metric)


def comparison_encoding_confirmed(metric: dict) -> bool:
    if metric.get("value_policy") == "source_raw_v1":
        # 同一正式口径的原值差额和相对变化不需要缩放。不得解释为百分点。
        return True
    return bool(metric.get("unit")) and (
        metric["unit"] not in {"%", "％"} or metric.get("value_encoding") in {"ratio", "percent"}
    )
