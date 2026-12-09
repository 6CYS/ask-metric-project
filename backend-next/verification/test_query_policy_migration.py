from copy import deepcopy

from ask_metric.query_policy_migration import migrate_document


def test_transfer_preserves_site_changes_and_does_not_match_plans_by_title():
    legacy = {
        "metrics": {k.lower(): {"code": k} for k in ("A", "B", "C")},
        "topics": [
            {
                "id": "existing",
                "date_policy": "common_core_snapshot",
                "single_org_date_policy": "per_metric_latest",
                "core_keys": ["a", "b"],
                "rank_keys": ["b", "c"],
                "compare_pairs": [["a", "b"], ["a", "c"]],
            }
        ],
    }
    plan = {
        "id": "existing",
        "title": "贷款质量",
        "batch_query_enabled": True,
        "metric_codes": ["A", "C"],
        "enabled": False,
        "updated_at": "original",
    }
    custom = dict(plan, id="copy")
    source = {"entries": [plan, custom, {"id": "knowledge", "title": "参考"}]}
    original = deepcopy(source)
    migrated = migrate_document(source, legacy)
    assert source == original
    assert migrated["entries"][0] == {
        **plan,
        "query_policy": {
            "date_policy": "common_core_snapshot",
            "single_org_date_policy": "per_metric_latest",
            "core_metric_codes": ["A"],
            "rank_metric_codes": ["C"],
            "compare_pairs": [["A", "C"]],
        },
    }
    assert migrated["entries"][1:] == original["entries"][1:]
    assert migrate_document(migrated, legacy) == migrated
    # 原核心指标已被管理员移除时，旧执行器实际采用各指标最新日。
    assert (
        migrate_document({"entries": [dict(plan, metric_codes=["C"])]}, legacy)["entries"][0][
            "query_policy"
        ]["date_policy"]
        == "per_metric_latest"
    )


def test_transfer_paired_changes_to_matching_plans_including_custom_reports():
    legacy = {
        "metrics": {key: {"code": code} for key, code in (
            ("revenue_yoy", "IN"), ("management_expense_yoy", "OUT"), ("base", "BASE"))},
        "topics": [{"id": "expense_control", "date_policy": "common_core_snapshot",
                    "core_keys": ["base"], "rank_keys": ["base"], "compare_pairs": []}],
    }
    base = {"id": "expense_control", "metric_codes": ["IN", "OUT", "BASE"], "batch_query_enabled": True}
    copied = dict(base, id="custom-report", enabled=False, report_layout={"title": "报告"})
    unrelated = dict(base, id="cost-only", metric_codes=["OUT"])
    managed = dict(base, query_policy={"date_policy": "per_metric_latest", "compare_pairs": []})
    result = migrate_document({"entries": [base, copied, unrelated, managed]}, legacy)
    prebuilt, report, skip, keep = result["entries"]
    assert prebuilt["query_policy"]["compare_pairs"] == [["IN", "OUT"]]
    assert prebuilt["query_policy"]["core_metric_codes"] == ["BASE"]
    assert report["query_policy"]["date_policy"] == "per_metric_latest"
    assert report["query_policy"]["compare_pairs"] == [["IN", "OUT"]]
    assert report["report_layout"] == copied["report_layout"] and not report["enabled"]
    assert skip == unrelated and keep == managed
    assert migrate_document(result, legacy) == result


def test_file_upgrade_preserves_six_ordered_pairs_and_adds_implicit_seventh(tmp_path, monkeypatch):
    import json
    import sys
    from ask_metric.application.business_knowledge import BusinessKnowledgeStore
    from ask_metric.query_policy_migration import main

    keys = {"revenue_yoy": "IN", "management_expense_yoy": "OUT", "base": "BASE", "net": "NET"}
    pairs = [["management_expense_yoy", "revenue_yoy"], ["base", "net"], ["net", "base"],
             ["base", "management_expense_yoy"], ["net", "revenue_yoy"], ["revenue_yoy", "net"]]
    legacy = {"metrics": {k: {"code": v} for k, v in keys.items()}, "topics": [{
        "id": "stats", "core_keys": ["base"], "rank_keys": ["base"], "compare_pairs": pairs,
        "date_policy": "common_core_snapshot"}]}
    files = [tmp_path / name for name in ("knowledge.json", "legacy.json", "new.json")]
    files[0].write_text(json.dumps({"entries": [{"id": "stats", "title": "组合分析", "text": "指标对照",
                      "batch_query_enabled": True, "metric_codes": list(keys.values())}]}))
    files[1].write_text(json.dumps(legacy))
    monkeypatch.setattr(sys, "argv", ["migrate", "--knowledge-file", str(files[0]),
                                     "--legacy-file", str(files[1]), "--output", str(files[2])])
    main()
    saved = BusinessKnowledgeStore(files[2]).analysis_plan("stats")
    assert saved["entry"]["query_policy"]["compare_pairs"] == [
        [keys[left], keys[right]] for left, right in pairs
    ] + [["IN", "OUT"]]
