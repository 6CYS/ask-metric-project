"""查询执行、数据可用性与结果完整性分开投影，不从缺口文案推断执行失败。"""

from typing import Any


def query_data_status(result, request: dict | None = None) -> dict[str, Any]:
    if result.status != "succeeded":
        return {"status": "unknown"}
    if result.evidence.get("fact_conflicts"):
        return {"status": "unknown", "reason": "conflicting_facts"}
    values = [fact.get("value") for fact in result.facts]
    valid = sum(value is not None for value in values)
    nulls = sum(value is None for value in values)
    missing: list[dict[str, Any]] = []
    omitted = False
    if request and not result.truncated and result.row_count == len(result.rows):
        facts = {
            (fact.get("metric_code"), fact.get("org_code"), fact.get("date")): fact
            for fact in result.facts
        }
        pairs: dict[tuple, list] = {}
        for (metric, org, _), fact in facts.items():
            pairs.setdefault((metric, org), []).append(fact)
        period = request.get("time", {})
        days = period.get("dates") or (
            [period["start"]]
            if period.get("start") and period.get("start") == period.get("end")
            else [None]
        )
        for metric in request.get("metric_codes", []):
            for org in request.get("org_codes", []):
                for day in days:
                    selected = (
                        ([facts[(metric, org, day)]] if (metric, org, day) in facts else [])
                        if day
                        else pairs.get((metric, org), [])
                    )
                    if selected and all(f.get("value") is not None for f in selected):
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
                            "reason": "null_value" if selected else "no_records",
                        }
                    )
    status = (
        "no_records"
        if not result.truncated and result.row_count == 0 and not result.rows and not values
        else "null_values"
        if values and not valid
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
        if "null_values" in statuses
        else "no_records"
        if statuses == {"no_records"} or source.get("empty_coverages")
        else "unknown"
    )
    return {"status": status, "queries": queries}


def result_completeness(source: dict) -> str:
    executed = source.get("query_execution", {}).get("status") == "completed"
    if executed and source.get("data_availability", {}).get("status") in {
        "no_records",
        "null_values",
    }:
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
