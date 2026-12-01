"""从本轮受权筛选执行结果生成名单、计数和明细。"""

from decimal import Decimal, localcontext

from ask_metric.application.analysis_filter import source_threshold
from ask_metric.application.analysis_report_view import NarrativeParagraph, raw_report_value
from ask_metric.core.errors import ApplicationError
from ask_metric.domain.analysis_methods import FilterCriterion


def primary_filter(sources: list[dict]) -> dict | None:
    """识别一次筛选，以及同期间、同指标、同机构范围内的基础补查。"""
    if not all(source.get("execution_mode") == "inquiry" for source in sources):
        return None
    filtered = [
        source
        for source in sources
        if [step["method"] for step in source["plan"]["steps"]] == ["filter"]
    ]
    if len(filtered) != 1:
        return None
    main = filtered[0]
    metrics = {m["binding_ref"] for m in main["metric_descriptors"]}
    organizations = set(main["org_codes"])
    for source in sources:
        if source is main:
            continue
        if (
            any(step["method"] != "observe" for step in source["plan"]["steps"])
            or not {m["binding_ref"] for m in source["metric_descriptors"]} <= metrics
            or not set(source["org_codes"]) <= organizations
            or any(
                source[k] != main[k] for k in ("requested_start", "requested_end", "date_selection")
            )
            or not set(source["actual_dates"]) <= set(main["actual_dates"])
        ):
            return None
    return main


def filter_narrative(
    source: dict, presentations: dict,
) -> tuple[list[NarrativeParagraph], list[dict]]:
    """从已重验的筛选回执交付同一份名单、计数和明细，不从模型正文反推集合。"""
    paragraphs: list[NarrativeParagraph] = []
    detail_rows: dict[str, dict] = {}
    metrics = {m["binding_ref"]: m for m in source["metric_descriptors"]}
    names = dict(zip(source["org_codes"], source["org_names"], strict=True))
    facts = {
        (a["date"], a["org_code"], a["metric_code"]): a
        for a in source["evidence_items"]
        if a["type"] == "fact"
    }
    for observation in source["observations"]:
        if observation["type"] != "filter":
            continue
        day = observation["date"]
        paragraphs.append({"text": observation["text"], "evidence_refs": [observation["ref"]]})
        if not observation["matched_org_codes"]:
            continue
        columns = {}
        for raw in observation["criteria"]:
            criterion = FilterCriterion.model_validate(raw)
            metric = metrics[criterion.metric_ref]
            if metric["code"] not in columns:
                # 比较和展示共用同一单位协议，按用户阈值单位还原未舍入值。
                scale = source_threshold(
                    criterion.model_copy(update={"value": "1"}), metric, metrics.values(),
                )
                if scale is None:
                    raise ApplicationError(
                        "ANALYSIS_REPORT_REFERENCE", "指标单位已变更，请重新筛选。", status_code=422
                    )
                columns[metric["code"]] = (metric["name"], criterion.unit, scale)
        table = [["机构", *(name for name, _, _ in columns.values())]]
        refs = [observation["ref"]]
        for org in observation["matched_org_codes"]:
            cells = [names[org]]
            for code, (metric_name, unit, scale) in columns.items():
                fact = facts[day, org, code]
                value = Decimal(fact["value"])
                with localcontext() as ctx:
                    ctx.prec = max(64, len(value.as_tuple().digits) + 16)
                    number = format(value / scale, ",f")
                number = number.rstrip("0").rstrip(".") if "." in number else number
                cells.append(number + unit)
                refs.append(fact["ref"])
                detail = {
                    "org_code": org, "org_name": names[org], "metric_code": code,
                    "metric_name": metric_name, "stat_date": day, "metric_value": fact["display"],
                    "value_role": "分析时点",
                }
                presentation = presentations.get(fact["ref"])
                raw_value = raw_report_value(fact, presentation)
                if raw_value is not None:
                    detail.update(raw_value=raw_value, unit=fact.get("unit"))
                if fact.get("value_policy") == "source_raw_v1":
                    detail["value_policy"] = "source_raw_v1"
                if presentation:
                    detail["value_presentation"] = presentation
                detail_rows[fact["ref"]] = detail
            table.append(cells)
        lines = [
            "| " + " | ".join(cell.replace("|", "\\|").replace("\n", " ") for cell in row) + " |"
            for row in table
        ]
        lines.insert(1, "|" + "---|" * len(table[0]))
        paragraphs.append({"text": "\n".join(lines), "evidence_refs": refs})
    if not paragraphs:
        paragraphs.append(
            {
                "text": "当前证据不足，无法确定达标机构和家数。",
                "evidence_refs": [a["ref"] for a in source["evidence_items"] if a["type"] == "gap"],
            }
        )
    return paragraphs, list(detail_rows.values())
