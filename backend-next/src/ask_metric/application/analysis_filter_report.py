"""从本轮受权筛选执行结果生成名单、计数和明细。"""

from decimal import Decimal, localcontext

from ask_metric.application.analysis_filter import criterion_label, source_threshold
from ask_metric.application.analysis_report_view import NarrativeParagraph, raw_report_value
from ask_metric.core.errors import ApplicationError
from ask_metric.domain.analysis_methods import FilterCriterion


def filter_report_sources(sources: list[dict]) -> list[dict]:
    """筛选判断按步骤归属，无论独立取值与它同批还是分批。"""
    if not all(source.get("execution_mode") == "inquiry" for source in sources):
        return []
    return [source for source in sources
            if any(step["method"] == "filter" for step in source["plan"]["steps"])]


def ranking_filter_steps(source: dict) -> set[str]:
    """榜内筛选及仅为这些子问提供候选名单的排名步骤。"""
    steps = source["plan"]["steps"]
    children = [step for step in steps if step.get("ranking_scope_step")]
    requirements: dict[str, set[str]] = {}
    for child in children:
        requirements.setdefault(child["ranking_scope_step"], set()).update(child["answers"])
    providers = {step["id"] for step in steps
                 if step["id"] in requirements and set(step["answers"]) <= requirements[step["id"]]}
    return providers | {child["id"] for child in children}


def companion_refs(source: dict) -> tuple[set[str], set[str], list[str]]:
    """按实际执行步骤取并列子问的事实、计算和判断，跨步骤共用事实仍保留引用。"""
    facts_and_calculations: set[str] = set()
    judgments: set[str] = set()
    gaps = []
    scope_steps = ranking_filter_steps(source)
    for step in source["plan"]["steps"]:
        method = step["method"]
        if method == "filter" or step["id"] in scope_steps:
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


def _count_summary(observation: dict, metrics: dict) -> str:
    """仅压缩名单展示。原始筛选条件、缺失范围及未舍入的筛选结果仍来自同一回执。"""
    matched = len(observation["matched_org_codes"])
    checked = len(observation["covered_org_codes"])
    missing = len(observation["missing_org_codes"])
    criteria = [FilterCriterion.model_validate(item) for item in observation["criteria"]]
    condition = "且".join(criterion_label(item, metrics[item.metric_ref]) for item in criteria)
    count = f"{observation['date']}，有{matched}家符合{condition}。"
    if missing:
        return (count + f"所选{checked + missing}家中可核实{checked}家"
                f"，另有{missing}家数据不全，未计入判断。")
    return count + f"共核实{checked}家。"


def filter_narrative(
    source: dict, presentations: dict, *, count_only: bool = False,
) -> tuple[list[NarrativeParagraph], list[dict]]:
    """从已重验的筛选回执交付同一份名单、计数和明细，不从模型正文反推集合。"""
    paragraphs: list[NarrativeParagraph] = []
    detail_rows: dict[str, dict] = {}
    metrics = {m["binding_ref"]: m for m in source["metric_descriptors"]}
    metric_names = {m["code"]: m["name"] for m in metrics.values()}
    names = dict(zip(source["org_codes"], source["org_names"], strict=True))
    facts = {
        (a["date"], a["org_code"], a["metric_code"]): a
        for a in source["evidence_items"]
        if a["type"] == "fact"
    }
    ranks = {(o["step_id"], o["date"], o["org_code"]): o for o in source["observations"]
             if o["type"] == "ranking"}
    for observation in source["observations"]:
        if observation["type"] != "filter":
            continue
        day = observation["date"]
        text = _count_summary(observation, metrics) if count_only else observation["text"]
        paragraphs.append({"text": text, "evidence_refs": [observation["ref"]]})
        if not observation["matched_org_codes"]:
            continue
        columns: dict[str, tuple[str, str, Decimal | None]] = {}
        for raw in observation["criteria"]:
            criterion = FilterCriterion.model_validate(raw)
            metric = metrics[criterion.metric_ref]
            if metric["code"] not in columns:
                if criterion.basis == "sign":
                    label = metric["name"]
                    if metric.get("value_policy") == "source_raw_v1":
                        label += "（原值）"
                    columns[metric["code"]] = (label, "", None)
                    continue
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
        rank_step = observation.get("ranking_step_id")
        rank_headers = []
        if rank_step:
            first = ranks[rank_step, day, observation["matched_org_codes"][0]]
            rank_fact = facts[day, first["org_code"], first["metric"]]
            rank_name = metric_names[rank_fact["metric_code"]]
            if rank_fact.get("value_policy") == "source_raw_v1":
                rank_name += "（原值）"
            rank_headers = ["原排名", rank_name]
        table = [["机构", *rank_headers, *(name for name, _, _ in columns.values())]]
        refs = [observation["ref"]]
        for org in observation["matched_org_codes"]:
            cells = [names[org]]
            row_facts = []
            if rank_step:
                ranked = ranks[rank_step, day, org]
                rank_fact = facts[day, org, ranked["metric"]]
                cells.extend([str(ranked["rank"]), rank_fact["display"]])
                refs.append(ranked["ref"])
                row_facts.append(rank_fact)
            for code, (_, unit, scale) in columns.items():
                fact = facts[day, org, code]
                row_facts.append(fact)
                if scale is None:
                    cells.append(fact["display"])
                    continue
                value = Decimal(fact["value"])
                with localcontext() as ctx:
                    ctx.prec = max(64, len(value.as_tuple().digits) + 16)
                    number = format(value / scale, ",f")
                number = number.rstrip("0").rstrip(".") if "." in number else number
                cells.append(number + unit)
            for fact in row_facts:
                refs.append(fact["ref"])
                detail = {
                    "org_code": org, "org_name": names[org], "metric_code": fact["metric_code"],
                    "metric_name": metric_names[fact["metric_code"]], "stat_date": day,
                    "metric_value": fact["display"],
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
        if count_only:
            continue
        lines = [
            "| " + " | ".join(cell.replace("|", "\\|").replace("\n", " ") for cell in row) + " |"
            for row in table
        ]
        lines.insert(1, "|" + "---|" * len(table[0]))
        table_paragraph: NarrativeParagraph = {"text": "\n".join(lines), "evidence_refs": refs}
        if len(observation["criteria"]) > 1:
            # 联合筛选已逐行列出命中机构和条件值；这些依据仍可用于显式选图。
            table_paragraph["chart_refs"] = []
        paragraphs.append(table_paragraph)
    if not paragraphs:
        paragraphs.append(
            {
                "text": "当前证据不足，无法确定达标机构和家数。",
                "evidence_refs": [a["ref"] for a in source["evidence_items"] if a["type"] == "gap"],
            }
        )
    return paragraphs, list(detail_rows.values())
