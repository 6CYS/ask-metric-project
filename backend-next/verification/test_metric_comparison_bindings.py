"""比较候选只取自已启用的正式目录，并由同一用户绑定签发。"""

from types import SimpleNamespace

from ask_metric.api.routes.analysis import CatalogBindingRequest, bind_catalog_metrics
from ask_metric.application.metric_semantics import MetricSemantics
from ask_metric.domain.semantics import MetricCatalogItem


def metric(code, basis, **overrides):
    return MetricCatalogItem.model_validate({
        "code": code, "name": f"营业支出金额{basis}", "source_metric_code": "expense-source",
        "base_name": "营业支出金额", "unit": "元", "value_basis": basis, **overrides,
    })


def bind(items, metric_codes, *, include_growth_rates=False, **options):
    semantics = MetricSemantics(items, secret="test-secret", actor_id="user", topics={})
    service = SimpleNamespace(semantics=lambda actor: semantics)
    request = CatalogBindingRequest(metric_codes=metric_codes, **options)
    return semantics, bind_catalog_metrics(
        request, object(), service, include_growth_rates=include_growth_rates,
    )


def test_comparison_hints_require_opt_in_and_sign_full_catalog_descriptors():
    items = [metric("base", "当日数"), metric("reported-change", "较同期"),
             metric("monthly-change", "较上月"), metric("annual-change", "较年初")]
    _, default = bind(items, ["base", "unknown"])
    semantics, result = bind(items, ["base", "unknown"], include_comparisons=True)

    assert set(default) == {"items", "missing_codes"}
    assert result["items"] == default["items"]
    assert result["missing_codes"] == default["missing_codes"] == ["unknown"]
    hints = result["comparison_items"]
    assert {item["code"]: item["comparison_period"] for item in hints} == {
        "reported-change": "yoy", "monthly-change": "mom", "annual-change": "ytd",
    }
    for item in hints:
        assert item["base_metric_code"] == "base"
        assert item["analysis_hint"] is None
        assert item["source_metric_code"] == "expense-source"
        assert semantics.resolve(item["binding_ref"])["code"] == item["code"]


def test_ambiguous_or_incompatible_catalog_entries_do_not_produce_hints():
    items = [
        metric("base", "当日数"), metric("missing-source", "当日数", source_metric_code=None),
        metric("yoy-one", "较同期"), metric("yoy-two", "较同期"),
        metric("foreign-mom", "较上月", source_metric_code="other-source"),
        metric("wrong-unit-mom", "较上月", unit="万元"),
        metric("other-base-ytd", "较年初", base_name="其他费用金额"),
        metric("no-source-ytd", "较年初", source_metric_code=None),
        metric("base_CMP_YTD", "较年初增幅"),
    ]
    _, result = bind(items, ["base", "missing-source", "yoy-one"], include_comparisons=True)

    assert result["comparison_items"] == []


def test_difference_only_resolves_its_unique_formal_base_without_extra_candidates():
    base = metric("base", "当日数")
    change = metric("change", "较同期")
    other_period = metric("other-period", "较上月")
    foreign_base = metric("foreign", "当日数", source_metric_code="other-source")
    _, result = bind([base, change, other_period, foreign_base], ["change"], include_comparisons=True)
    assert [item["code"] for item in result["items"]] == ["change"]
    assert result["items"][0]["base_metric_code"] == "base"
    assert result["items"][0]["comparison_period"] == "yoy"
    assert not result["comparison_items"]
    for ambiguous in [metric("other-base", "当日数"), metric("other-change", "较同期")]:
        _, invalid = bind([base, change, ambiguous], ["change"], include_comparisons=True)
        assert "base_metric_code" not in invalid["items"][0]
        assert not invalid["comparison_items"]


def test_source_raw_amount_exposes_its_registered_difference_to_planning_and_followup():
    raw = {"value_policy": "source_raw_v1", "unit": None}
    items = [
        metric("base", "当日数", **raw), metric("reported-difference", "较上月", **raw),
        metric("reported-rate", "较上月增幅", **raw),
        metric("other-source", "较同期", source_metric_code="another", **raw),
        metric("legacy-period", "较年初"),
    ]
    semantics, result = bind(items, ["base"], include_comparisons=True)

    for candidates in (result["comparison_items"], semantics.comparison_candidates(result["items"])):
        assert [(item["code"], item["base_metric_code"], item["comparison_period"])
                for item in candidates] == [("reported-difference", "base", "mom")]
        assert semantics.resolve(candidates[0]["binding_ref"])["code"] == "reported-difference"


def test_source_raw_ambiguous_base_or_period_is_not_a_comparison_binding():
    raw = {"value_policy": "source_raw_v1", "unit": None}
    base = metric("base", "当日数", **raw)
    diff = metric("difference", "较上月", **raw)
    for duplicate in [metric("same-base", "当日数", **raw), metric("second-diff", "较上月", **raw)]:
        semantics, result = bind([base, diff, duplicate], ["base"], include_comparisons=True)
        assert not result["comparison_items"]
        assert not semantics.comparison_candidates(result["items"])


def test_question_growth_rates_keep_separate_signed_units_and_preserve_raw_values():
    items = [
        metric("base", "当日数"), metric("change", "较同期"),
        metric("annual", "较同期增幅", unit="%"),
        metric("quarter", "较上季增幅", unit=None),
        metric("month", "较上月增幅", unit="％"),
        metric("year-start", "较年初增幅", unit=None, value_policy="source_raw_v1"),
    ]
    _, previous = bind(items, ["base"], include_comparisons=True)
    semantics, result = bind(
        items, ["base"], include_comparisons=True, include_growth_rates=True,
    )
    rates = {item["code"]: item for item in result.pop("growth_rate_items")}
    assert result == previous
    assert [row["code"] for row in result["comparison_items"]] == ["change"]
    assert set(rates) == {"annual", "quarter", "month", "year-start"}
    for code, rate in rates.items():
        assert rate["base_metric_code"] == "base"
        assert semantics.resolve(rate["binding_ref"])["code"] == code
        assert rate["value_encoding"] is None
    assert rates["quarter"]["unit"] is None
    assert rates["annual"]["unit"] == "%"
    assert rates["year-start"]["value_policy"] == "source_raw_v1"
    assert semantics.comparison_candidates(result["items"]) == result["comparison_items"]


def test_growth_rates_exclude_ambiguous_or_mismatched_catalog_records():
    base = metric("base", "当日数")
    rate = metric("quarter", "较上季增幅", unit="%")
    items = [
        base, rate, metric("other-annual", "较同期增幅", source_metric_code="other", unit="%"),
        metric("other-month", "较上月增幅", base_name="其他费用", unit="%"),
        metric("wrong-unit", "较年初增幅"), metric("rank", "较同期增幅排名", unit="名"),
    ]
    _, result = bind(items, ["base"], include_growth_rates=True)
    assert [item["code"] for item in result["growth_rate_items"]] == ["quarter"]
    for duplicate in [metric("another", "当日数"), metric("extra", "较上季增幅", unit=None)]:
        _, ambiguous = bind([*items, duplicate], ["base"], include_growth_rates=True)
        assert not ambiguous["growth_rate_items"]
    _, standalone = bind(items, ["quarter", "missing"], include_growth_rates=True)
    assert not standalone["growth_rate_items"]


def test_topic_candidates_also_include_reported_change_from_year_start():
    items = [metric("base", "当日数"), metric("year", "较年初"), metric("foreign", "较年初")]
    semantics, _ = bind(items, ["base"])
    family = {"topic": "cost", "metric_id": "expense"}
    change = {**family, "comparison": "ytd", "comparison_role": "difference"}
    semantics.topic_attributes = {
        "base": {"analysis_hint": family},
        "year": {"analysis_hint": change},
        "foreign": {"analysis_hint": {**change, "metric_id": "income"}},
    }
    base = semantics.descriptor("base")
    entries = semantics.comparison_candidates([base])
    assert [semantics.resolve(item["binding_ref"])["code"] for item in entries] == ["year"]
    assert not semantics.comparison_candidates([base, semantics.descriptor("year")])
