"""排名表的序号与行归属契约；合成回执仅用于隔离校验。"""

import pytest
from test_analysis_filter import ranked_source
from test_analysis_report_claims import institution_evidence, report

from ask_metric.application.analysis_execution import _with_ranking_counts
from ask_metric.core.errors import ApplicationError


def ranking_source():
    source = institution_evidence()
    step = source["plan"]["steps"][0]
    step.update(method="ranking", position="bottom", top_n=2)
    facts = [atom for atom in source["evidence_items"] if atom["ref"] in {"total_mom", "other_mom"}]
    for fact in facts:
        fact["fact_id"] = "fact-" + fact["ref"]
    inputs = [fact["ref"] for fact in facts]
    for rank, fact in enumerate(facts, 1):
        ref = f"rank-{rank}"
        source["observations"].append({
            "ref": ref, "type": "ranking", "metric": "total_mom", "step_id": "s1",
            "rank": rank, "position": "bottom", "date": fact["date"],
            "org_code": fact["org_code"], "fact_refs": [fact["fact_id"]],
            "comparison_fact_refs": [item["fact_id"] for item in facts],
        })
        source["evidence_items"].append({
            "ref": ref, "type": "observation", "judgment_kind": "ranking",
            "rank": rank, "position": "bottom", "date": fact["date"],
            "org_code": fact["org_code"], "input_refs": inputs, "step_ids": ["s1"],
            "display": f"本次机构集合内后序第{rank}位：{fact['org_name']}。",
        })
    return source


def table(first_rank="1", first_ref="total_mom", header="排名（后序）"):
    return (
        f"| {header} | 机构 | 各项存款余额较上月 |\n"
        "|---|---|---|\n"
        f"| {first_rank} | 测试甲农村商业银行 | {{{{{first_ref}}}}} |\n"
        "| 2 | 测试乙农村商业银行 | {{other_mom}} |"
    )


def test_verified_ranking_table_preserves_ordinals_and_includes_rank_evidence():
    result = report(table(), source=ranking_source())
    assert "| 1 | 测试甲农村商业银行 | -3.25亿元 |" in result["report"]["summary"]
    refs = set(result["report"]["body_evidence"][0]["evidence_refs"])
    assert {"rank-1", "rank-2", "total_mom", "other_mom"} <= refs


def cited_table(**kwargs):
    return table(**kwargs).replace("{{total_mom}}", "-3.25亿元{{total_mom|cite}}").replace(
        "{{other_mom}}", "-1.50亿元{{other_mom|cite}}"
    )


def test_cited_values_use_the_same_verified_ranking_as_display_references():
    result = report(cited_table(), source=ranking_source())
    assert "| 1 | 测试甲农村商业银行 | -3.25亿元 |" in result["report"]["summary"]
    refs = set(result["report"]["body_evidence"][0]["evidence_refs"])
    assert {"rank-1", "rank-2", "total_mom", "other_mom"} <= refs


@pytest.mark.parametrize("body", [
    cited_table(first_rank="2"),
    cited_table(header="排名（前序）"),
    cited_table(first_ref="other_mom"),
])
def test_citations_do_not_authorize_wrong_rank_direction_or_institution(body):
    with pytest.raises(ApplicationError) as caught:
        report(body, source=ranking_source())
    assert caught.value.code == "ANALYSIS_REPORT_NUMBER"


@pytest.mark.parametrize("missing_observation", [False, True])
def test_citations_require_rank_evidence_within_the_executed_top_n(missing_observation):
    source = ranking_source()
    if missing_observation:
        source["observations"] = []
    else:
        source["plan"]["steps"][0]["top_n"] = 1
    with pytest.raises(ApplicationError) as caught:
        report(cited_table(), source=source)
    assert caught.value.code == "ANALYSIS_REPORT_NUMBER"


@pytest.mark.parametrize("body,code", [
    (table(first_rank="2"), "ANALYSIS_REPORT_NUMBER"),
    (table(header="排名（前序）"), "ANALYSIS_REPORT_NUMBER"),
    (table(first_ref="personal"), "ANALYSIS_REPORT_NUMBER"),
])
def test_wrong_rank_direction_and_metric_remain_rejected(body, code):
    with pytest.raises(ApplicationError) as caught:
        report(body, source=ranking_source())
    assert caught.value.code == code


def test_table_requires_actual_ranking_observation():
    source = ranking_source()
    source["observations"] = []
    with pytest.raises(ApplicationError) as caught:
        report(table(), source=source)
    assert caught.value.code == "ANALYSIS_REPORT_NUMBER"






def test_ranking_for_another_date_cannot_authorize_table_ordinal():
    source = ranking_source()
    source["observations"][0]["date"] = "2026-08-26"
    with pytest.raises(ApplicationError) as caught:
        report(table(), source=source)
    assert caught.value.code == "ANALYSIS_REPORT_NUMBER"




def test_ranking_table_requires_a_fact_reference_in_its_row():
    body = "| 机构 | 排名 |\n|---|---|\n| 测试甲农村商业银行 | 1 |"
    with pytest.raises(ApplicationError) as caught:
        report(body, source=ranking_source())
    assert caught.value.code == "ANALYSIS_REPORT_NUMBER"


def test_natural_ordinal_does_not_create_implicit_ranking_evidence():
    result = report("测试甲农村商业银行位于本次后序第1位，{{total_mom}}。", source=ranking_source())
    assert "后序第1位" in result["report"]["summary"]
    refs = {ref for item in result["report"]["body_evidence"] for ref in item["evidence_refs"]}
    assert refs == {"total_mom"}


@pytest.mark.parametrize("ordinal", ["第1位", "**第1名**"])
def test_attached_rank_uses_the_verified_position(ordinal):
    body = "测试甲行本次后序" + ordinal + "（{{rank-1}}）。"
    result = report(body, source=ranking_source())["report"]
    assert result["summary"] == "测试甲行本次后序" + ordinal + "。"
    assert {"rank-1", "total_mom", "other_mom"} <= set(result["body_evidence"][0]["evidence_refs"])
    with pytest.raises(ApplicationError, match="不一致"):
        report(body.replace("rank-1", "rank-2"), source=ranking_source())


@pytest.mark.parametrize("preview", [False, True])
@pytest.mark.parametrize(("template", "expected"), [
    ("第{{rank-1}}位（参与排名）", "第1位（参与排名）"),
    ("第{{rank-1}}名", "第1名"),
    ("第**{{rank-1}}**位", "第**1**位"),
    ("{{rank-1}}位", "第1位"),
    ("第{{rank-1}}", "第1名"),
    ("第1位{{rank-1}}", "第1位"),
    ("**第1名** {{rank-1}}", "**第1名**"),
])
def test_verified_ordinal_keeps_one_wrapper_and_its_evidence(template, expected, preview):
    result = report(
        "排名" + template + "。", source=ranking_source(), preview=preview,
        value_formats=[{"ref": "rank-1", "kind": "ranking"}],
    )
    data = result if preview else result["report"]
    assert data["preview_text" if preview else "summary"] == "排名" + expected + "。"
    refs = data["body_evidence"][0]["evidence_refs"]
    assert {"rank-1", "total_mom", "other_mom"} <= set(refs)


@pytest.mark.parametrize("preview", [False, True])
@pytest.mark.parametrize(("template", "code"), [
    ("第2位{{rank-1}}", "ANALYSIS_REPORT_NUMBER"),
    ("第{{rank-1}}万元", "ANALYSIS_REPORT_FORMAT"),
    ("{{rank-1}}家", "ANALYSIS_REPORT_FORMAT"),
])
def test_ordinal_wrapper_never_accepts_a_wrong_number_or_unit(template, code, preview):
    with pytest.raises(ApplicationError) as caught:
        report(
            "排名" + template + "。", source=ranking_source(), preview=preview,
            value_formats=[{"ref": "rank-1", "kind": "ranking"}],
        )
    assert caught.value.code == code


def test_duplicate_ordinal_requires_its_original_ranking_observation():
    source = ranking_source()
    source["observations"] = []
    with pytest.raises(ApplicationError, match="排名依据"):
        report(
            "排名第1名{{rank-1}}。", source=source,
            value_formats=[{"ref": "rank-1", "kind": "ranking"}],
        )


def amount_ranking():
    source = ranking_source()
    step = source["plan"]["steps"][0]
    step["top_n"] = 1
    metric = next(m for m in source["metric_descriptors"] if m["code"] == "total_mom")
    metric["unit"] = "元"
    for row in source["evidence_items"]:
        if row.get("fact_id"):
            row.update(unit="元", step_ids=["s1"])
            row["value"] = "10050.01" if row["org_code"] == "O1" else "10149.99"
    day = source["analysis_date"]
    source["tasks"] = [{
        "task_id": "q1", "status": "succeeded", "truncated": False,
        "request": {"metric_codes": ["total_mom"], "org_codes": source["org_codes"],
                    "time": {"start": day, "end": day}},
    }]
    for key in ("observations", "evidence_items"):
        source[key] = [row for row in source[key] if row["ref"] != "rank-2"]
    return source


@pytest.mark.parametrize("preview", [False, True])
def test_ranking_mean_includes_all_participants_before_rounding_and_top_n(preview):
    source = _with_ranking_counts(amount_ranking())
    body = "本次均值{{rank-1|mean}}万元，较均值差额{{rank-1|difference_from_mean}}。"
    result = report(body, source=source, preview=preview)
    text = result["preview_text"] if preview else result["report"]["summary"]
    assert text == "本次均值1.01万元，较均值差额负值，绝对值小于0.01万元。"
    evidence = result if preview else result["report"]
    refs = evidence["body_evidence"][0]["evidence_refs"]
    assert {"rank-1", "total_mom", "other_mom"} <= set(refs)


@pytest.mark.parametrize("problem", [
    "truncated", "missing", "omitted", "no_group", "mixed_day", "raw", "unknown", "percent",
    "wrong_rank", "wrong_direction",
])
def test_history_revalidates_rank_mean_even_when_old_receipt_has_a_display(problem):
    source = _with_ranking_counts(amount_ranking())
    fact = next(a for a in source["evidence_items"] if a["ref"] == "other_mom")
    rank = next(a for a in source["evidence_items"] if a["ref"] == "rank-1")
    assert rank["mean"] == "1.01万元"
    if problem == "truncated":
        source["tasks"][0]["truncated"] = True
    elif problem == "missing":
        source["evidence_items"].remove(fact)
    elif problem == "omitted":
        rank["input_refs"] = ["total_mom"]
        source["observations"][0]["comparison_fact_refs"] = ["fact-total_mom"]
    elif problem == "no_group":
        source["observations"][0]["comparison_fact_refs"] = []
    elif problem == "mixed_day":
        fact["date"] = "2026-08-26"
    elif problem == "raw":
        fact["value_policy"] = "source_raw_v1"
    elif problem == "unknown":
        fact["unit"] = None
    elif problem == "percent":
        for item in source["metric_descriptors"] + source["evidence_items"]:
            if item.get("unit") == "元":
                item["unit"] = "%"
    elif problem == "wrong_direction":
        source["observations"][0]["position"] = rank["position"] = "top"
    else:
        source["plan"]["steps"][0]["top_n"] = 2
        source["observations"][0]["rank"] = rank["rank"] = 2
    reread = _with_ranking_counts(source)
    for row in reread["observations"] + reread["evidence_items"]:
        assert "mean" not in row and "difference_from_mean" not in row


def test_rank_table_uses_full_precision_for_positive_difference_and_excludes_missing_peer():
    source = amount_ranking()
    source["org_codes"].append("O3")
    source["org_names"].append("缺数行")
    source["plan"]["steps"][0]["position"] = "top"
    source["observations"][0]["position"] = "top"
    for item in source["evidence_items"]:
        if item["ref"] == "rank-1":
            item.update(position="top", higher_count=0, lower_count=1, equal_count=1)
        elif item.get("fact_id"):
            item["value"] = "338271265.42" if item["org_code"] == "O1" else "128728138.73"
    source = _with_ranking_counts(source)
    body = (
        "| 排名 | 均值 | 较均值差额 |\n|---|---|---|\n"
        "| {{rank-1}} | {{rank-1|mean}} | {{rank-1|difference_from_mean}} |"
    )
    result = report(body, source=source, value_formats=[{"ref": "rank-1", "kind": "ranking"}])
    assert "| 第1名 | 23,349.97万元 | 10,477.16万元 |" in result["report"]["summary"]
    with pytest.raises(ApplicationError, match="不一致"):
        report("均值为2.36亿元（{{rank-1|mean}}）。", source=source)


def test_mean_requires_an_authorized_ranking_judgment():
    source = _with_ranking_counts(amount_ranking())
    for ref in ("total_mom", "other_mom"):
        with pytest.raises(ApplicationError):
            report("较均值差额{{" + ref + "|difference_from_mean}}。", source=source)
    source["observations"] = []
    with pytest.raises(ApplicationError):
        report("均值{{rank-1|mean}}。", source=source)


def ranked_detail_source():
    source = ranking_source()
    facts = [atom for atom in source["evidence_items"] if atom.get("fact_id")]
    source["columns"] = ["org_name", "metric_value"]
    source["rows"] = [
        {"metric_code": fact["metric_code"], "metric_name": fact["metric_name"],
         "org_code": fact["org_code"], "org_name": fact["org_name"], "stat_date": fact["date"],
         "metric_value": fact["display"], "value_role": "分析时点"}
        for fact in reversed(facts)
    ]
    return source


@pytest.mark.parametrize("position", ["top", "bottom"])
def test_brief_answer_delivers_all_signed_ranks_in_order_even_when_values_tie(position):
    source = ranked_detail_source()
    source["plan"]["steps"][0]["position"] = position
    for atom in source["evidence_items"]:
        if atom.get("fact_id"):
            atom.update(value="10", display="10元")
        if atom.get("judgment_kind") == "ranking":
            atom["position"] = position
    for item in source["observations"]:
        item["position"] = position
    for row in source["rows"]:
        row["metric_value"] = "10元"
    source["org_codes"].append("O3")
    source["org_names"].append("缺数机构")
    result = report("测试甲的观测值为{{total_mom}}。", source=source)
    assert "rank" in result["columns"]
    assert [(row["org_code"], row["rank"], row["rank_position"]) for row in result["rows"]] == [
        ("O1", 1, position), ("O2", 2, position),
    ]


def test_top_n_leaves_comparison_facts_outside_the_signed_list_unranked():
    source = ranked_detail_source()
    source["plan"]["steps"][0]["top_n"] = 1
    result = report("测试甲的观测值为{{total_mom}}。", source=source)
    assert [(row["org_code"], row.get("rank")) for row in result["rows"]] == [
        ("O1", 1), ("O2", None),
    ]


@pytest.mark.parametrize("disagreement", ["rank", "direction", "cohort"])
def test_conflicting_positions_or_comparison_populations_do_not_define_one_ranking(disagreement):
    source = ranked_detail_source()
    second = source["observations"][1]
    judgment = next(item for item in source["evidence_items"] if item["ref"] == second["ref"])
    if disagreement == "rank":
        second["rank"] = judgment["rank"] = 1
    elif disagreement == "direction":
        steps = source["plan"]["steps"]
        steps.append({**steps[0], "id": "s2", "position": "top"})
        second.update(position="top", step_id="s2")
        judgment.update(position="top", step_ids=["s2"])
    else:
        second["comparison_fact_refs"] = second["fact_refs"]
        judgment["input_refs"] = ["other_mom"]
        second["rank"] = judgment["rank"] = 1
    result = report("测试甲的观测值为{{total_mom}}。", source=source)
    assert "rank" not in result["columns"]
    assert all("rank" not in row for row in result["rows"])


def test_old_or_out_of_population_ordinals_do_not_assign_a_detail_rank():
    source = ranked_detail_source()
    source["observations"][0].pop("rank")
    source["observations"][1]["rank"] = 3
    source["plan"]["steps"][0]["top_n"] = 5
    next(item for item in source["evidence_items"] if item["ref"] == "rank-2")["rank"] = 3
    result = report("测试甲的观测值为{{total_mom}}。", source=source)
    assert "rank" not in result["columns"]
    assert all("rank" not in row for row in result["rows"])


@pytest.mark.parametrize("extra_fact", ["M-D", "M-A", "R-A"])
def test_rank_filter_draft_cannot_add_nonmembers_or_failed_members_to_details(extra_fact):
    _, _, _, source = ranked_source()
    filtered = next(o for o in source["observations"] if o["type"] == "filter")
    fact = next(a for a in source["evidence_items"] if a.get("fact_id") == extra_fact)
    body = "{{" + filtered["ref"] + "}}\n\n补充数值为{{" + fact["ref"] + "}}。"
    result = report(body, source=source)
    assert {row["org_code"] for row in result["rows"]} == {"B", "C"}
    assert "补充取值" not in result["public_answer"]


def test_rank_filter_retains_a_nonmember_with_an_independent_observation_requirement():
    _, _, _, source = ranked_source()
    filtered = next(o for o in source["observations"] if o["type"] == "filter")
    fact = next(a for a in source["evidence_items"] if a.get("fact_id") == "M-D")
    source["plan"]["requirements"].append({"id": "q2", "question": "另查丁行余额"})
    source["plan"]["steps"].append({"id": "observe", "method": "observe",
                                    "metric_refs": ["cash"], "answers": ["q2"]})
    fact["step_ids"].append("observe")
    body = "{{" + filtered["ref"] + "}}\n\n另查余额为{{" + fact["ref"] + "}}。"
    result = report(body, source=source)
    assert {(r["org_code"], r["metric_code"]) for r in result["rows"]} == {
        ("B", "M"), ("B", "R"), ("C", "M"), ("C", "R"), ("D", "M"),
    }
    assert "补充取值" in result["public_answer"]


def test_one_ranking_shared_by_two_filter_requirements_is_not_a_separate_requirement():
    from ask_metric.application.analysis_filter_report import companion_refs

    _, _, _, source = ranked_source()
    rank_step, filter_step = source["plan"]["steps"]
    rank_step["answers"] = ["q1", "q2"]
    source["plan"]["requirements"].append({"id": "q2", "question": "另一个榜内筛选"})
    source["plan"]["steps"].append({**filter_step, "id": "other_filter", "answers": ["q2"]})
    assert companion_refs(source) == (set(), set(), [])


@pytest.mark.parametrize("preview", [False, True])
def test_adjacent_rank_reference_belongs_to_its_own_fact(preview):
    kwargs = {
        "source": ranking_source(), "preview": preview,
        "value_formats": [{"ref": "rank-1", "kind": "ranking"},
                          {"ref": "rank-2", "kind": "ranking"}],
    }
    body = "甲行{{total_mom}}（{{rank-1}}），乙行**{{other_mom}}** ({{rank-2}})。"
    result = report(body, **kwargs)
    text = result["preview_text"] if preview else result["report"]["summary"]
    assert "第1名" in text and "第2名" in text
    with pytest.raises(ApplicationError, match="名次"):
        report(body.replace("rank-2", "rank-1"), **kwargs)
    kwargs["source"]["observations"] = []
    with pytest.raises(ApplicationError, match="名次"):
        report(body, **kwargs)


@pytest.mark.parametrize("preview", [False, True])
def test_attached_formal_rank_is_a_fact_for_the_same_organization_and_day(preview):
    source = institution_evidence()
    source["execution_mode"] = "inquiry"
    balance = next(row for row in source["evidence_items"] if row["ref"] == "total")
    balance.update(unit="元", value="120000", display="12万元")
    source["metric_descriptors"][0]["unit"] = "元"
    metric = {
        "code": "formal_rank", "binding_ref": "formal_rank", "name": "各项存款余额排名",
        "value_basis": "排名", "unit": "名",
    }
    source["metric_descriptors"].append(metric)
    source["plan"]["steps"][0]["metric_refs"].append(metric["binding_ref"])
    rank = dict(
        balance, ref="ordinal", metric_code=metric["code"], metric_name=metric["name"],
        value="3", unit="名", display="第3名",
    )
    source["evidence_items"].append(rank)
    body = "余额{{total}}（{{ordinal}}）。"
    options = dict(
        source=source, preview=preview, explicit_comparison_values=True,
        value_formats=[{"ref": "ordinal", "kind": "ranking"}],
    )
    result = report(body, **options)
    data = result if preview else result["report"]
    assert data["preview_text" if preview else "summary"] == "余额12万元（各项存款余额排名第3名）。"
    assert {"total", "ordinal"} <= set(data["body_evidence"][0]["evidence_refs"])
    rank.update(org_code="O2", org_name=source["org_names"][1])
    for variant in (body, body.replace("{{total}}", "{{total}}（12万元）")):
        with pytest.raises(ApplicationError, match="名次"):
            report(variant, **options)
    source["actual_dates"].append("2026-08-26")
    rank.update(org_code=balance["org_code"], org_name=balance["org_name"], date="2026-08-26")
    with pytest.raises(ApplicationError, match="名次"):
        report(body, **options)


@pytest.mark.parametrize("preview", [False, True])
def test_ranked_display_uses_the_verified_median_and_does_not_repeat_the_observation(preview):
    source = _with_ranking_counts(amount_ranking())
    body = (
        "本期第1位{{rank-1}}，中位数{{rank-1|median}}，"
        "与中位数差额{{rank-1|difference_from_median}}。"
    )
    result = report(body, source=source, preview=preview)
    text = result["preview_text"] if preview else result["report"]["summary"]
    assert text == "本期第1位，中位数1.01万元，与中位数差额负值，绝对值小于0.01万元。"
    source["tasks"][0]["truncated"] = True
    with pytest.raises(ApplicationError):
        report(body, source=_with_ranking_counts(source), preview=preview)


def test_ranking_uses_middle_amount_of_odd_group_not_mean_or_top_n():
    source = amount_ranking()
    other = next(row for row in source["evidence_items"] if row["ref"] == "other_mom")
    extra = dict(other, org_code="O3", ref="third_mom", fact_id="third", value="90000")
    source["org_codes"].append("O3")
    source["observations"][-1]["comparison_fact_refs"].append("third")
    source["evidence_items"].append(extra)
    ranking = next(row for row in source["evidence_items"] if row["ref"] == "rank-1")
    ranking["input_refs"].append("third_mom")
    source = _with_ranking_counts(source)
    observation = next(row for row in source["evidence_items"] if row["ref"] == "rank-1")
    assert observation["median"] == "1.01万元" and observation["median"] != observation["mean"]


def ratio_ranking(encoding="ratio"):
    source = amount_ranking()
    metric = next(m for m in source["metric_descriptors"] if m["code"] == "total_mom")
    metric.update(name="测试比率", unit="%", value_basis="当日数", value_encoding=encoding)
    values = ({"O1": "0.01225", "O2": "0.02445"} if encoding == "ratio"
              else {"O1": "1.225", "O2": "2.445"})
    for fact in source["evidence_items"]:
        if fact.get("fact_id"):
            fact.update(unit="%", metric_name=metric["name"], value=values[fact["org_code"]],
                        display="1.23%" if fact["org_code"] == "O1" else "2.45%")
    return source


@pytest.mark.parametrize("encoding", ["percent", "ratio"])
@pytest.mark.parametrize("preview", [True, False])
def test_ratio_median_uses_original_values_and_difference_is_in_percentage_points(
encoding, preview
):
    source = _with_ranking_counts(ratio_ranking(encoding))
    first = source["observations"][0]
    # 取中间两项原值的平均数，不能先舍入，也不能只取榜单第一位。
    assert first["median"] == "1.84%" and first["difference_from_median"] == "-0.61个百分点"
    assert "mean" not in first and "difference_from_mean" not in first
    text = "中位数{{rank-1|median}}%，本机构减中位数{{rank-1|difference_from_median}}个百分点。"
    result = report(text, source=source, preview=preview)
    actual = result["preview_text"] if preview else result["report"]["summary"]
    assert actual == "中位数1.84%，本机构减中位数-0.61个百分点。"
    for ref, unit in (("median", "万元"), ("median", "个百分点"), ("difference_from_median", "%")):
        with pytest.raises(ApplicationError):
            report("{{rank-1|" + ref + "}}" + unit, source=source, preview=preview)


@pytest.mark.parametrize("issue", ["truncated",
                                   "unknown", "different_encoding", "raw", "wrong_unit",
                                   "growth", "role", "ordinal", "different_day",
                                   "mixed_basis", "mixed_meta", "fact_role", "base", "legacy_base",
                                   "conflict", "period", "member_period", "duplicate",
                                   "missing", "wrong_rank"])
def test_ratio_median_rechecks_source_and_scope_on_read(issue):
    source = _with_ranking_counts(ratio_ranking())
    concept = next(m for m in source["metric_descriptors"] if m["code"] == "total_mom")
    member = next(a for a in source["evidence_items"] if a["ref"] == "other_mom")
    for row in source["observations"] + source["evidence_items"]:
        if row.get("rank"):
            row.update(median="55.55%", difference_from_median="11.11个百分点")
    if issue == "truncated":
        source["tasks"][0]["truncated"] = True
    elif issue == "unknown":
        concept.pop("value_encoding")
    elif issue == "different_encoding":
        member["value_encoding"] = "percent"
    elif issue == "raw":
        member["value_policy"] = "source_raw_v1"
    elif issue == "wrong_unit":
        member["unit"] = "元"
    elif issue == "growth":
        concept["value_basis"] = "较同期增幅"
    elif issue == "role":
        concept["analysis_hint"] = {"comparison_role":"difference","comparison":"mom"}
    elif issue == "fact_role":
        member.update(comparison="mom", comparison_role="rate")
    elif issue == "mixed_basis":
        member.update(value_basis="较同期增幅")
    elif issue == "mixed_meta":
        member.update(metadata_version="previous")
    elif issue == "base":
        member.update(role="base")
    elif issue == "legacy_base":
        member.pop("role", None)
        source["rows"] = [{"org_code": member["org_code"], "metric_code": member["metric_code"],
                           "stat_date": member["date"], "value_role": "比较基期"}]
    elif issue == "conflict":
        source["has_fact_conflicts"] = True
    elif issue == "period":
        concept["comparison"] = "yoy"
    elif issue == "member_period":
        member["comparison_period"] = "yoy"
    elif issue == "duplicate":
        source["evidence_items"].append({**member, "value": "0.912"})
    elif issue == "ordinal":
        concept["quantity_kind"] = "ranking"
    elif issue == "different_day":
        member["date"] = "2026-08-25"
    elif issue == "missing":
        source["evidence_items"].remove(member)
    else:
        source["observations"][0]["rank"] = 2
    checked = _with_ranking_counts(source)
    for row in checked["observations"] + checked["evidence_items"]:
        assert "median" not in row and "difference_from_median" not in row


@pytest.mark.parametrize("source_fn", [ratio_ranking, amount_ranking])
@pytest.mark.parametrize("issue", ["truncated", "step", "repeated_input", "missing_observation",
                                   "wrong_org", "wrong_day", "count_only", "duplicate_fact_id"])
def test_derived_rank_fields_require_a_matching_complete_source_after_read(source_fn, issue):
    source = _with_ranking_counts(source_fn())
    atom = next(item for item in source["evidence_items"] if item["ref"] == "rank-1")
    assert "median" in atom and atom["higher_count"] == 1
    for saved in [atom, *source["observations"]]:
        saved.update(higher_count=27, lower_count=99, equal_count=54)
    if issue == "truncated":
        source["tasks"][0]["truncated"] = True
    elif issue == "step":
        atom["step_ids"] = ["s2"]
    elif issue == "repeated_input":
        atom["input_refs"].append(atom["input_refs"][0])
    elif issue == "missing_observation":
        source["observations"].clear()
    elif issue == "wrong_org":
        atom["org_code"] = "O2"
    elif issue == "wrong_day":
        atom["date"] = "2000-01-02"
    elif issue == "count_only":
        source["observations"].clear()
        for key in ["mean", "median", "difference_from_mean", "difference_from_median"]:
            atom.pop(key, None)
    else:
        member = next(a for a in source["evidence_items"] if a["ref"] == "other_mom")
        source["evidence_items"].append({**member, "ref": "extra", "step_ids": ["s2"]})
    checked = _with_ranking_counts(source)
    for item in checked["observations"] + checked["evidence_items"]:
        assert not {
            "higher_count", "lower_count", "equal_count", "median", "difference_from_median",
            "mean", "difference_from_mean",
        }.intersection(item)


@pytest.mark.parametrize("preview", [True, False])
@pytest.mark.parametrize("with_fact", [True, False])
@pytest.mark.parametrize("stat_first", [True, False])
def test_rank_and_statistics_share_only_their_own_coordinate(preview, with_fact, stat_first):
    source = _with_ranking_counts(ratio_ranking())
    source["execution_mode"] = "inquiry"
    position = "{{rank-1}}"
    stats = "{{rank-1|median}}{{rank-1|difference_from_median}}{{rank-1|higher_count}}"
    tokens = (stats + position) if stat_first else (position + stats)
    body = ("{{total_mom}}" if with_fact else "") + tokens
    result = report(body, source=source, preview=preview, explicit_comparison_values=True,
                    value_formats=[dict(ref="rank-1", kind="ranking")], requested_org_codes=["O1"])
    text = result["preview_text"] if preview else result["report"]["summary"]
    assert all(text.count(content) == 1 for content in (
        "测试甲农村商业银行", "测试比率", "第1名", "1.84%", "-0.61个百分点", "1家",
    ))
    assert ("1.23%" in text) == with_fact
    assert (text.index("1.84%") < text.index("第1名")) == stat_first
    assert "测试乙" not in text and "2.45%" not in text


@pytest.mark.parametrize("conflict", [
    "encoding", "rank", "base", "omitted", "operator", "step_scope", "reduced_scope",
])
def test_invalid_peer_order_cannot_sign_a_position_or_statistics(conflict):
    source = _with_ranking_counts(ratio_ranking())
    order = source["observations"][0]
    position = next(a for a in source["evidence_items"] if a["ref"] == "rank-1")
    other = next(a for a in source["evidence_items"] if a["ref"] == "other_mom")
    if conflict == "encoding":
        other.update(value_encoding="percent", display="0.02%")
    elif conflict == "base":
        other["role"] = "base"
    elif conflict == "omitted":
        position["input_refs"] = ["total_mom"]
        order["comparison_fact_refs"] = ["fact-total_mom"]
    elif conflict in {"step_scope", "reduced_scope"}:
        for item in source["evidence_items"]:
            if item.get("fact_id"):
                item["step_ids"] = ["s2"]
        if conflict == "reduced_scope":
            position["input_refs"] = ["total_mom"]
            order["comparison_fact_refs"] = ["fact-total_mom"]
    elif conflict == "operator":
        position["position"] = order["position"] = "top"
    else:
        position["rank"] = order["rank"] = 2
        source["plan"]["steps"][0]["top_n"] = 2
    refreshed = _with_ranking_counts(source)
    assert not any(a.get("ref") == "rank-1"
                   for a in refreshed["observations"] + refreshed["evidence_items"])
    assert any(a["ref"] == "total_mom" for a in refreshed["evidence_items"])
    assert refreshed["complete"] is False
    assert refreshed["gaps"] and refreshed["inquiry_issues"]
    assert any(a["ref"] == "rank-1" for a in source["evidence_items"])


@pytest.mark.parametrize("preview", [True, False])
@pytest.mark.parametrize("case", [
    "required", "reference", "wrong_target", "other_day", "ambiguous", "omitted",
])
def test_rank_of_a_selected_peer_value_must_be_required_and_unambiguous(preview, case):
    source = _with_ranking_counts(ratio_ranking())
    source["execution_mode"] = "inquiry"
    goal = dict(metric_code="total_mom", ranking=case != "reference",
                org_codes=["O2" if case == "wrong_target" else "O1"])
    if case == "other_day":
        goal["dates"] = ["2025-01-02"]
    if case == "ambiguous":
        source["observations"].append(dict(source["observations"][0], ref="rank-alt"))
        position = next(item for item in source["evidence_items"] if item["ref"] == "rank-1")
        source["evidence_items"].append(dict(position, ref="rank-alt"))
    body = "" if case == "omitted" else "{{total_mom}}"
    body += "{{rank-1|median}}{{rank-1|difference_from_median}}"
    result = report(body, source=source, preview=preview, explicit_comparison_values=True,
                    requested_org_codes=["O1"], required_observations=[goal])
    data = result if preview else result["report"]
    text = data["preview_text"] if preview else data["summary"]
    assert "1.84%" in text and "-0.61个百分点" in text
    assert text.count("第1名") == int(case == "required")
    assert ("1.23%" in text) == (case != "omitted")
    assert "2.45%" not in text
    if case != "wrong_target":
        assert "测试乙" not in text
    if case == "required":
        assert "从低到高" in text
        assert "rank-1" in data["body_evidence"][0]["evidence_refs"]
        if not preview:
            assert not any("名次" in gap for gap in data.get("gaps", []))


@pytest.mark.parametrize("position", ["top", "bottom"])
@pytest.mark.parametrize("explicit", [True, False])
def test_position_text_uses_the_actual_sort_order_for_a_formal_ordinal(position, explicit):
    source = amount_ranking()
    source["execution_mode"] = "inquiry"
    source["plan"]["steps"][0]["position"] = position
    metric = next(m for m in source["metric_descriptors"] if m["code"] == "total_mom")
    metric.update(name="存款排名", value_basis="排名", unit="名")
    source["observations"][0]["position"] = position
    for item in source["evidence_items"]:
        if item["ref"] == "rank-1":
            item["position"] = position
        elif item.get("fact_id"):
            value = 1 if (item["org_code"] == "O1") == (position == "top") else 2
            item.update(unit="名", value=str(value), metric_name="存款排名", display=f"第{value}名")
    source = _with_ranking_counts(source)
    body = "{{total_mom}}" + ("{{rank-1}}" if explicit else "")
    result = report(body, source=source, explicit_comparison_values=True,
                    value_formats=[dict(ref="rank-1", kind="ranking")] if explicit else [],
                    requested_org_codes=["O1"], required_observations=[
                        dict(metric_code="total_mom", org_codes=["O1"], ranking=True),
                    ])
    text = result["report"]["summary"]
    assert ("从低到高" if position == "top" else "从高到低") in text
    assert ("从高到低" if position == "top" else "从低到高") not in text


@pytest.mark.parametrize("larger", [False, True])
@pytest.mark.parametrize("preview", [True, False])
def test_median_gap_has_a_direction_and_does_not_need_a_period(larger, preview):
    source = ratio_ranking()
    source["execution_mode"] = "inquiry"
    for metric in source["metric_descriptors"]:
        metric.update(semantic_status="catalog_only", quantity_kind=None, frequency=None)
    if larger:
        source["plan"]["steps"][0]["position"] = "top"
        source["observations"][0]["position"] = "top"
        for item in source["evidence_items"]:
            if item["ref"] == "rank-1":
                item["position"] = "top"
            elif item.get("fact_id"):
                item.update(value="0.02445" if item["org_code"] == "O1" else "0.01225",
                            display="2.45%" if item["org_code"] == "O1" else "1.23%")
    body = "{{total_mom}}{{rank-1|median}}{{rank-1|difference_from_median}}"
    result = report(body, source=_with_ranking_counts(source), preview=preview,
                    explicit_comparison_values=True,
                    requested_org_codes=["O1"], required_observations=[
                        dict(metric_code="total_mom", org_codes=["O1"], ranking=True),
                    ])
    text = result["preview_text"] if preview else result["report"]["summary"]
    assert ("高于" if larger else "低于") in text
    assert ("低于" if larger else "高于") not in text
    assert "1.84%" in text and "0.61个百分点" in text and "第1名" in text
    if not preview:
        assert "未确认累计起点" in text
        assert all("累计起点" not in s for s in result["gaps"])
