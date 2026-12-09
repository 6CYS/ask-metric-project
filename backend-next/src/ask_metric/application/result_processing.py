from __future__ import annotations

from collections import defaultdict
from decimal import Decimal
from typing import Any

from ask_metric.domain.query_execution import QueryExecutionPlan, json_safe


def process_query_result(
    plan: QueryExecutionPlan,
    rows: list[dict[str, Any]],
    *,
    conflicts: list[dict[str, Any]] | None = None,
    truncated: bool = False,
) -> tuple[list[dict[str, Any]], list[dict[str, Any]]]:
    # SQL 行本身不提供受信单位。仅由本次计划中已确认的百分比编码恢复量纲。
    encodings = {
        metric["code"]: {key: metric[key] for key in ("unit", "value_encoding", "comparison_role")
                         if key in metric}
        for metric in plan.catalog.get("metrics", [])
        if metric.get("unit") in {"%", "％"}
        and metric.get("value_encoding") in {"ratio", "percent"}
    }
    rows = [
        {**{key: value for key, value in row.items()
            if key not in {"unit", "value_policy", "value_encoding", "comparison_role"}},
         **encodings.get(row.get("metric_code"), {"value_policy": "source_raw_v1"})}
        for row in rows
    ]
    safe_rows = [json_safe(row) for row in rows]
    if plan.shape.value == "metric_period_compare":
        safe_rows = _process_period_compare(rows, conflicts or [], truncated=truncated)
    comparisons = []
    for operation in plan.result_operations:
        if operation.get("type") == "entity_compare":
            org_names = {
                item["code"]: item["name"] for item in plan.catalog.get("organizations", [])
            }
            # 保留冲突参与者的位置，避免拿第三家替代无法确认的比较对象。
            participants = rows + [
                {**row, "org_name": row.get("org_name") or org_names.get(row.get("org_code")),
                 "metric_value": None}
                for row in conflicts or []
            ]
            comparisons.extend(_process_entity_compare(participants, operation, plan.parameters))
    # Persist unscaled, unrounded values for tables, downloads and fact audits.
    # Unit conversion and display precision belong exclusively to the answer renderer.
    return safe_rows, comparisons


def _process_period_compare(
    rows: list[dict[str, Any]], conflicts: list[dict[str, Any]], *, truncated: bool,
) -> list[dict[str, Any]]:
    def key(row: dict[str, Any]) -> tuple[str, str]:
        return str(row["metric_code"]), str(row.get("org_code") or row["org_name"])

    conflicted = {key(row) for row in conflicts}
    grouped: dict[tuple[str, str], dict[str, dict[str, Any]]] = defaultdict(dict)
    for row in rows:
        grouped[key(row)][str(row["period"])] = row
    results = []
    for (metric_code, organization), periods in sorted(grouped.items()):
        current = periods.get("current")
        base = periods.get("base")
        current_value = current.get("metric_value") if current else None
        base_value = base.get("metric_value") if base else None
        difference = None
        change_rate = None
        if (current_value is None or base_value is None) and (
            truncated or (metric_code, organization) in conflicted
        ):
            status = "unconfirmed"
        elif current_value is None:
            status = "current_missing"
        elif base_value is None:
            status = "base_missing"
        elif Decimal(str(base_value)) == 0:
            status = "base_zero"
            difference = Decimal(str(current_value)) - Decimal(str(base_value))
        else:
            status = "ok"
            difference = Decimal(str(current_value)) - Decimal(str(base_value))
            change_rate = difference / abs(Decimal(str(base_value)))
        sample = current or base or {}
        results.append(
            json_safe(
                {
                    "metric_code": metric_code,
                    "metric_name": sample.get("metric_name"),
                    "unit": sample.get("unit"),
                    **{key: sample[key] for key in
                       ("value_policy", "value_encoding", "comparison_role") if key in sample},
                    "org_code": sample.get("org_code"),
                    "org_name": sample.get("org_name"),
                    "current_date": current.get("stat_date") if current else None,
                    "current_value": current_value,
                    "base_date": base.get("stat_date") if base else None,
                    "base_value": base_value,
                    "difference": difference,
                    "change_rate": change_rate,
                    "status": status,
                }
            )
        )
    return results


def _process_entity_compare(
    rows: list[dict[str, Any]],
    operation: dict[str, Any],
    parameters: dict[str, Any],
) -> list[dict[str, Any]]:
    requested_orgs = parameters.get("org_names") or parameters.get("org_codes") or []
    grouped: dict[tuple[str, Any], dict[str, dict[str, Any]]] = defaultdict(dict)
    requested_labels: dict[str, str] = {}
    for row in rows:
        grouped[(str(row["metric_code"]), row.get("stat_date"))][str(row["org_name"])] = row
        if row.get("org_code") is not None:
            requested_labels[str(row["org_code"])] = str(row["org_name"])
    results = []
    for (metric_code, stat_date), org_rows in sorted(grouped.items(), key=str):
        ordered_names = [
            requested_labels.get(name, name)
            for name in requested_orgs
            if requested_labels.get(name, name) in org_rows
        ]
        ordered_names.extend(name for name in sorted(org_rows) if name not in ordered_names)
        if len(ordered_names) < 2:
            continue
        left_name, right_name = ordered_names[:2]
        left_row = org_rows[left_name]
        if left_row.get("metric_value") is None or org_rows[right_name].get("metric_value") is None:
            continue
        left = Decimal(str(left_row["metric_value"]))
        right = Decimal(str(org_rows[right_name]["metric_value"]))
        ratio = None if right == 0 else left / right
        results.append(
            json_safe(
                {
                    "metric_code": metric_code,
                    "unit": left_row.get("unit"),
                    **{key: left_row[key] for key in
                       ("value_policy", "value_encoding", "comparison_role") if key in left_row},
                    "stat_date": stat_date,
                    "left_org": left_name,
                    "left_value": left,
                    "right_org": right_name,
                    "right_value": right,
                    "difference": left - right,
                    "ratio": ratio,
                    "higher_org": (
                        left_name if left > right else right_name if right > left else None
                    ),
                    "status": "ratio_unavailable" if right == 0 else "ok",
                    "method": operation.get("method", "value"),
                }
            )
        )
    return results
