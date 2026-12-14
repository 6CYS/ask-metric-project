"""报告来源容量覆盖宿主有界调查；合成回执只用于隔离契约验证。"""

from copy import deepcopy
from types import SimpleNamespace
from unittest.mock import Mock, call

import pytest
from pydantic import ValidationError
from test_analysis_report_claims import evidence

from ask_metric.application.analysis_report import AnalysisReportRequest, compose_analysis_report
from ask_metric.core.errors import ApplicationError


def setup_report_sources(count, mode, *, historical=False):
    sources = {}
    paragraphs = []
    for index in range(1, count + 1):
        source = evidence()
        run_ref, org_code, org_name = f"run-{index}", f"O{index}", f"测试机构{index}"
        metric = {**source["metric_descriptors"][0], "unit": "元"}
        atom = {
            **source["evidence_items"][0],
            "ref": f"{run_ref}.total",
            "org_code": org_code,
            "org_name": org_name,
            "value": str(index),
            "display": f"{index}元",
            "unit": "元",
        }
        source.update(
            run_ref=run_ref,
            execution_mode="inquiry",
            scope_id=f"history-{index}" if historical else "current-turn",
            org_codes=[org_code],
            org_names=[org_name],
            metric_descriptors=[metric],
            evidence_items=[atom],
            rows=[
                {
                    "metric_name": metric["name"],
                    "org_name": org_name,
                    "stat_date": atom["date"],
                    "metric_value": atom["display"],
                    "value_role": "current",
                }
            ],
            row_count=1,
        )
        source["plan"]["steps"][0]["metric_refs"] = [metric["binding_ref"]]
        sources[run_ref] = source
        paragraphs.append(f"{org_name}存款余额为{{{{{atom['ref']}}}}}。")
    service = SimpleNamespace(
        authorized_evidence=Mock(side_effect=lambda _actor, ref: deepcopy(sources[ref])),
        semantics=lambda _actor, **_scope: SimpleNamespace(
            resolve=lambda _ref: None,
            items={"total": SimpleNamespace(name="各项存款余额当日数")},
        ),
    )
    payload = {
        "run_refs": list(sources),
        "context_run_refs": list(sources) if historical else [],
        "focus_refs": [source["evidence_items"][0]["ref"] for source in sources.values()]
        if historical
        else [],
        "summary": "" if mode == "fallback" else "\n\n".join(paragraphs),
        "preview": mode == "preview",
        "fallback": mode == "fallback",
    }
    return sources, service, payload


@pytest.mark.parametrize("count", [13, 64])
@pytest.mark.parametrize("mode", ["preview", "final", "fallback"])
def test_independent_runs_preserve_every_source_and_fact(count, mode):
    sources, service, payload = setup_report_sources(count, mode)
    original = deepcopy(sources)
    actor = object()

    result = compose_analysis_report(service, actor, AnalysisReportRequest.model_validate(payload))

    assert result["status"] == "succeeded"
    assert service.authorized_evidence.call_args_list == [call(actor, ref) for ref in sources]
    assert sources == original
    body = result["preview_text"] if mode == "preview" else result["report"]["summary"]
    for index in range(1, count + 1):
        assert f"测试机构{index}" in body
        assert f"为{index}元。" in body
    if mode == "preview":
        assert result["kind"] == "analysis_report_preview"
    else:
        assert result["run_refs"] == list(sources)
        assert result["row_count"] == count
        assert {atom["ref"] for atom in result["evidence_items"]} == {
            f"{ref}.total" for ref in sources
        }
        assert all(item["status"] == "covered" for item in result["report"]["requirement_coverage"])


@pytest.mark.parametrize("mode", ["preview", "final", "fallback"])
def test_context_source_capacity_matches_report_capacity(mode):
    sources, service, payload = setup_report_sources(64, mode, historical=True)

    result = compose_analysis_report(
        service, object(), AnalysisReportRequest.model_validate(payload)
    )

    assert result["status"] == "succeeded"
    assert service.authorized_evidence.call_count == len(sources)
    if mode != "preview":
        assert result["run_refs"] == list(sources)
        assert result["row_count"] == len(sources)


@pytest.mark.parametrize("count", [81, 85, 288])
def test_report_focus_refs_accepts_multiple_chart_selections(count):
    refs = [f"run-1.fact-{index}" for index in range(count)]

    request = AnalysisReportRequest.model_validate({
        "run_refs": ["run-1"], "context_run_refs": ["run-1"], "focus_refs": refs,
    })

    assert request.focus_refs == refs


def multi_chart_report_sources(*, historical, fallback):
    sources, service, payload = setup_report_sources(
        5, "fallback" if fallback else "final", historical=historical,
    )
    paragraphs, focus_refs = [], []
    for source in sources.values():
        original = deepcopy(source)
        source.update(org_codes=[], org_names=[], evidence_items=[], rows=[], row_count=17)
        for index in range(1, 18):
            code = f"{original['org_codes'][0]}-{index}"
            name = f"{original['org_names'][0]}-{index}"
            atom = {
                **original["evidence_items"][0],
                "ref": f"{original['run_ref']}.fact-{index}",
                "org_code": code, "org_name": name, "value": str(index), "display": f"{index}元",
            }
            source["org_codes"].append(code)
            source["org_names"].append(name)
            source["evidence_items"].append(atom)
            source["rows"].append({
                **original["rows"][0], "org_name": name, "metric_value": atom["display"],
            })
            focus_refs.append(atom["ref"])
            paragraphs.append(f"{name}存款余额为{{{{{atom['ref']}}}}}。")
    payload.update(focus_refs=focus_refs, summary="" if fallback else "\n\n".join(paragraphs))
    return sources, service, payload


@pytest.mark.parametrize("historical,fallback", [(True, False), (True, True), (False, True)])
def test_authorized_report_keeps_all_multi_chart_focus_refs(historical, fallback):
    sources, service, payload = multi_chart_report_sources(historical=historical, fallback=fallback)
    original = deepcopy(sources)
    actor = object()

    result = compose_analysis_report(service, actor, AnalysisReportRequest.model_validate(payload))

    assert result["status"] == "succeeded"
    assert service.authorized_evidence.call_args_list == [call(actor, ref) for ref in sources]
    assert result["row_count"] == 85
    assert result["run_refs"] == list(sources)
    assert {atom["ref"] for atom in result["evidence_items"]} == set(payload["focus_refs"])
    assert {row["org_name"]: row["metric_value"] for row in result["rows"]} == {
        atom["org_name"]: atom["display"]
        for source in sources.values() for atom in source["evidence_items"]
    }
    body_refs = {
        ref for paragraph in result["report"]["body_evidence"] for ref in paragraph["evidence_refs"]
    }
    assert body_refs and body_refs <= set(payload["focus_refs"])
    if not fallback:
        assert body_refs == set(payload["focus_refs"])
    for source in sources.values():
        for atom in source["evidence_items"]:
            if atom["ref"] in body_refs:
                assert atom["org_name"] in result["report"]["summary"]
                assert atom["display"] in result["report"]["summary"]
    assert sources == original


@pytest.mark.parametrize("historical,fallback", [(True, False), (True, True), (False, True)])
def test_report_rejects_foreign_focus_ref_with_multi_chart_selection(historical, fallback):
    _, service, payload = multi_chart_report_sources(historical=historical, fallback=fallback)
    payload["focus_refs"][-1] = "foreign.fact"

    with pytest.raises(ApplicationError) as caught:
        compose_analysis_report(service, object(), AnalysisReportRequest.model_validate(payload))

    assert caught.value.code == "ANALYSIS_REPORT_REFERENCE"


@pytest.mark.parametrize("field", ["run_refs", "context_run_refs"])
def test_source_capacity_rejects_65_entries(field):
    _, _, payload = setup_report_sources(1, "final")
    payload[field] = [f"run-{index}" for index in range(65)]

    with pytest.raises(ValidationError) as caught:
        AnalysisReportRequest.model_validate(payload)

    assert [(error["loc"], error["type"]) for error in caught.value.errors()] == [
        ((field,), "too_long")
    ]


@pytest.mark.parametrize("mode", ["preview", "final", "fallback"])
@pytest.mark.parametrize("change", ["conversation", "scope", "duplicate", "conflicting_fact"])
def test_more_sources_preserve_identity_scope_and_conflict_checks(mode, change):
    sources, service, payload = setup_report_sources(13, mode)
    last = sources["run-13"]
    expected = "ANALYSIS_REPORT_SCOPE"
    if change == "conversation":
        last["conversation_id"] = "other-session"
    elif change == "scope":
        last["scope_id"] = "other-turn"
    elif change == "duplicate":
        payload["run_refs"].append("run-1")
    else:
        last.update(org_codes=["O1"], org_names=["测试机构1"])
        last["evidence_items"][0].update(org_code="O1", org_name="测试机构1")
        last["rows"][0]["org_name"] = "测试机构1"
        expected = "ANALYSIS_REPORT_REFERENCE"

    with pytest.raises(ApplicationError) as caught:
        compose_analysis_report(service, object(), AnalysisReportRequest.model_validate(payload))

    assert caught.value.code == expected


@pytest.mark.parametrize("mode", ["preview", "final", "fallback"])
def test_permission_failure_in_later_source_stops_all_delivery_modes(mode):
    sources, service, payload = setup_report_sources(13, mode)

    def authorize(actor, ref):
        if ref == "run-13":
            raise ApplicationError("ANALYSIS_FORBIDDEN", "无权读取分析范围。", status_code=403)
        return deepcopy(sources[ref])

    service.authorized_evidence.side_effect = authorize

    with pytest.raises(ApplicationError) as caught:
        compose_analysis_report(service, object(), AnalysisReportRequest.model_validate(payload))

    assert caught.value.code == "ANALYSIS_FORBIDDEN"
    assert caught.value.status_code == 403
    assert service.authorized_evidence.call_count == 13


@pytest.mark.parametrize("mode", ["preview", "final", "fallback"])
@pytest.mark.parametrize("broken", ["cycle", "missing"])
def test_report_rejects_broken_unselected_dependencies_before_projection(mode, broken):
    sources, service, payload = setup_report_sources(1, mode, historical=True)
    sources["run-1"]["evidence_items"].append({
        "ref": "extra",
        "type": "observation",
        "display": "未选择的观察",
        "input_refs": ["extra" if broken == "cycle" else "missing"],
    })
    with pytest.raises(ApplicationError) as failure:
        compose_analysis_report(service, object(), AnalysisReportRequest(**payload))
    assert failure.value.code == "ANALYSIS_REPORT_REFERENCE"


@pytest.mark.parametrize("mode", ["final", "fallback"])
@pytest.mark.parametrize("same_window", [True, False])
def test_trend_scope_is_shown_only_for_a_shared_verified_window(mode, same_window):
    sources, service, payload = setup_report_sources(2, mode)
    for index, source in enumerate(sources.values()):
        longer = not same_window and index == 1
        source.update(
            date_selection="latest_snapshot",
            requested_start=None,
            requested_end=None,
            trend_windows=[{
                "metric_code": "total",
                "start": "2025-11-01" if longer else "2026-05-01",
                "end": "2026-08-27",
                "months": 10 if longer else 4,
            }],
        )
        source["plan"]["steps"][0]["method"] = "trend"
    payload["concise_incomplete"] = mode == "fallback"
    result = compose_analysis_report(service, object(), AnalysisReportRequest(**payload))
    scope = result["report"]["presentation"]["scope"]
    assert ("2026-05-01至2026-08-27（4个自然月）" in scope) == same_window
    assert ("自然月" in scope) == same_window
    if not same_window:
        assert "实际数据日期" in scope and "最新可用数据" not in scope
        assert "2025-11-01至2026-08-27" in scope and "2026-05-01至2026-08-27" in scope
    assert result["public_answer"].startswith(scope)
    assert result["analysis_date"] == "2026-08-27"


@pytest.mark.parametrize("unfinished", [True, False])
def test_recovery_preserves_verified_observation_without_changing_status_or_unit(unfinished):
    sources, service, payload = setup_report_sources(1, "final")
    source = sources["run-1"]
    source["tasks"] = [{"task_id": "task", "status": "succeeded"}]
    source["rows"][0]["value_role"] = "分析时点"
    if unfinished:
        source.update(
            complete=False,
            inquiry_issues=[{"stage": "coverage", "status": "unfinished"}],
            gaps=["其他统计期尚未核实。"],
        )
    actor = object()
    payload["explicit_comparison_values"] = True
    preview = compose_analysis_report(
        service, actor, AnalysisReportRequest(**{**payload, "preview": True})
    )
    final = compose_analysis_report(service, actor, AnalysisReportRequest(**payload))
    restored = compose_analysis_report(
        service, actor, AnalysisReportRequest(**{
            **payload, "fallback": True, "concise_incomplete": True, "summary": "",
        }),
    )
    history = compose_analysis_report(
        service, actor, AnalysisReportRequest(**{
            **payload, "context_run_refs": ["run-1"], "focus_refs": ["run-1.total"],
        }),
    )
    assert preview["value_presentations"] == final["value_presentations"]
    assert final["value_presentations"] == restored["value_presentations"]
    assert restored["value_presentations"] == history["value_presentations"]
    assert "小于0.01万元" in preview["preview_text"]
    for result in (final, restored, history):
        assert "小于0.01万元" in result["public_answer"]
        assert result["rows"][0]["raw_value"] == "1"
        assert result["analysis_date"] == "2026-08-27"
    assert restored["query_execution"] == final["query_execution"]
    assert ("查询未能全部完成" in restored["public_answer"]) == unfinished
    assert restored["partial_analysis"] is True
