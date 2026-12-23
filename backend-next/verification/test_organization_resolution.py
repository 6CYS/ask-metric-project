"""机构逐项解析及权限投影。使用隔离目录，不读取业务数据。"""

from contextlib import nullcontext
from types import SimpleNamespace

import pytest

from ask_metric.api.routes.business_context import (
    ResolveFieldRequest,
    _resolve_organization_field,
    resolve_field,
)
from ask_metric.application.field_resolution import resolve_catalog_field
from ask_metric.domain.organization_scope import OrganizationScopeError
from ask_metric.domain.semantics import OrganizationCatalogItem

A = OrganizationCatalogItem(code="001", name="测试青松农村商业银行", aliases=["青松银行", "青松"])
B = OrganizationCatalogItem(code="002", name="测试万里农村商业银行", aliases=["万里银行"])
HIDDEN = OrganizationCatalogItem(code="secret", name="受限机构正式名", aliases=["乙方银行"])


def resolve(raw, *, question=None, suggested=None, catalog=(A, B), allowed=None):
    return _resolve_organization_field(
        raw,
        source_question=question,
        suggested=suggested,
        all_items=list(catalog),
        items=list(catalog if allowed is None else allowed),
    )


@pytest.mark.parametrize("unknown_index", [0, 1, 2])
@pytest.mark.parametrize("formal", [True, False])
def test_mixed_names_retain_identity_and_source_by_position(unknown_index, formal):
    original = ["青松银行", "万里银行"]
    raw = [A.name, B.name] if formal else original.copy()
    for values in (raw, original):
        values.insert(unknown_index, "未登记银行")
    result = resolve(raw, question="我能问" + "和".join(original) + "的哪些数据？")
    meta = result["metadata"]
    assert result["status"] == "needs_confirmation"
    assert meta["partialMembers"] == {"codes": [A.code, B.code], "names": [A.name, B.name]}
    assert [issue["rawValueIndex"] for issue in meta["issues"]] == [unknown_index]
    members = meta["members"]
    assert [m["rawValueIndex"] for m in members] == [0, 1, 2]
    assert [m["rawValue"] for m in members] == raw
    assert [m["source_excerpt"] for m in members] == original
    pending = members[unknown_index]
    assert pending["status"] == "needs_confirmation"
    assert not {"code", "name", "match_kind"}.intersection(pending)
    known = [m for m in members if m["status"] == "resolved"]
    assert [(m["code"], m["name"], m["match_kind"]) for m in known] == [
        (A.code, A.name, "exact"),
        (B.code, B.name, "exact"),
    ]


def test_duplicates_keep_each_match_and_deduplicate_legacy_result():
    raw = [A.code, A.name, "青松银行", "青松本级", "万里农村"]
    result = resolve(raw)
    meta = result["metadata"]
    assert result["value"] == {"codes": [A.code, B.code], "names": [A.name, B.name]}
    assert meta["resolution_source"] == "contains"
    assert [m["match_kind"] for m in meta["members"]] == ["exact"] * 4 + ["contains"]
    assert [m["code"] for m in meta["members"]] == [A.code] * 4 + [B.code]
    assert not any("source_excerpt" in m for m in meta["members"])


def test_correction_is_still_visible_in_mixed_results():
    typo = "青淞银行"
    for raw in ([typo], [typo, "未登记银行", A.name]):
        meta = resolve(raw)["metadata"]
        assert meta["members"][0]["match_kind"] == "corrected"
        assert meta["corrections"] == [
            {"raw": typo, "corrected_name": A.name, "corrected_code": A.code}
        ]
    assert meta["members"][2]["match_kind"] == "exact"
    assert meta["partialMembers"]["codes"] == [A.code]


def test_source_codes_are_not_individual_evidence():
    meta = resolve([B.name], question="查青松银行的余额")["metadata"]
    assert meta["source_codes"] == [A.code]
    assert "source_excerpt" not in meta["members"][0]
    shared = B.model_copy(update={"aliases": ["青松银行"]})
    meta = resolve([A.name], question="青松银行", catalog=[A, shared])["metadata"]
    assert "source_excerpt" not in meta["members"][0]


def test_multiple_unique_aliases_still_ground_one_formal_identity():
    for raw in ([A.name, B.name], [A.code, B.name], ["青松", B.name]):
        meta = resolve(raw, question="青松银行、青松、万里银行能查几家？")["metadata"]
        assert meta["members"][0]["source_excerpt"] == ("青松" if raw[0] == "青松" else "青松银行")
        assert meta["members"][1]["source_excerpt"] == "万里银行"


@pytest.mark.parametrize("separate", ["", "、青松银行", "、青松"])
def test_nested_source_is_not_an_omission_unless_independently_mentioned(separate):
    raw = ["青松银行上海分行", "万里银行"]
    meta = resolve(raw, question=f"青松银行上海分行、万里银行{separate}能查几家？")["metadata"]
    assert meta["members"][0]["status"] != "resolved"
    assert meta["members"][0]["source_excerpt"] == raw[0]
    assert set(meta["source_codes"]) == {A.code, B.code}
    assert meta.get("pending_source_codes", []) == ([] if separate else [A.code])


def test_a_whole_sentence_cannot_hide_multiple_mentions():
    raw = "青松银行和万里银行"
    meta = resolve([raw], question=raw)["metadata"]
    assert "pending_source_codes" not in meta


def test_permission_projection_keeps_only_visible_facts_and_candidate_count():
    catalog = [A, B, HIDDEN]
    for raw in (["乙方银行"], [A.name, "乙方银行"]):
        with pytest.raises(OrganizationScopeError) as denied:
            resolve(raw, catalog=catalog, allowed=[A])
        assert denied.value.status_code == 403
    result = resolve(
        ["青松银行", "乙方银行", "未登记银行"],
        question="青松银行、乙方银行及未登记银行",
        catalog=catalog,
        allowed=[A],
    )
    meta = result["metadata"]
    assert HIDDEN.code not in str(result) and HIDDEN.name not in str(result)
    assert meta["source_codes"] == [A.code]
    assert meta["partialMembers"]["codes"] == [A.code]
    assert meta["pendingRawValues"] == [A.code, "乙方银行", "未登记银行"]
    assert [i["rawValueIndex"] for i in meta["issues"]] == [1, 2]
    assert meta["members"][1]["status"] == "not_found"
    assert meta["candidate_count"] == len(result["candidates"])
    assert all(hit["code"] == A.code for hit in result["candidates"])


def test_hidden_correction_and_candidates_do_not_escape():
    result = resolve(["青淞银行", "未登记银行"], catalog=[A, B], allowed=[])
    assert result["status"] == "not_found"
    assert result["candidates"] == []
    meta = result["metadata"]
    assert meta["candidate_count"] == 0
    assert "corrections" not in meta and "partialMembers" not in meta
    assert all("code" not in m and "name" not in m for m in meta["members"])


def test_ambiguous_identity_does_not_become_exact_after_permission_filtering():
    shared = HIDDEN.model_copy(update={"aliases": ["青松银行"]})
    result = resolve(["青松银行"], catalog=[A, shared], allowed=[A])
    assert result["status"] == "ambiguous"
    assert result["metadata"]["candidate_count"] == 1
    assert "code" not in result["metadata"]["members"][0]
    assert shared.code not in str(result)


def test_preferred_suggestion_only_applies_to_unresolved_index():
    result = resolve(
        ["青松银行", "未登记银行"], suggested=[{"code": B.code, "excerpt": "未登记银行"}]
    )
    assert result["metadata"]["partialMembers"]["codes"] == [A.code]
    assert "code" not in result["metadata"]["members"][1]
    preferred = [hit for hit in result["candidates"] if hit.get("preferred")]
    assert [(h["metadata"]["rawValueIndex"], h["code"]) for h in preferred] == [(1, B.code)]


def test_suggestion_only_is_checked_against_its_own_excerpt():
    result = resolve(
        [],
        question="青松银行和万里银行",
        suggested=[
            {"code": A.code, "excerpt": "万里银行"},
            {"code": B.code, "excerpt": "青松银行"},
        ],
    )
    assert result["status"] == "needs_confirmation"
    assert not any("code" in m for m in result["metadata"]["members"])
    assert "value" not in result and "partialMembers" not in result["metadata"]


@pytest.mark.parametrize("swap_both", [False, True])
def test_crossed_suggestions_cannot_overwrite_grounded_raw_names(swap_both):
    hints = [{"code": A.code, "excerpt": "万里银行"}]
    if swap_both:
        hints.append({"code": B.code, "excerpt": "青松银行"})
    result = resolve([A.name, B.name], question="青松银行和万里银行", suggested=hints)
    assert result["value"]["codes"] == [A.code, B.code]
    assert [m["source_excerpt"] for m in result["metadata"]["members"]] == [
        "青松银行",
        "万里银行",
    ]


def test_shorter_name_inside_hidden_branch_is_not_a_valid_source():
    branch = HIDDEN.model_copy(update={"name": "青松银行分行"})
    args = dict(catalog=[A, branch], allowed=[A], question="青松银行分行")
    hint = {"code": A.code, "excerpt": "青松银行"}
    result = resolve([], suggested=[hint], **args)
    assert result["status"] == "needs_confirmation"
    assert "source_excerpt" not in result["metadata"]["members"][0]
    assert "value" not in result and branch.code not in str(result)
    literal = resolve(["青松银行"], **args)
    assert literal["metadata"]["source_codes"] == []
    assert "source_excerpt" not in literal["metadata"]["members"][0]
    # 短名在同一问题另一处独立出现时仍有依据。
    args["question"] += "和青松银行"
    assert resolve([], suggested=[hint], **args)["value"]["codes"] == [A.code]


def test_exact_and_pre_corrected_formal_names_are_not_all_corrections():
    meta = resolve([A.name, B.name], question="青淞银行和万里银行")["metadata"]
    assert [m["match_kind"] for m in meta["members"]] == ["corrected", "exact"]
    assert [c["corrected_code"] for c in meta["corrections"]] == [A.code]
    assert meta["members"][1]["source_excerpt"] == "万里银行"
    reverse = resolve([B.name, A.name], question="青淞银行和万里银行")["metadata"]
    assert reverse["extractedRawValues"] == ["万里银行", "青淞银行"]
    repeated = resolve([A.name], question="青松银行，还是青松银行")["metadata"]
    assert repeated["members"][0]["source_excerpt"] == "青松银行"


def test_typo_in_suggested_name_preserves_correction_as_well_as_model_origin():
    meta = resolve([], suggested=[{"name": "青淞银行"}])["metadata"]
    assert meta["resolution_source"] == "model_inferred"
    assert meta["members"][0]["match_kind"] == "corrected"
    assert meta["corrections"][0]["raw"] == "青淞银行"


def test_explicit_typo_excerpt_survives_unknown_sibling():
    result = resolve(
        [A.name, "未登记银行"],
        question="青淞银行和未登记银行",
        suggested=[{"code": A.code, "excerpt": "青淞银行"}],
    )
    meta = result["metadata"]
    assert meta["members"][0]["match_kind"] == "corrected"
    assert meta["members"][0]["source_excerpt"] == "青淞银行"
    assert meta["members"][0]["rawValue"] == A.name
    assert meta["source_codes"] == [A.code]


def test_pure_suggestion_and_rebound_name_preserve_their_distinct_sources():
    result = resolve([], question="青松银行", suggested=[{"code": B.code, "excerpt": "青松银行"}])
    assert result["value"]["codes"] == [A.code]
    assert result["metadata"]["resolution_source"] == "corrected"
    assert result["metadata"]["members"][0]["source_excerpt"] == "青松银行"
    assert result["metadata"]["corrections"][0]["corrected_code"] == A.code

    result = resolve(
        [B.name], question="青松银行", suggested=[{"code": B.code, "excerpt": "青松银行"}]
    )
    member = result["metadata"]["members"][0]
    assert member["rawValue"] == B.name
    assert member["source_excerpt"] == "青松银行"
    assert member["code"] == A.code


def test_suggestion_only_can_mix_grounded_and_missing_evidence():
    result = resolve(
        [],
        question="青松银行",
        suggested=[{"code": A.code, "excerpt": "青松银行"}, {"code": B.code}],
    )
    meta = result["metadata"]
    assert meta["partialMembers"]["codes"] == [A.code]
    assert meta["members"][0]["match_kind"] == "model_inferred"
    assert meta["members"][1]["status"] == "needs_confirmation"
    assert "code" not in meta["members"][1]
    assert all(c["metadata"]["rawValueIndex"] == 1 for c in result["candidates"])


def test_automatic_correction_links_the_actual_source_excerpt():
    meta = resolve([A.name], question="青 淞银行")["metadata"]
    assert meta["resolution_source"] == "corrected"
    assert meta["members"][0]["match_kind"] == "corrected"
    assert meta["members"][0]["source_excerpt"] == "青 淞银行"
    assert meta["corrections"][0]["raw"] == "青 淞银行"


def test_candidates_are_filtered_before_the_response_limit():
    many = [
        OrganizationCatalogItem(code=str(i), name=f"分行{i}", aliases=["同名"]) for i in range(1002)
    ]
    restricted = resolve(["同名"], catalog=many, allowed=many[-1:])
    assert restricted["status"] == "ambiguous"
    assert restricted["metadata"]["candidate_count"] == 1
    assert [hit["code"] for hit in restricted["candidates"]] == [many[-1].code]
    full = resolve(["同名"], catalog=many)
    assert len(full["candidates"]) == 1000
    assert full["metadata"]["candidate_count"] == len(many)


@pytest.mark.parametrize("submitted", [A.code, A.name, "青松银行"])
@pytest.mark.parametrize("raw", ["我行", "本行", "我们行", "我们银行"])
def test_self_reference_is_grounded_when_agent_submits_an_identity(submitted, raw):
    uow = nullcontext()
    uow.organization_catalog = SimpleNamespace(list_enabled=lambda: [A, B])
    for question, names in [
        (f"{raw}和万里银行余额对比", [submitted, B.name]),
        (f"除{raw}外的机构余额排名", [submitted]),
    ]:
        result = resolve_field(
            ResolveFieldRequest(entity="organization", raw_values=names, source_question=question),
            actor=SimpleNamespace(org_id=A.code),
            uow=uow,
            permissions=SimpleNamespace(authorized_org_codes=lambda **_: {A.code, B.code}),
        )
        meta = result["metadata"]
        assert meta["members"][0]["source_excerpt"] == raw
        assert meta["members"][0]["code"] == A.code
        assert meta["members"][0]["match_kind"] == "exact"
        assert A.code in meta["source_codes"]
        if len(names) > 1:
            assert meta["members"][1]["source_excerpt"] == "万里银行"


@pytest.mark.parametrize("question", ["除东京银行外", "除我行科技银行外", "除万里银行外"])
def test_account_identity_is_not_its_own_evidence(question):
    other = OrganizationCatalogItem(code="other", name="我行科技银行")
    uow = nullcontext()
    uow.organization_catalog = SimpleNamespace(list_enabled=lambda: [A, B, other])
    result = resolve_field(
        ResolveFieldRequest(entity="organization", raw_values=[A.code], source_question=question),
        actor=SimpleNamespace(org_id=A.code),
        uow=uow,
        permissions=SimpleNamespace(authorized_org_codes=lambda **_: {A.code, B.code, other.code}),
    )
    assert A.code not in result["metadata"]["source_codes"]
    assert "source_excerpt" not in result["metadata"]["members"][0]
    assert "我行" not in A.aliases


@pytest.mark.parametrize("available", [False, True])
def test_account_reference_does_not_discard_other_members(available):
    repo = SimpleNamespace(list_enabled=lambda: [A, B])
    uow = nullcontext()
    uow.organization_catalog = repo
    result = resolve_field(
        ResolveFieldRequest(entity="organization", raw_values=["我行", "万里银行"]),
        actor=SimpleNamespace(org_id=A.code if available else "missing"),
        uow=uow,
        permissions=SimpleNamespace(authorized_org_codes=lambda **_: {A.code, B.code}),
    )
    meta = result["metadata"]
    assert meta["members"][1]["code"] == B.code
    if available:
        assert result["value"]["codes"] == [A.code, B.code]
    else:
        assert meta["reason"] == "account_organization_unavailable"
        assert "code" not in meta["members"][0]
        assert meta["partialMembers"]["codes"] == [B.code]


@pytest.mark.parametrize("available", [False, True])
@pytest.mark.parametrize("suggested", [False, True])
def test_account_reference_cannot_be_fuzzy_matched_to_another_bank(available, suggested):
    other = OrganizationCatalogItem(code="other", name="第三银行", aliases=["中行"])
    uow = nullcontext()
    uow.organization_catalog = SimpleNamespace(list_enabled=lambda: [A, other])
    result = resolve_field(
        ResolveFieldRequest(
            entity="organization",
            source_question="本行",
            raw_values=[] if suggested else ["本行"],
            suggested=[{"name": "本行", "excerpt": "本行"}] if suggested else None,
        ),
        actor=SimpleNamespace(org_id=A.code if available else "missing"),
        uow=uow,
        permissions=SimpleNamespace(authorized_org_codes=lambda **_: {A.code, other.code}),
    )
    meta = result["metadata"]
    assert meta["source_codes"] == ([A.code] if available else [])
    if available:
        assert result["value"]["codes"] == [A.code]
    else:
        assert result["status"] == "not_found"
        assert not result["candidates"] and "code" not in meta["members"][0]


@pytest.mark.parametrize("hidden_value", [HIDDEN.code, HIDDEN.name])
def test_hidden_code_or_formal_name_from_model_is_not_the_users_input(hidden_value):
    result = resolve(
        [A.name, hidden_value, "未登记银行"],
        question="青松银行、乙方银行和未登记银行",
        catalog=[A, HIDDEN],
        allowed=[A],
    )
    assert HIDDEN.code not in str(result) and HIDDEN.name not in str(result)
    assert result["metadata"]["members"][1]["status"] == "not_found"


@pytest.mark.parametrize("with_other", [False, True])
@pytest.mark.parametrize("available", [False, True])
def test_account_reference_with_a_prefilled_formal_name(available, with_other):
    other = OrganizationCatalogItem(code="other", name="第三银行")
    uow = nullcontext()
    uow.organization_catalog = SimpleNamespace(list_enabled=lambda: [A, B, other])
    result = resolve_field(
        ResolveFieldRequest(
            entity="organization",
            source_question="本行和青松银行" if with_other else "本行",
            raw_values=[B.name, A.name] if with_other else [B.name],
            suggested=[{"code": B.code, "excerpt": "本行"}],
        ),
        actor=SimpleNamespace(org_id=other.code if available else "missing"),
        uow=uow,
        permissions=SimpleNamespace(authorized_org_codes=lambda **_: {A.code, B.code, other.code}),
    )
    meta = result["metadata"]
    if available:
        assert result["value"]["codes"] == ([other.code, A.code] if with_other else [other.code])
    else:
        assert result["status"] == "not_found"
        assert meta["reason"] == "account_organization_unavailable"
        assert "code" not in meta["members"][0]
        assert meta.get("partialMembers", {}).get("codes", []) == ([A.code] if with_other else [])


def test_metric_resolution_does_not_gain_organization_metadata():
    result = resolve_catalog_field("metric", ["无此指标"], [])
    assert "members" not in result["metadata"]
