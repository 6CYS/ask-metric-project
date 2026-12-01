"""从本轮受权筛选执行结果生成名单、计数和明细。"""

from decimal import Decimal, localcontext

from ask_metric.application.analysis_filter import source_threshold
from ask_metric.application.analysis_report_view import NarrativeParagraph, raw_report_value
from ask_metric.core.errors import ApplicationError
from ask_metric.domain.analysis_methods import FilterCriterion


def filter_report_sources(sources: list[dict]) -> list[dict]:
    """筛选判断按步骤归属，无论独立取值与它同批还是分批。"""
    if not all(source.get("execution_mode") == "inquiry" for source in sources):
        return []
    return [source for source in sources
            if any(step["method"] == "filter" for step in source["plan"]["steps"])]


def companion_refs(source: dict) -> tuple[set[str], set[str], list[str]]:
    """按实际执行步骤取并列子问的事实、计算和判断，跨步骤共用事实仍保留引用。"""
    facts_and_calculations: set[str] = set()
    judgments: set[str] = set()
    gaps = []
    for step in source["plan"]["steps"]:
        method = step["method"]
        if method == "filter":
            continue
        codes = {m["code"] for m in source["metric_descriptors"]
                 if m["binding_ref"] in step["metric_refs"]}
        step_atoms = [a for a in source["evidence_items"] if (
            step["id"] in a["step_ids"] if "step_ids" in a else a.get("metric_code") in codes
        )]
        facts_and_calculations.update(a["ref"] for a in step_atoms
                                      if a["type"] in {"fact", "calculation"})
        issued = {o["ref"] for o in source["observations"]
                  if o.get("step_id") == step["id"] and o["type"] not in {"value", "filter"}}
        judgments.update(issued)
        if method in {"ranking", "compare", "structure"} and not issued and not any(
            a["type"] == "calculation" for a in step_atoms
        ) and not source["gaps"]:
            label = {"ranking": "排名", "compare": "比较", "structure": "结构分析"}[method]
            gaps.append(f"该{label}步骤未取得可核验的结论。")
    return facts_and_calculations, judgments, gaps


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
                # 旧版已签发的金额筛选按元比较，新回执使用执行时冻结的源单位。
                source_units = observation.get("source_units")
                source_unit = (
                    "元" if source_units is None else source_units.get(criterion.metric_ref)
                )
                scale = source_threshold(criterion.model_copy(update={"value": "1"}),
                                         {**metric, "source_unit": source_unit})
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
