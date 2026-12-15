from copy import deepcopy
from decimal import Decimal

import pytest

from ask_metric.application.verified_findings import (
    attach_analysis_findings,
    comparison_groups,
    comparison_relation,
)


def receipt(*points, **metadata):
    return {
        "status": "succeeded",
        "complete": True,
        "org_codes": sorted({p[0] for p in points}),
        "actual_dates": sorted({p[1] for p in points}),
        "metric_descriptors": [
            {"code": "x", "name": "测试量", "unit": "元", "value_basis": "当日数", **metadata}
        ],
        "evidence_items": [
            {
                "type": "fact",
                "ref": f"f{i}",
                "metric_code": "x",
                "org_code": org,
                "date": day,
                "value": value,
                "display": value,
                "unit": metadata.get("unit", "元"),
            }
            for i, (org, day, value) in enumerate(points, 1)
        ],
    }


FIRST, SECOND, THIRD = "2026-01-31", "2026-02-28", "2026-03-31"


def test_order_by_observation_date_using_exact_values_without_rewriting_facts():
    evidence = receipt(
        ("A", THIRD, "1.00"), ("A", FIRST, "1.00000000000000000001"), ("A", SECOND, "1")
    )
    original = deepcopy(evidence)
    expected = [
        {
            "kind": "adjacent_values",
            "metric_code": "x",
            "input_refs": ["f2", "f3"],
            "relation": "gt",
            "direction": "decrease",
        },
        {
            "kind": "adjacent_values",
            "metric_code": "x",
            "input_refs": ["f3", "f1"],
            "relation": "eq",
            "direction": "unchanged",
        },
    ]
    assert comparison_groups(evidence) == expected
    assert evidence == original
    assert attach_analysis_findings(evidence)["comparison_groups"] == expected
    assert evidence["evidence_items"] == original["evidence_items"]
    assert evidence["verified_findings"]["items"] == []
    assert comparison_relation(Decimal("-1.00"), Decimal("0")) == "lt"


def test_organization_pairs_are_bound_to_fact_refs_and_signed_change_is_not_growth_rate():
    points = [("B", FIRST, "-2"), ("A", FIRST, "1")]
    base = {"metric_code": "x", "input_refs": ["f2", "f1"], "relation": "gt"}
    assert comparison_groups(receipt(*points)) == [{**base, "kind": "organization_values"}]
    changes = receipt(
        *points,
        value_basis="较同期",
        analysis_hint={"comparison": "yoy", "comparison_role": "difference"},
    )
    assert comparison_groups(changes) == [
        {
            **base,
            "kind": "organization_changes",
            "period": "yoy",
            "role": "difference",
            "directions": ["increase", "decrease"],
            "rate_comparable": False,
        }
    ]
    rates = receipt(
        *points,
        unit="%",
        value_encoding="ratio",
        value_basis="较上月",
        analysis_hint={"comparison": "mom", "comparison_role": "rate"},
    )
    assert comparison_groups(rates)[0]["rate_comparable"] is True


@pytest.mark.parametrize(
    "change",
    [
        {"org_code": "B"},
        {"metric_code": "y"},
        {"unit": "万元"},
        {"ref": "f1"},
        {"date": FIRST},
        {"date": "2026-02-30"},
        {"value": "NaN"},
        {"value": None},
        {"value_encoding": "percent"},
        {"comparison": "mom", "comparison_role": "rate"},
        {"type": "calculation"},
    ],
)
def test_no_crossing_unusable_or_conflicting_middle_observation(change):
    evidence = receipt(("A", FIRST, "1"), ("A", SECOND, "2"), ("A", THIRD, "3"))
    evidence["evidence_items"][1].update(change)
    assert comparison_groups(evidence) == []


@pytest.mark.parametrize(
    "change",
    [
        {"gaps": ["缺口"]},
        {"complete": False},
        {"data_availability": {"status": "partial"}},
        {"query_execution": {"status": "partial"}},
        {"has_fact_conflicts": True},
    ],
)
def test_incomplete_receipts_do_not_support_comparisons(change):
    evidence = receipt(("A", FIRST, "1"), ("B", FIRST, "2"))
    assert comparison_groups({**evidence, **change}) == []


def test_unknown_percentage_encoding_or_conflicting_baseline_do_not_support_comparisons():
    points = [("A", FIRST, "1"), ("B", FIRST, "2")]
    assert not comparison_groups(receipt(*points, unit="%"))
    assert not comparison_groups(
        receipt(
            *points,
            value_basis="较上月",
            analysis_hint={"comparison": "yoy", "comparison_role": "difference"},
        )
    )


def test_structured_money_basis_and_source_encoding_boundaries():
    points = [("B", FIRST, "0"), ("A", FIRST, "-0.01")]
    money = receipt(*points, value_basis="较年初")
    assert comparison_groups(money)[0]["directions"] == ["decrease", "unchanged"]
    raw = receipt(*points, value_basis="较年初", value_policy="source_raw_v1")
    assert not comparison_groups(raw)
    raw["metric_descriptors"][0]["source_amount_base_code"] = "base"
    assert comparison_groups(raw) == comparison_groups(money)
    raw["gaps"] = ["存在未取到的观测"]
    raw["comparison_groups"] = comparison_groups(money)
    assert "comparison_groups" not in attach_analysis_findings(raw)


def test_different_organizations_on_separate_days_cannot_form_a_trend():
    assert comparison_groups(receipt(("A", FIRST, "1"), ("B", SECOND, "2"))) == []
