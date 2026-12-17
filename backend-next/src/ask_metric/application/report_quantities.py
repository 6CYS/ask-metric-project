"""精确展示值的格式匹配，仅供表格与重复值整理使用，不解释自然语言。"""

import re
from dataclasses import dataclass
from decimal import Decimal, InvalidOperation, ROUND_HALF_UP, localcontext
from typing import Any

from ask_metric.domain.value_presentation import MONEY_UNIT_SCALES

RANK_COUNT_FIELDS = ("higher_count", "lower_count", "equal_count")
RANK_AMOUNT_FIELDS = ("mean", "difference_from_mean", "median", "difference_from_median")

# 捕获整个数值词元，避免把非法符号、科学计数或错误分组的尾部当作合法值。
_NUMBER = r"[+-]*\d(?:[\d.,，eE/+-]*\d)?"
MONEY_LITERAL_UNIT = r"(?:万亿元|亿元|万元|元)"
QUANTITY_UNIT_PATTERN = (
    rf"(?:个百分点|{MONEY_LITERAL_UNIT}|万亿|亿|[%％]|名|户|笔|倍|家|位|个|人|张|台|次|天)"
)
QUANTITY_PATTERN = rf"{_NUMBER}[ \t]*{QUANTITY_UNIT_PATTERN}"


def amount_in_yuan(atom: dict, unit: str) -> Decimal:
    amount = Decimal(atom["value"])
    with localcontext() as context:
        context.prec = max(60, len(amount.as_tuple().digits) + 12)
        return amount * MONEY_UNIT_SCALES[unit]


def normalize_amount_literals(text: str) -> str:
    """只换算正文已有明确货币单位的字面量；不改变判断或声称新证据。"""
    scales = {"元": Decimal("0.0001"), "亿元": Decimal("10000"), "万亿元": Decimal("100000000")}

    def convert(match):
        number, unit = match.groups()
        if unit == "万元":
            return match[0]
        try:
            value = Decimal(number.replace(",", "").replace("，", ""))
        except InvalidOperation:
            return match[0]
        # 小额示例和单位基数不能在整段换算后丢失精度。引用值已经按正式展示口径处理。
        if unit == "元" and abs(value) < 10000:
            return match[0]
        with localcontext() as context:
            context.prec = max(60, len(value.as_tuple().digits) + abs(value.adjusted()) + 20)
            amount = value * scales[unit]
            rounded = amount.quantize(Decimal("0.01"), rounding=ROUND_HALF_UP)
            if amount and not rounded:
                return ("负值，绝对值" if amount < 0 else "") + "小于0.01万元"
            shown = format(abs(rounded) if not rounded else rounded, ",f").rstrip("0").rstrip(".")
            return shown + "万元"

    return re.sub(rf"({_NUMBER})[ \t]*({MONEY_LITERAL_UNIT})", convert, text)


@dataclass(frozen=True)
class Quantity:
    value: Decimal
    unit: str


def parse_quantity(text: str) -> Quantity | None:
    """只识别明确的十进制数值及单位，不猜测近似精度或业务含义。"""
    match = re.fullmatch(
        rf"([+-]?(?:\d{{1,3}}(?:[,，]\d{{3}})+|\d+)(?:\.\d+)?)[ \t]*({QUANTITY_UNIT_PATTERN})",
        text.strip(),
    )
    if match is None:
        return None
    number, unit = match.groups()
    return Quantity(Decimal(number.replace(",", "").replace("，", "")), unit.replace("％", "%"))


def matches_quantity(text: str, display: str) -> bool:
    value, source = parse_quantity(text), parse_quantity(display)
    return value is not None and source is not None and value == source


def matches_fact_quantity(
    text: str, atom: dict[str, Any], presentation: dict | None = None,
) -> bool:
    """原值事实只核对精确数值，量词由模型表达；历史事实仍核对已保存的单位。"""
    if presentation is not None:
        # 只认可同一格式化函数的确定结果，不以浮动容差放行相近数值。
        display = presentation["display"]
        value = parse_quantity(text)
        expected = parse_quantity(display.removeprefix("约").removeprefix("第"))
        return value is not None and expected is not None and value == expected
    if atom.get("value_policy") == "source_raw_v1":
        quantity = parse_quantity(text)
        try:
            return quantity is not None and quantity.value == Decimal(str(atom.get("value")))
        except InvalidOperation:
            return False
    return matches_quantity(text, atom["display"])
