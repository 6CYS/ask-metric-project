"""同日机构矩阵上的自选测算。计算保留原值，仅在输出时转换单位。"""

from dataclasses import dataclass
from decimal import Decimal

from ask_metric.core.errors import ApplicationError
from ask_metric.domain.value_presentation import MONEY_UNIT_SCALES, display_number


@dataclass
class Column:
    label: str
    metric: dict
    values: dict[str, Decimal]

    def display(self, value: Decimal) -> str:
        return display_number(str(value), self.metric)


def derive_ratio(a: Column, b: Column) -> Column:
    units = a.metric.get("unit"), b.metric.get("unit")
    if (a.metric["code"] == b.metric["code"]
            or any(unit not in MONEY_UNIT_SCALES for unit in units)
            or any(col.metric.get("quantity_kind") == "ratio" for col in (a, b))):
        raise ApplicationError(
            "COHORT_RATIO_INVALID",
            "批量测算需要两个不同的正式金额指标，不能用同一指标自除或重复换算比率。",
            status_code=422,
        )
    values = {
        org: value * MONEY_UNIT_SCALES[units[0]] / (b.values[org] * MONEY_UNIT_SCALES[units[1]])
        for org, value in a.values.items() if b.values.get(org)
    }
    return Column(
        f"测算（{a.label}÷{b.label}）",
        {"unit": "%", "value_encoding": "ratio"},
        values,
    )
