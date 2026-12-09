"""查询执行、数据可用性与结果完整性分开投影，不从缺口文案推断执行失败。"""

from typing import Any

EMPTY_DATA_STATUSES = {"no_values", "no_records", "null_values"}


def is_null_value_row(row: dict) -> bool:
    # 期间比较的 current_value/base_value 可能是整理结果时补空，不能证明源字段为空。
    return "metric_value" in row and row["metric_value"] is None


def has_empty_record_coverage(source: dict) -> bool:
    # 取值查询可能过滤空字段，未找到共同统计日也不能证明各项都没有记录。
    coverages = source.get("empty_coverages") or []
    return not source.get("tasks") and bool(coverages) and all(
        item["request"].get("match") == "any" for item in coverages
    )


def query_data_status(result, request: dict | None = None) -> dict[str, Any]:
    if result.status != "succeeded":
        return {"status": "unknown"}
    if result.evidence.get("fact_conflicts"):
        return {"status": "unknown", "reason": "conflicting_facts"}
    value_facts = [fact for fact in result.facts if fact.get("value") is not None]
    null_rows = [row for row in result.rows if is_null_value_row(row)]
    valid, nulls = len(value_facts), len(null_rows)
    missing: list[dict[str, Any]] = []
    omitted = False
    if request and not result.truncated and result.row_count == len(result.rows):
        by_pair: dict[tuple, dict[str | None, bool]] = {}
        for row in null_rows:
            pair = (row.get("metric_code"), row.get("org_code"))
            by_pair.setdefault(pair, {})[row.get("stat_date")] = False
        for fact in value_facts:
            pair = (fact.get("metric_code"), fact.get("org_code"))
            by_pair.setdefault(pair, {})[fact.get("date")] = True
        period = request.get("time", {})
        days = period.get("dates") or (
            [period["start"]]
            if period.get("start") and period.get("start") == period.get("end")
            else [None]
        )
        for metric in request.get("metric_codes", []):
            for org in request.get("org_codes", []):
                readings = by_pair.get((metric, org), {})
                for day in days:
                    if day is None:
                        has_value = all(readings.values()) if readings else None
                    else:
                        has_value = readings.get(day)
                    if has_value is True:
                        continue
                    if len(missing) >= 1000:
                        omitted = True
                        continue
                    missing.append(
                        {
                            "metric_code": metric,
                            "org_code": org,
                            "date": day,
                            "time": period,
                            "reason": "null_value" if has_value is False else "no_value",
                        }
                    )
    status = (
        "no_values"
        if not result.truncated and result.row_count == 0 and not result.rows and not result.facts
        else "null_values"
        if not result.truncated and not valid and nulls > 0 and nulls == result.row_count == len(result.rows)
        else "partial"
        if valid and (nulls or missing)
        else "available"
        if valid
        else "unknown"
    )
    return {
        "status": status,
        "row_count": result.row_count,
        "value_count": valid,
        "null_value_count": nulls,
        "missing": missing,
        "missing_scope_truncated": omitted,
    }


def query_execution_status(source: dict, *, steps_complete: bool | None = None) -> dict[str, Any]:
    tasks = source.get("tasks", [])
    checks = source.get("coverage_checks", [])
    failed = sum(task.get("status") in {"failed", "unsupported"} for task in tasks)
    unfinished = sum(
        task.get("status") not in {"succeeded", "failed", "unsupported"} for task in tasks
    )
    unfinished += len(source.get("inquiry_issues", []))
    unfinished += int(steps_complete is False)
    unfinished += sum(bool(check.get("gaps")) for check in checks)
    truncated = any(task.get("truncated") is True for task in tasks)
    confirmed = any(task.get("status") == "succeeded" for task in tasks) or bool(checks)
    status = (
        "partial"
        if (unfinished or truncated or failed) and confirmed
        else "failed"
        if failed
        else "not_executed"
        if unfinished
        else "completed"
        if confirmed
        else "unknown"
    )
    return {
        "status": status,
        "failed_queries": failed,
        "unfinished_queries": unfinished,
        "truncated": truncated,
    }


def analysis_data_status(source: dict) -> dict[str, Any]:
    queries = [
        {"task_id": task["task_id"], "request": task.get("request"), **task["data_availability"]}
        for task in source.get("tasks", [])
        if task.get("data_availability")
    ]
    statuses = {item["status"] for item in queries}
    has_values = bool(source.get("row_count"))
    status = (
        "partial"
        if has_values and statuses - {"available"}
        else "available"
        if has_values
        else "null_values"
        if statuses == {"null_values"} and not source.get("empty_coverages")
        else "no_records"
        if has_empty_record_coverage(source)
        else "no_values"
        if (statuses or source.get("empty_coverages")) and statuses <= EMPTY_DATA_STATUSES
        else "unknown"
    )
    return {"status": status, "queries": queries}


def result_completeness(source: dict) -> str:
    executed = source.get("query_execution", {}).get("status") == "completed"
    if executed and source.get("data_availability", {}).get("status") in EMPTY_DATA_STATUSES:
        return "empty"
    if source.get("complete") is True and executed:
        return "complete"
    if source.get("row_count", 0) > 0:
        return "partial"
    return "unknown"


def combined_query_execution(sources: list[dict]) -> dict[str, Any]:
    executions = [
        source.get("query_execution") or query_execution_status(source) for source in sources
    ]
    statuses = {item["status"] for item in executions}
    status = (
        "completed"
        if statuses == {"completed"}
        else "partial"
        if "partial" in statuses or "completed" in statuses and len(statuses) > 1
        else "failed"
        if "failed" in statuses
        else "not_executed"
        if "not_executed" in statuses
        else "unknown"
    )
    return {
        "status": status,
        "failed_queries": sum(item["failed_queries"] for item in executions),
        "unfinished_queries": sum(item["unfinished_queries"] for item in executions),
        "truncated": any(item["truncated"] for item in executions),
    }
