"""比较候选只取自已启用的正式目录，并由同一用户绑定签发。"""

from datetime import date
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


def drill_catalog(*, omit=(), duplicate=None, children=("left", "right"),
                  kind="classification", status="approved"):
    items = [
        metric(base + suffix, basis, source_metric_code=base, base_name=base + "金额")
        for base in ("parent", "left", "right", "extra")
        for suffix, basis in (("", "当日数"), ("-a", "较同期"), ("-b", "较上月"))
        if base + suffix not in omit
    ]
    if duplicate:
        item = next(item for item in items if item.code == duplicate)
        items.append(item.model_copy(update={"code": "duplicate"}))
    groups = [children] if kind != "classification" else [[child] for child in children]
    relations = [
        {"id": str(i), "parent": "parent", "children": group, "kind": kind,
         "status": status, "source": "经营指标业务下钻关系"}
        for i, group in enumerate(groups)
    ]
    return MetricSemantics(
        items, actor_id="user", secret="test", topics={},
        extensions_document={"relations": relations},
    )


def test_inquiry_returns_signed_direct_changes_without_adding_unqueried_values():
    from test_inquiry_analysis import request, setup_service

    semantics = drill_catalog(status="draft")
    service, _, _ = setup_service()
    payload = request(semantics, code="parent-a")
    ref = payload.plan.steps[0].metric_refs[0]
    fact = {
        "fact_id": "one", "binding_ref": ref, "metric_code": "parent-a", "role": "current",
        "org_code": "A", "org_name": "甲行", "date": "2026-10-26", "value": "0", "unit": "元",
    }
    state = {"query_count": 1, "completed_steps": {
        "s1": {"step_id": "s1", "answers": ["q1"], "facts": [fact], "calculations": [],
               "observations": [], "tasks": [], "gaps": []},
    }}
    result = service._finish({
        "state": state, "payload": payload, "run_id": "analysis:drill",
        "bindings": {ref: semantics.resolve(ref)}, "org_codes": ["A"],
        "org_names": {"A": "甲行"}, "today": date(2026, 10, 26), "semantics": semantics,
    })
    assert {item["metric_code"] for item in result["rows"]} == {"parent-a"}
    assert result["query_count"] == 1
    assert {(semantics.resolve(row["binding_ref"])["code"], row["comparison_period"],
             row["comparison_parent_code"], row["base_metric_code"])
            for row in result["followup_metrics"]} == {
        ("left-a", "yoy", "parent-a", "left"), ("right-a", "yoy", "parent-a", "right"),
    }


def test_direct_change_hints_respect_existing_selection_and_remaining_slots():
    semantics = drill_catalog(kind="composition")
    parents = [semantics.descriptor(code) for code in ("parent-a", "parent-b")]
    assert not semantics.child_comparison_candidates(parents, set(), 1)
    hints = semantics.child_comparison_candidates(parents, {"left-a", "right-b"}, 2)
    assert [(item["code"], item["comparison_parent_code"]) for item in hints] == [
        ("right-a", "parent-a"), ("left-b", "parent-b"),
    ]


def test_navigation_keeps_all_direct_children_or_none_when_space_is_insufficient():
    semantics = drill_catalog(children=("right", "left", "extra"))
    parents = [semantics.descriptor("parent-b")]
    assert not semantics.child_comparison_candidates(parents, set(), 2)
    hints = semantics.child_comparison_candidates(parents, set(), 3)
    assert {row["base_metric_code"] for row in hints} == {"right", "left", "extra"}
    assert all(row["comparison_parent_code"] == "parent-b" for row in hints)
    assert all(row["comparison_period"] == "mom" for row in hints)


def test_incomplete_or_ambiguous_direct_changes_are_not_suggested():
    for options in (
        {"kind": "ratio"}, {"status": "retired"},
        {"children": ("left", "right", "extra"), "omit": ("extra-a",)},
        {"omit": ("right-a",)}, {"omit": ("left",)}, {"duplicate": "parent"},
        {"duplicate": "left"}, {"duplicate": "parent-a"}, {"duplicate": "right-a"},
    ):
        semantics = drill_catalog(**options)
        parents = [semantics.descriptor("parent-a")]
        assert not semantics.child_comparison_candidates(parents, set(), 2), options


def test_batch_resolution_is_exact_authorized_and_never_signs_ambiguous_names():
    source = [
        metric("base", "当日数", aliases=["支出期末", "共同名称"]),
        metric("change", "较同期", aliases=["共同名称"]),
    ]
    semantics, bound = bind(source, ["支出期末", "共同名称", "没有此项", "change"], resolve_terms=True)
    assert [semantics.resolve(row["binding_ref"])["code"] for row in bound["items"]] == ["base", "change"]
    first, conflict, unknown, code = bound["term_matches"]
    assert first["code"] == "base" and code["code"] == "change"
    assert "code" not in conflict and [item["code"] for item in conflict["candidates"]] == ["base", "change"]
    assert not any("binding_ref" in row for row in conflict["candidates"])
    assert "code" not in unknown and not unknown.get("candidates")
    assert not bind(source, ["支出期末"])[1]["items"]
