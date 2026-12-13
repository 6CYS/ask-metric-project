"""展示规则的隔离回归，不修改真实查询值。"""

from decimal import Decimal

import pytest
from pydantic import ValidationError

from ask_metric.core.errors import ApplicationError
from ask_metric.domain.value_formatting import ValueFormat, value_presentations
from ask_metric.domain.value_presentation import display_number, money_reply_fields


@pytest.mark.parametrize("source_unit,value,target,display,exact", [
    ("元", "120000000.0100", "亿元", "1.20亿元", "1.2000000001"),
    ("万元", "0.0001005", "元", "1.01元", "1.005"),
    ("亿元", "-0.0001005", "万元", "-1.01万元", "-1.005"),
    ("元", "-0.0001", "元", "负值，绝对值小于0.01元", "-0.0001"),
    ("元", "0.001", "元", "小于0.01元", "0.001"),
    ("万元", "0", "万元", "0.00万元", "0"),
])
def test_explicit_money_unit_uses_exact_value_without_changing_other_facts(
    source_unit, value, target, display, exact,
):
    metric = {"code": "M", "unit": source_unit}
    fact = {"ref": "A", "type": "fact", "metric_code": "M", "value": value}
    source = {"metric_descriptors": [metric], "evidence_items": [fact, dict(fact, ref="B")]}
    defaults = value_presentations([source], [], user_display=True)
    spec = ValueFormat(ref="A", kind="money", unit=target)
    actual = value_presentations([source], [spec], user_display=True)
    assert actual["A"]["verified_amount"] and actual["A"]["unit"] == target
    assert actual["A"]["display"] == display
    assert Decimal(actual["A"]["value"]) == Decimal(exact)
    assert actual["B"] == defaults["B"]
    assert fact["value"] == value and metric["unit"] == source_unit


@pytest.mark.parametrize("unit,overrides", [
    (None, {}), (None, {"unit": "元"}), ("名", {}), ("%", {}), ("户", {}),
    ("元", {"unit": "万元"}), ("元", {"value_policy": "source_raw_v1"}),
    ("元", {"quantity_kind": "count"}), ("元", {"source_value_encoding": "percent"}),
    ("元", {"type": "calculation", "name": "amount_difference", "unit": "元"}),
    ("元", {"type": "calculation", "name": "amount_ratio", "unit": "元",
           "value_policy": "derived_v1"}),
    ("元", {"type": "calculation", "unit": "%", "value_encoding": "ratio"}),
])
def test_explicit_money_unit_requires_a_confirmed_source_amount(unit, overrides):
    metric = {"code": "M", "unit": unit}
    fact = {"ref": "A", "type": "fact", "metric_code": "M", "value": "12", **overrides}
    source = {"metric_descriptors": [metric], "evidence_items": [fact]}
    with pytest.raises(ApplicationError) as error:
        value_presentations([source], [ValueFormat(ref="A", kind="money", unit="亿元")])
    assert error.value.code == "ANALYSIS_REPORT_FORMAT"


@pytest.mark.parametrize("kind,unit", [
    ("money", "户"), ("money", "千元"), ("count", "元"), ("ratio", "万元"),
    ("raw", "亿元"), ("ranking", "元"),
])
def test_format_units_cannot_cross_quantity_types(kind, unit):
    with pytest.raises(ValidationError):
        ValueFormat(ref="A", kind=kind, unit=unit)


@pytest.mark.parametrize(
    "unit,kind,verified",
    [("元", "money", True), ("元", "raw", False), (None, "money", False)],
)
def test_only_formal_amount_facts_enable_amount_comparison(unit, kind, verified):
    metric = {"code": "M", "name": "存款余额", "value_basis": "当日数", "unit": unit}
    fact = {"ref": "A", "type": "fact", "metric_code": "M", "value": "-12.47"}
    source = {"metric_descriptors": [metric], "evidence_items": [fact]}
    result = value_presentations([source], [ValueFormat(ref="A", kind=kind)])["A"]
    assert result.get("verified_amount", False) is verified
    if verified:
        assert result["value"] == "-0.001247"
        assert result["unit"] == "万元"


@pytest.mark.parametrize(
    "value,unit",
    [
        ("1", "元"),
        ("-25.01", "元"),
        ("12500", "元"),
        ("-0.001", "元"),
        ("0.00000001", "亿元"),
        ("151071000000", "元"),
        ("0", "万元"),
    ],
)
def test_query_and_analysis_share_money_presentation(value, unit):
    fields = money_reply_fields(Decimal(value), unit)
    assert display_number(value, {"unit": unit}) == (fields["reply_value"] + fields["reply_unit"])


@pytest.mark.parametrize("value", ["0.001", "-0.001", "0.000000000001"])
def test_small_nonzero_amount_does_not_lose_its_sign_or_become_zero(value):
    fields = money_reply_fields(Decimal(value), "元")
    assert Decimal(fields["reply_value"]) == Decimal(value)
    assert display_number(value, {"unit": "元"}) == value + "元"


@pytest.mark.parametrize(
    "encoding,value,expected",
    [
        ("percent", "0.001", "0.001"),
        ("ratio", "0.00001", "0.001"),
        ("percent", "-0.001", "-0.001"),
        ("ratio", "-0.00001", "-0.001"),
        ("percent", "12.34", "12.34"),
        ("ratio", "0.1234", "12.34"),
    ],
)
def test_percent_and_percentage_points_preserve_encoding_and_small_values(
    encoding,
    value,
    expected,
):
    metric = {"unit": "%", "value_encoding": encoding}
    assert display_number(value, metric) == expected + "%"
    assert display_number(value, metric, difference=True) == expected + "个百分点"


def test_unknown_ratio_encoding_or_unit_is_not_inferred():
    assert display_number("0.1", {"unit": "%"}) == "原始值 0.1（目录单位%，数值编码待确认）"
    assert display_number("0.001", {}) == "0.001（单位未维护）"
