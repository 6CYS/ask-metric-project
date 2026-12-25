"""通用报告交付：只读取已授权运行回执，事实数字与观察由服务端插入。"""

import re
from datetime import date
from decimal import Decimal
from itertools import groupby
from typing import Literal, NoReturn, NotRequired, TypedDict

from pydantic import BaseModel, ConfigDict, Field

from ask_metric.application.analysis_calculation import (
    CalculationReference,
    attach_calculation_sources,
)
from ask_metric.application.analysis_cohort import CohortReplay, attach_cohorts
from ask_metric.application.analysis_filter_report import (
    companion_refs,
    filter_narrative,
    filter_report_sources,
)
from ask_metric.application.analysis_lineage import build_report_lineage, report_lineage_evidence
from ask_metric.application.analysis_report_view import (
    NarrativeCoverage,
    NarrativeParagraph,
    fact_narrative,
    focused_sources,
    report_rows,
    shared_date_text,
    unconfirmed_ratio,
    validated_report_atoms,
)
from ask_metric.application.data_availability import AvailabilityRequest, execute_availability
from ask_metric.application.field_resolution import source_organization_codes
from ask_metric.application.metric_candidates import conflicting_metric_references
from ask_metric.application.ports import PermissionDeniedError
from ask_metric.application.query_result_status import (
    EMPTY_DATA_STATUSES,
    combined_query_execution,
    has_empty_record_coverage,
    is_null_value_row,
)
from ask_metric.application.report_quantities import (
    QUANTITY_OR_SHORT_AMOUNT,
    QUANTITY_PATTERN,
    QUANTITY_UNIT_PATTERN,
    RANK_COUNT_FIELDS,
    RANK_VALUE_FIELDS,
    matches_fact_quantity,
    parse_quantity,
)
from ask_metric.application.verified_findings import (
    PERIODS,
    analysis_comparison,
    comparison_direction,
    comparison_label,
)
from ask_metric.core.errors import ApplicationError
from ask_metric.domain.metric_matching import normalize_semantic_text
from ask_metric.domain.metric_value_semantics import (
    catalog_comparison_role,
    is_raw_amount_difference,
)
from ask_metric.domain.semantics import OrganizationCatalogItem
from ask_metric.domain.value_formatting import ValueFormat, format_value, value_presentations
from ask_metric.domain.value_presentation import MONEY_UNIT_SCALES, money_reply_fields

# 宿主每轮最多调查16次；每次最多100指标、按32项分批，最多产生4个运行。
# 此处容纳既有调查预算内的完整来源，不增加调查次数。
REPORT_SOURCE_LIMIT = 64
REFERENCE_MODES = "|".join(
    ("cite", "signed", "magnitude", "change", "direction", *RANK_COUNT_FIELDS, *RANK_VALUE_FIELDS,
     r"difference_from_(?:median|mean|mean_excluding_self)\|(?:signed|magnitude)")
)
REFERENCE_TOKEN = re.compile(r"\{\{([^{}|]+)(?:\|(" + REFERENCE_MODES + r"))?\}\}")
CITED_QUANTITY = re.compile(r"(" + QUANTITY_PATTERN + r")(?:\*\*|__)?[ \t]*$")
REPORT_HEADING = re.compile(r"\A# [ \t]*([^\s\r\n][^\r\n]*)\r?\n(?=\s*\S)")


class ReportSection(BaseModel):
    model_config = ConfigDict(extra="forbid")
    title: str = Field(min_length=1, max_length=100)
    text: str = Field(min_length=1, max_length=2500)
    evidence_refs: list[str] = Field(min_length=1, max_length=40)


class RenderedReportSection(NarrativeParagraph):
    title: str


class BodyEvidence(TypedDict):
    paragraph: int
    evidence_refs: list[str]
    chart_refs: NotRequired[list[str]]
    attribution_parent_ref: NotRequired[str]


class ReportFactBinding(BaseModel):
    """兼容已发出的坐标声明；事实身份以已授权运行的原子为准。"""

    model_config = ConfigDict(extra="forbid")
    ref: str = Field(min_length=1)
    org_code: str = Field(min_length=1)
    metric_code: str = Field(min_length=1)
    date: date


class PresentationRequest(BaseModel):
    """模型可建议表达风格，服务端只接受有限风格并根据证据生成最终布局。"""

    model_config = ConfigDict(extra="forbid")
    profile: Literal["brief", "snapshot", "trend", "diagnostic", "multi_topic"] | None = None
    density: Literal["compact", "medium", "detailed"] | None = None
    document_kind: Literal["report"] | None = None


class AnalysisReportRequest(BaseModel):
    model_config = ConfigDict(extra="forbid")
    run_refs: list[str] = Field(min_length=1, max_length=REPORT_SOURCE_LIMIT)
    context_run_refs: list[str] = Field(default_factory=list, max_length=REPORT_SOURCE_LIMIT)
    # 仅提示续问可回读，不能作为已读取、授权或引用历史事实的凭据。
    history_available: bool = Field(default=False, strict=True)
    focus_refs: list[str] = Field(default_factory=list)
    attribution_refs: list[str] = Field(default_factory=list, max_length=100)
    lineage_ref: str | None = Field(default=None, min_length=1, max_length=200)
    calculation_refs: list[CalculationReference] = Field(default_factory=list, max_length=16)
    cohorts: CohortReplay | None = None
    summary: str = Field(default="", max_length=32000)
    # 旧调用方只交片段并依靠后端成文。新 Agent 提交的是已根据回执撰写的完整原稿。
    narrative_contract: Literal["model_v1", "analysis_v1"] | None = None
    summary_only: bool = Field(default=False, strict=True)
    missing_inputs: str = Field(default="", max_length=1000)
    fact_bindings: list[ReportFactBinding] = Field(default_factory=list, max_length=300)
    sections: list[ReportSection] = Field(default_factory=list, max_length=12)
    planning_gaps: list[str] = Field(default_factory=list, max_length=12)
    availability_requests: list[AvailabilityRequest] = Field(default_factory=list, max_length=3)
    presentation: PresentationRequest | None = None
    fallback: bool = False
    fallback_summary: bool = False
    concise_incomplete: bool = False
    preserve_valid_conclusions: bool = False
    preview: bool = False
    explicit_comparison_values: bool = False
    value_formats: list[ValueFormat] = Field(default_factory=list, max_length=100)
    value_refs: list[str] = Field(default_factory=list, max_length=300)


def _presentation_plan(
    request: AnalysisReportRequest,
    sources: list[dict],
    sections: list[RenderedReportSection],
    rows: list[dict],
) -> dict:
    """为报告选择可控的表达变化；事实、证据和安全边界不由风格决定。"""

    methods = {
        step.get("method")
        for source in sources
        for step in (source.get("plan") or {}).get("steps", [])
    }
    if request.presentation and request.presentation.profile:
        profile = request.presentation.profile
    elif "trend" in methods:
        profile = "trend"
    elif len(rows) <= 3 and len(sections) <= 1:
        profile = "snapshot"
    else:
        profile = "brief"

    if request.presentation and request.presentation.density:
        density = request.presentation.density
    elif len(rows) > 24 or len(sections) >= 4:
        density = "detailed"
    elif len(rows) <= 4 and len(sections) <= 1:
        density = "compact"
    else:
        density = "medium"

    labels: dict[str, dict[str, str]] = {
        "brief": {
            "summary": "核心判断",
            "data": "关键数据",
            "analysis": "分析重点",
            "gaps": "待跟进事项",
            "sources": "数据来源与口径",
        },
        "snapshot": {
            "summary": "结果摘要",
            "data": "数据结果",
            "analysis": "补充说明",
            "gaps": "需要留意",
            "sources": "口径与来源",
        },
        "trend": {
            "summary": "变化概览",
            "data": "对比数据",
            "analysis": "变化解读",
            "gaps": "待核查方向",
            "sources": "数据口径",
        },
        "diagnostic": {
            "summary": "问题判断",
            "data": "证据数据",
            "analysis": "重点分析",
            "gaps": "尚待验证",
            "sources": "证据与边界",
        },
        "multi_topic": {
            "summary": "总体观察",
            "data": "主题数据",
            "analysis": "分主题解读",
            "gaps": "综合关注点",
            "sources": "数据范围与口径",
        },
    }
    # 内容组织交给已核验正文，数据在正文之后按需展开；不靠散列轮换版式制造变化。
    layout = ["summary", "analysis", "data"]
    return {
        "profile": profile,
        "density": density,
        "body_mode": "narrative",
        "layout": layout,
        "labels": labels[profile],
    }


def public_analysis_gap(text: str, metric_names: dict[str, str]) -> str:
    """规划原文保留在回执中；缺口展示去除本轮临时引用，正式编码按目录显示名称。"""
    # 先保护正式名称，避免误删名称中恰好包含的k编号或编码片段。
    names = sorted(set(metric_names.values()), key=len, reverse=True)
    protected = {}
    for index, name in enumerate(names):
        if name and name in text:
            key = f"\x00metric-name-{index}\x00"
            text = text.replace(name, key)
            protected[key] = name

    def protect_metric_name(code):
        if code not in metric_names:
            return code
        key = f"\x00metric-name-{len(names) + len(protected)}\x00"
        protected[key] = metric_names[code]
        return key

    text = re.sub(
        r"(?<![A-Za-z0-9_])ORG_[A-Za-z0-9_]+(?![A-Za-z0-9_])",
        lambda match: protect_metric_name(match[0]),
        text,
    )
    text = re.sub(r"[（(]\s*k\d+(?:\s*[/、,，]\s*k\d+)*\s*[)）]", "", text)
    text = re.sub(r"(?<![A-Za-z0-9_])k\d+(?![A-Za-z0-9_])", "", text)
    for key, name in protected.items():
        text = text.replace(key, name)
    return text.strip()


# 只解析整个日期单元格；标题和自然叙述不参与日期身份判断。
_TABLE_DATE = re.compile(
    r"(?:(?P<year>[0-9]{4})\s*[-年]\s*)?(?P<month>[0-9]{1,2})"
    r"\s*(?:-\s*(?P<iso_day>[0-9]{1,2})|月\s*(?P<day>[0-9]{1,2})\s*日)"
)


def _table_date(value: str):
    # 斜线、点号须带完整年份且两处分隔符一致；保留单个小数点的数量。
    numeric = re.fullmatch(r"([0-9]{4})\s*([./])\s*([0-9]{1,2})\s*\2\s*([0-9]{1,2})", value)
    if numeric:
        value = "-".join(numeric.group(1, 3, 4))
    return _TABLE_DATE.fullmatch(value)


def _table_dates_match(date_cells, cell_dates):
    """单一时点对整行生效；跨期并列时，每个日期仅绑定其相邻的一组事实。"""
    def matches(day, iso):
        actual = date.fromisoformat(iso)
        return (
            (not day["year"] or int(day["year"]) == actual.year)
            and int(day["month"]) == actual.month
            and int(day["iso_day"] or day["day"]) == actual.day
        )

    calendar = [(day, refs) for day, refs in zip(date_cells, cell_dates, strict=True)]
    values = set().union(*(refs for day, refs in calendar if day is None))
    if not any(date_cells):
        return True
    for day, refs in calendar:
        if day and refs and (len(refs) != 1 or not matches(day, next(iter(refs)))):
            return False
    if len(values) <= 1:
        return all(
            len(bound := refs | values) == 1 and matches(day, next(iter(bound)))
            for day, refs in calendar if day
        )

    def group_matches(anchor, bound):
        day, cited = anchor
        return (len(bound) == 1 and (not cited or cited == bound)
                and matches(day, next(iter(bound))))

    def groups_match(cells):
        active = None
        bound: set[str] = set()
        for day, refs in cells:
            if day:
                if active and not group_matches(active, bound):
                    return False
                active, bound = (day, refs), set()
            elif refs:
                if active is None:
                    return False
                bound.update(refs)
        return active is not None and group_matches(active, bound)

    return groups_match(calendar) or groups_match(reversed(calendar))


def report_table_rows(text: str):
    """只识别带分隔行的管道表；保留单元格位置，不改写正文或引用。"""
    header, previous, offset = None, None, 0
    for line in text.splitlines(keepends=True):
        borders = [
            match.start() for match in re.finditer(
                r"(?<!\\)\|(?!(?:" + REFERENCE_MODES + r")\}\})", line
            )
        ]
        cells = []
        if borders:
            # Markdown 表格的首尾管道可省略，单元格边界与完整写法一致。
            if line[: borders[0]].strip():
                borders.insert(0, -1)
            if line[borders[-1] + 1 :].strip():
                borders.append(len(line))
            cells = [
                (line[left + 1 : right].strip(), offset + left + 1, offset + right)
                for left, right in zip(borders, borders[1:], strict=False)
            ]
        if cells and all(re.fullmatch(r":?-+:?", cell[0]) for cell in cells):
            header = previous if previous and len(previous) == len(cells) else None
        elif header and cells:
            # 与前端 Markdown 表格一致：缺列补空格，多余列不进入可见单元格。
            empty_cell = ("", offset + len(line), offset + len(line))
            yield header, (cells + [empty_cell] * max(0, len(header) - len(cells)))[:len(header)]
        else:
            header = None
        previous = cells
        offset += len(line)


def _inquiry_coverage_counts(sources):
    """只统计同日单指标的完整执行范围，聚焦引用或补查不能把其他机构当作缺报。"""
    if len(sources) != 1:
        return None
    source = sources[0]
    if (source.get("execution_mode") != "inquiry" or len(source["metric_descriptors"]) != 1
            or len(source["actual_dates"]) != 1 or source.get("withdrawn_refs")
            or any(step["method"] != "observe" for step in source["plan"]["steps"])):
        return None
    metric, day = source["metric_descriptors"][0], source["actual_dates"][0]
    scope = set(source["org_codes"])
    queried = set()
    for task in source["tasks"]:
        query = task.get("request") or {}
        period = query.get("time") or {}
        if (task["status"] != "succeeded" or task.get("truncated")
                or query.get("metric_codes") != [metric["code"]]
                or period.get("start") != day or period.get("end") != day
                or period.get("dates") and period["dates"] != [day]):
            return None
        queried.update(query.get("org_codes", []))
    facts = [item for item in source["evidence_items"]
             if item["type"] == "fact" and item.get("value") is not None]
    if not facts or scope != queried or any(
        item.get("metric_code") != metric["code"] or item.get("date") != day
        or item.get("org_code") not in scope for item in facts
    ):
        return None
    count = len({item["org_code"] for item in facts})
    text = f"{day}，本次可查的{len(scope)}家机构中，{count}家有{metric['name']}的有效记录"
    if count < len(scope):
        text += f"，另有{len(scope) - count}家未取得有效值"
    return text + "。", {item["ref"] for item in facts}


def _verify_empty_inquiry(
    service, actor, sources, coverages, *, summary_only=False, verify_only=False,
):
    """复核零行及日期覆盖快照。正常原稿只核验，旧协议及失败恢复才生成说明。"""

    def reject():
        raise ApplicationError(
            "ANALYSIS_REPORT_EMPTY_UNCONFIRMED",
            "尚不能确认是无记录结果，不能按缺数交付。",
            status_code=422,
        )

    paragraphs, read_tasks = [], set()
    for source in sources:
        empty_coverages = source.get("empty_coverages", [])
        has_issues = bool(source.get("inquiry_issues"))
        if (
            source.get("execution_mode") != "inquiry"
            or not source["tasks"]
            and not empty_coverages and not has_issues
            or any(atom.get("type") in {"fact", "calculation"} for atom in source["evidence_items"])
        ):
            reject()
        metrics = {item["code"]: item["name"] for item in source["metric_descriptors"]}
        organizations = dict(zip(source["org_codes"], source["org_names"], strict=True))
        for coverage in empty_coverages:
            try:
                spec = AvailabilityRequest.model_validate(coverage.get("request"))
            except ValueError:
                reject()
            if (
                coverage.get("date_count") != 0
                or coverage.get("dates")
                or coverage.get("latest")
                or coverage.get("earliest")
                or coverage.get("has_more")
                or coverage.get("gaps")
                or spec.dimension != "dates"
                or (spec.match == "all" and (
                    source.get("date_selection") != "latest_common"
                    or coverage.get("scope") != "common" or set(spec.metric_codes) != metrics.keys()
                ))
                or not spec.end
                or not spec.metric_codes
                or set(spec.metric_codes) - metrics.keys()
                or set(spec.org_codes) != organizations.keys()
            ):
                reject()
            if verify_only:
                continue
            names = "、".join(metrics[code] for code in spec.metric_codes)
            scope = (
                "、".join(organizations.values())
                if not summary_only and len(organizations) <= 5
                else f"所查{len(organizations)}家机构"
            )
            period = f"在{spec.start}至{spec.end}" if spec.start else f"截至{spec.end}"
            if spec.match == "all":
                if any(check.get("scope") == "common" and check.get("latest")
                       for check in source.get("coverage_checks", [])):
                    paragraphs.append(f"{scope}的{names}有共同记录，但未找到各项均有有效数值的共同统计日。")
                else:
                    paragraphs.append(f"{scope}的{names}{period}没有查到各项均有记录的共同统计日。")
            else:
                paragraphs.append(f"{scope}的{names}{period}未查到可用数据（没有查到记录）。")
        for task in source["tasks"]:
            if task["status"] != "succeeded":
                if has_issues:
                    continue
                reject()
            if task["task_id"] in read_tasks:
                continue
            try:
                result = service.tasks.get_task_result(task["task_id"], actor, limit=1)
            except PermissionDeniedError as exc:
                raise ApplicationError(
                    "ANALYSIS_FORBIDDEN",
                    "无权读取查询结果。",
                    status_code=403,
                ) from exc
            if has_issues and task.get("truncated") and result.truncated:
                continue
            # 空字段与零行不同。分页样本不能证明整份结果全空，必要时重读完整小快照。
            if (result.status == "succeeded" and not result.truncated and not result.facts
                    and result.rows and all(is_null_value_row(row) for row in result.rows)
                    and len(result.rows) < result.row_count <= 1000):
                try:
                    result = service.tasks.get_task_result(task["task_id"], actor,
                                                           limit=result.row_count)
                except PermissionDeniedError as exc:
                    raise ApplicationError("ANALYSIS_FORBIDDEN", "无权读取查询结果。",
                                           status_code=403) from exc
            null_values = (result.row_count > 0 and len(result.rows) == result.row_count
                           and not any(fact.get("value") is not None for fact in result.facts)
                           and all(is_null_value_row(row) for row in result.rows))
            no_records = result.row_count == 0 and not result.rows and not result.facts
            if (
                result.status != "succeeded"
                or result.truncated
                or not (no_records or null_values)
            ):
                reject()
            dsl = result.evidence.get("logical_dsl") or {}
            codes, orgs, period = dsl.get("metrics", []), dsl.get("orgs", []), dsl.get("time", {})
            if (
                not codes
                or not orgs
                or set(codes) - metrics.keys()
                or set(orgs) - organizations.keys()
            ):
                reject()
            conflicts = result.evidence.get("data_conflict_notices", [])
            if conflicts:
                paragraphs.extend(
                    ["源记录取值存在冲突，暂无法核实。"] if summary_only else conflicts
                )
                read_tasks.add(task["task_id"])
                continue
            days = (dsl.get("options") or {}).get("target_dates")
            start, end = period.get("start"), period.get("end")
            if not days and not (start and end):
                reject()
            if verify_only:
                read_tasks.add(task["task_id"])
                continue
            dates = "、".join(days) if days else start if start == end else f"{start}至{end}"
            names = "、".join(metrics[code] for code in codes)
            scope = (
                "、".join(organizations[code] for code in orgs)
                if not summary_only and len(orgs) <= 5
                else f"所查{len(orgs)}家机构"
            )
            result_note = ("返回的记录中指标字段为空，未取得可用数值" if null_values
                           else "未取得可用数值")
            paragraphs.append(f"{scope}的{names}在{dates}{result_note}。")
            read_tasks.add(task["task_id"])
    if verify_only:
        return ""
    for coverage in coverages:
        for group in coverage["groups"]:
            if group.get("latest"):
                names = "、".join(coverage["metric_names"])
                paragraphs.append(
                    f"独立参考：在所查机构与日期范围内，{names}有记录的最新日期为{group['latest']}。"
                    "这仅表示该日有记录，不能代替原统计期的数据。"
                )
    return "\n\n".join(dict.fromkeys(paragraphs))


def _inquiry_alias_gaps(current, sources, cited_refs, catalog) -> list[str]:
    """取证可拆批或补查，交付时才核对同一机构的短别名是否替代了明示全名。"""
    if not current or current[0].get("execution_mode") != "inquiry":
        return []
    question = current[0]["plan"]["requirements"][0]["question"]
    normalized = normalize_semantic_text(question)
    # 只在已查指标可能占用原文片段时进入目录消歧，不对每个补查批次重扫。
    candidates = {
        metric["code"]
        for source in current
        if not source.get("topic_execution")
        for metric in source["metric_descriptors"]
        if any(
            normalize_semantic_text(term) in normalized
            for term in (metric["name"], *metric.get("aliases", [])) if term
        )
    }
    if not candidates:
        return []
    conflicts = conflicting_metric_references(
        question, sorted(candidates), list(catalog.values()), include_fuzzy_candidates=False,
    )
    if not conflicts:
        return []

    # 历史数据只认本次实际引用的事实，已完成的查空沿用原回执的缺数说明。
    run_refs = {source["run_ref"] for source in current}
    checked = {
        (atom["org_code"], atom["metric_code"])
        for source in sources for atom in source["evidence_items"]
        if atom["type"] == "fact" and (
            source["run_ref"] in run_refs or atom["ref"] in cited_refs
        )
    }
    orgs: dict[str, str] = {}
    for source in current:
        orgs.update(zip(source["org_codes"], source["org_names"], strict=True))
        empty = [item["request"] for item in source.get("empty_coverages", [])]
        for task in source["tasks"]:
            if task["status"] != "succeeded" or task.get("truncated"):
                continue
            data = task.get("data_availability") or {}
            if data.get("status") in EMPTY_DATA_STATUSES:
                empty.append(task.get("request") or {})
            checked.update((row["org_code"], row["metric_code"]) for row in data.get("missing", []))
        for scope in empty:
            checked.update(
                (org, code)
                for org in scope.get("org_codes", [])
                for code in scope.get("metric_codes", [])
            )
    return [
        f"{name}的「{expected.name}」尚未核实，不能用「{selected.name}」替代。"
        for selected, expected in conflicts for org, name in orgs.items()
        if (org, selected.code) in checked and (org, expected.code) not in checked
    ]


def compose_analysis_report(service, actor, request: AnalysisReportRequest):
    # 模型正文（含修订稿）始终走同一核验入口。旧调用方的恢复开关不能降级正文协议。
    if request.narrative_contract and (request.fallback or request.concise_incomplete):
        raise ApplicationError(
            "ANALYSIS_REPORT_FORMAT", "请单独提交模型正文，不要同时请求系统恢复。",
            status_code=422,
        )
    # 仅旧版调用显式要求摘取证据片段；新版从不向该接口提交被拒稿。
    selective_recovery = request.fallback and request.preserve_valid_conclusions
    status_only = request.fallback and request.concise_incomplete and not selective_recovery
    validate_draft = not request.fallback or selective_recovery
    if request.preview and (request.fallback or request.sections):
        raise ApplicationError(
            "ANALYSIS_REPORT_FORMAT",
            "正文预览只接受原始正文，不执行报告恢复或章节交付。",
            status_code=422,
        )
    read_source = getattr(service, "report_evidence", service.authorized_evidence)
    sources = [read_source(actor, reference) for reference in request.run_refs]
    # 跨轮追问只能显式带入已重新鉴权的同会话背景；计算仍受原scope约束。
    context_refs = set(request.context_run_refs)
    current = [source for source in sources if source["run_ref"] not in context_refs]
    current_queries = current
    coverage_sources = None
    reuse_view = bool(request.focus_refs) and not current
    if (
        (not current and not reuse_view)
        or len(context_refs) != len(request.context_run_refs)
        or not context_refs.issubset(request.run_refs)
    ):
        raise ApplicationError(
            "ANALYSIS_REPORT_SCOPE",
            "背景引用必须属于已选运行，且保留本轮分析运行。",
            status_code=422,
        )
    if request.focus_refs and not reuse_view and not request.fallback:
        raise ApplicationError(
            "ANALYSIS_REPORT_SCOPE",
            "本轮新分析必须保留原始目标，不能用追问视图缩减覆盖。",
            status_code=422,
        )
    first = (current or sources)[0]

    def compatible_source(source):
        is_current = source["run_ref"] not in context_refs
        if (
            source["conversation_id"] != first["conversation_id"]
            or is_current
            and source["scope_id"] != first["scope_id"]
        ):
            return False
        # 问数可并列已授权的异期、异机构事实；可比性由计算与图表各自核验。
        if all(item.get("execution_mode") == "inquiry" for item in (first, source)):
            return True
        source_orgs, first_orgs = set(source["org_codes"]), set(first["org_codes"])
        return (source_orgs <= first_orgs if is_current else source_orgs == first_orgs) and all(
            source[field] == first[field]
            for field in ("date_selection", "requested_start", "requested_end")
        )

    if len(set(request.run_refs)) != len(request.run_refs) or not all(
        compatible_source(source) for source in sources
    ):
        raise ApplicationError(
            "ANALYSIS_REPORT_SCOPE",
            "报告来源的会话、回合或统计范围不匹配。",
            status_code=422,
        )
    # 名称识别覆盖聚焦前全部已鉴权来源，家数仍按本轮实际选取的事实范围核验。
    authorized_names = {
        code: name for source in sources
        for code, name in zip(source["org_codes"], source["org_names"], strict=True)
    } if request.summary_only else {}
    focus_changed = False
    lost_focus = False
    # 新协议按重读后的有效原子复核全文。撤回的来源不能触发旧版程序重建，
    # 也不能用已经过期的原稿直接交付；修订后仍需重新授权。
    if request.narrative_contract and any("withdrawn_refs" in source for source in sources):
        withdrawn = {ref for source in sources for ref in source.get("withdrawn_refs", [])}
        if withdrawn.intersection([
            *request.focus_refs, *request.value_refs,
            *(ref for ref, _ in REFERENCE_TOKEN.findall(request.summary)),
        ]):
            raise ApplicationError(
                "ANALYSIS_REPORT_REFERENCE",
                "部分指标的目录或正式口径已变更。请重新取证或仅说明仍有效的部分，保留独立分析与限制。",
                status_code=422, details={"reason": "source_withdrawn"},
            )
    elif current and not request.preview and any("withdrawn_refs" in source for source in sources):
        # 正文、格式和额外计算可能包含撤下的事实。保留仍有效的焦点，按重新核验的快照交付。
        withdrawn = {ref for source in sources for ref in source.get("withdrawn_refs", [])}
        remaining_focus = [ref for ref in request.focus_refs if ref not in withdrawn]
        focus_changed = len(remaining_focus) != len(request.focus_refs)
        lost_focus = focus_changed and not remaining_focus
        retained = []
        for match in REFERENCE_TOKEN.finditer(request.summary):
            if match[1] in remaining_focus:
                # 保留待复核的相邻金额；撤回的引用和自由断言不进入恢复正文。
                quantity = CITED_QUANTITY.search(request.summary[:match.start()]) if match[2] == "cite" else None
                retained.append((quantity[1] if quantity else "") + match[0])
        request = request.model_copy(update={
            "fallback": True, "summary": "\n".join(retained),
            "sections": [], "fact_bindings": [],
            "calculation_refs": [], "value_formats": [], "value_refs": [],
            "focus_refs": remaining_focus,
            "availability_requests": [],
        })
    # 预览只复核本轮来源及必要映射依赖；最终交付保留完整目录，供未查询的
    # 规划缺口与正式指标名称转换使用，不把正文匹配规则带进目录取数。
    semantics = (
        service.semantics(actor, metric_codes={
            metric["code"] for source in sources for metric in source["metric_descriptors"]
        })
        if request.preview else service.semantics(actor)
    )
    for source in sources:
        for metric in source["metric_descriptors"]:
            semantics.resolve(metric["binding_ref"])
    original_refs = {atom["ref"] for source in sources for atom in source["evidence_items"]}
    sources = attach_calculation_sources(
        service,
        actor,
        sources,
        request.calculation_refs,
        semantics=semantics,
    )
    cohort_results = []
    implicit_cohorts = False
    if request.cohorts:
        if not request.narrative_contract or request.fallback:
            raise ApplicationError("COHORT_INVALID", "集合判断须随模型正文核实。", status_code=422)
        cited = {ref for ref, _ in REFERENCE_TOKEN.findall(request.summary)}
        # 纯文字可以依据本轮集合。集合编号只用于重算、聚焦历史来源，不补到正文或段落引用中。
        implicit_cohorts = request.narrative_contract == "analysis_v1" and not any(
            ref.split(".", 1)[0] == plan.set_id for ref in cited for plan in request.cohorts.plans
        )
        if implicit_cohorts:
            set_ids = {plan.set_id for plan in request.cohorts.plans}
            cited.update(set_ids)
            # 图表或普通引用可以有独立焦点，仍由 focused_sources 核验归属和完整输入。
            if reuse_view and not set_ids.issubset(request.focus_refs):
                raise ApplicationError("COHORT_SCOPE", "历史焦点与本次集合不符。", status_code=422)
        sources, cohort_results = attach_cohorts(
            sources, request.cohorts, cited, request.summary_only,
        )
    atoms = validated_report_atoms(sources)

    def expanded_refs(references):
        """判断引用展开为原始依据；引用判断不能绕过用户子问题的覆盖校验。"""
        result, visiting = set(), set()

        def visit(ref):
            if ref not in atoms or ref in visiting:
                raise ApplicationError(
                    "ANALYSIS_REPORT_REFERENCE", "判断证据链不完整，请重新取数。", status_code=422
                )
            if ref in result:
                return
            visiting.add(ref)
            for parent in atoms[ref].get("input_refs", []):
                visit(parent)
            visiting.remove(ref)
            result.add(ref)

        for ref in references:
            visit(ref)
        return result

    # 先核对全部来源和运算，再投影恢复范围；不能靠裁剪隐藏坏的依据链。
    # 历史追问和多主题仍依其本轮目标交付；单个当前筛选直接使用执行出的完整集合。
    filter_sources = (
        filter_report_sources(current)
        if not lost_focus else []
    )

    def direct_observations(items):
        return not (request.sections or request.calculation_refs or filter_sources) and all(
            not source.get("topic_execution") and not source["plan"].get("inquiry")
            and source["plan"]["steps"]
            and all(step["method"] == "observe" for step in source["plan"]["steps"])
            for source in items
        )

    # 只有新协议的正式原稿可以走自然表达；撤权、失败恢复和历史兼容入口仍独立处理。
    model_draft = request.narrative_contract is not None and not request.fallback
    # 分析原文与显式签发的事实分开处理。此协议只改变撰写方式，不能凭空增加来源。
    # 主题执行信息由 Agent 持有，后端的运行快照只存正式取数。不能依赖快照中的主题标记。
    analytical = model_draft and (
        bool(cohort_results) or request.narrative_contract == "analysis_v1"
    )
    quantity_review = False
    # 历史事实不能改变本轮补查是否查空，先按本轮实际执行判断，再分别核验缺口和引用。
    empty_followup = (
        bool(current and (context_refs or request.history_available))
        and (direct_observations(current) or model_draft)
        and combined_query_execution(current)["status"] == "completed"
        and all(
            source.get("execution_mode") == "inquiry"
            and not (source.get("has_fact_conflicts") or source.get("inquiry_issues")
                     or source.get("common_date_status"))
            and not any(
                atom["type"] in {"fact", "calculation"} for atom in source["evidence_items"]
            )
            for source in current
        )
    )
    if request.fallback or reuse_view:
        expanded_refs(atoms)
    if lost_focus:
        # 指定目标全被撤回，只交付失效原因。未指定焦点时才可按完整来源恢复。
        sources = [{**source, "evidence_items": [], "observations": [], "rows": [],
                    "actual_dates": [], "tasks": [], "empty_coverages": [], "row_count": 0,
                    "metric_descriptors": [], "coverage_checks": [], "analysis_date": None}
                   for source in sources if source.get("withdrawn_refs")]
        current = [source for source in sources if source["run_ref"] not in context_refs]
        first = (current or sources)[0]
    elif focus_changed:
        # 范围仍由原运行审计，展示只取原选择中仍有效的引用，不扩展同一运行的其他结果。
        coverage_sources = sources
        sources = focused_sources(sources, request.focus_refs)
        current = [source for source in sources if source["run_ref"] not in context_refs]
        first = (current or sources)[0]
        filter_sources = [source for source in current if any(
            obs["type"] == "filter" and obs["ref"] in request.focus_refs
            for obs in source["observations"]
        )]
    elif request.fallback:
        selected = expanded_refs(request.focus_refs)
        for source in sources:
            source["evidence_items"] = [
                atom for atom in source["evidence_items"]
                if atom["ref"] in original_refs or atom["ref"] in selected
            ]
        if current:
            current = [source for source in sources if source["run_ref"] not in context_refs]
            history_refs = {
                atom["ref"] for source in sources if source["run_ref"] in context_refs
                for atom in source["evidence_items"]
            }
            # 跨运行计算在完整来源中展开父链；本轮目标保持完整，历史只保留所选依据。
            history = []
            history_focus = []
            if any(
                atom["type"] == "fact" and atom.get("value") is not None
                for source in current for atom in source["evidence_items"]
            ):
                history_focus = request.focus_refs
            elif empty_followup and selective_recovery:
                # 补查全空时仅恢复原稿明确引用且被选中的背景，不因加载过或选图而带回旧数。
                cited = {ref for ref, _ in REFERENCE_TOKEN.findall(request.summary)}
                # 常规交付允许用户要求的跨期参考。纠错耗尽后无法确认用途，
                # 指定日已查空的同机构同指标及其派生判断不从历史恢复。
                missing = {
                    (org, metric["code"])
                    for source in current
                    if source["date_selection"] == "exact" and source["requested_start"]
                    and source["requested_start"] == source["requested_end"]
                    for org in source["org_codes"] for metric in source["metric_descriptors"]
                }
                excluded = {
                    ref for ref in history_refs
                    if (atoms[ref].get("org_code"), atoms[ref].get("metric_code")) in missing
                }
                history_focus = [
                    ref for ref in request.focus_refs if ref in cited and ref in history_refs
                    and not expanded_refs([ref]).intersection(excluded)
                ]
                request = request.model_copy(update={
                    "value_refs": [ref for ref in request.value_refs if ref in history_focus],
                    "value_formats": [
                        spec for spec in request.value_formats if spec.ref in history_focus
                    ],
                })
            if history_focus and selected & history_refs:
                history = [
                    source for source in focused_sources(sources, history_focus)
                    if source["run_ref"] in context_refs
                ]
            sources = [*current, *history]
            # 正文已选到本轮事实时，恢复只交付这些事实及其完整依赖。
            # 没有本轮事实的旧请求仍保留原目标，不能用历史数值替换目标期缺数。
            if not filter_sources and any(
                atom["ref"] in selected and atom["type"] in {"fact", "calculation"}
                for source in current for atom in source["evidence_items"]
            ):
                # 展示选择不改变执行覆盖：缺数、未完成项和查询权限仍来自原始来源。
                coverage_sources = sources
                empty_current = [
                    source for source in current
                    if not any(atom["type"] == "fact" for atom in source["evidence_items"])
                ]
                sources = [
                    *empty_current,
                    *focused_sources(sources, request.focus_refs),
                ]
                current = [source for source in sources if source["run_ref"] not in context_refs]
                first = (current or sources)[0]
    original_scope = {code for source in sources for code in source["org_codes"]}
    if reuse_view:
        sources = focused_sources(sources, request.focus_refs)
        first = sources[0]
    if coverage_sources is None:
        coverage_sources = sources
    strict_reference = any(source.get("common_date_status") for source in current or sources)
    if strict_reference and not model_draft:
        # 严格条件未满足时按实际日期交付参考值。
        request = request.model_copy(update={"summary": "", "sections": [], "value_refs": []})
    atoms = {item["ref"]: item for source in sources for item in source["evidence_items"]}
    metrics = {item["code"]: item for source in sources for item in source["metric_descriptors"]}
    formats_by_ref: dict[str, ValueFormat | None] = {}
    def prose_refs(text):
        remaining = re.sub(r"\{\{([^{}]+)\}\}", "", text)
        if "{{" in remaining or "}}" in remaining:
            raise ApplicationError(
                "ANALYSIS_REPORT_FORMAT",
                "事实引用必须完整闭合且非空，请检查 {{...}} 格式。",
                status_code=422,
            )
        return [re.sub(r"\|(?:" + REFERENCE_MODES + ")$", "", ref)
                for ref in re.findall(r"\{\{([^{}]+)\}\}", text)]

    value_refs = list(dict.fromkeys(request.value_refs))
    diagnostic = bool(request.presentation and request.presentation.profile == "diagnostic")
    # 取值清单只用于普通观测的数值格式与引用核对。
    direct_observation = direct_observations(coverage_sources or sources)
    if diagnostic and direct_observation and not (
        value_refs or strict_reference or selective_recovery
        or (model_draft and not any(a["type"] in {"fact", "calculation"} for a in atoms.values()))
    ):
        chosen = list(dict.fromkeys(
            request.focus_refs if request.fallback else prose_refs(request.summary)
        ))
        if not chosen and validate_draft and not analytical:
            raise ApplicationError("ANALYSIS_REPORT_REFERENCE", "请引用本轮已核验的观察值。", status_code=422,
                                   details={"reason": "missing_body_reference"})
        if all(ref in atoms and atoms[ref]["type"] == "fact" and atoms[ref].get("value") is not None for ref in chosen):
            value_refs = chosen
    observation_diagnosis = bool(diagnostic and direct_observation and value_refs)
    default_amount_refs = set(value_refs) if observation_diagnosis else set()
    if request.explicit_comparison_values:
        # 差额的正负表达和展示单位分别确定；已核实量纲的幅度沿用金额格式。
        difference_codes = {code for code, metric in metrics.items()
                            if is_raw_amount_difference(metric, metrics.values())}
        for text in [request.summary, *(section.text for section in request.sections),
                     *(section.title for section in request.sections)]:
            default_amount_refs.update(
                match[1] for match in REFERENCE_TOKEN.finditer(text)
                if atoms.get(match[1], {}).get("metric_code") in difference_codes
                and (match[2] in {"signed", "magnitude", "change"}
                     or match[2] == "cite" and CITED_QUANTITY.search(text, 0, match.start()))
            )
    compact_fallback = request.fallback and request.fallback_summary and not selective_recovery
    # 正式表格或逐项引用已展示名单时，筛选判断只展开条件和家数。榜内筛选保留原排名范围。
    filter_counts = {
        item["ref"]: item["count_text"]
        for source in filter_sources for item in source["observations"]
        if item["type"] == "filter" and item.get("count_text") and not item.get("ranking_step_id")
    } if not (compact_fallback or request.preview or selective_recovery or model_draft) else {}
    if request.summary_only:
        filter_counts = {
            item["ref"]: item.get("count_text") or (
                f"{item['date']}，符合筛选条件的机构共{len(set(item['matched_org_codes']))}家。"
            )
            for source in filter_sources for item in source["observations"]
            if item["type"] == "filter"
        }
    # 排名和计算沿用已核验的顺序、输入与精度；普通取值可压缩为少量观测值。
    compact_observations = compact_fallback and all(
        step["method"] == "observe" for source in sources for step in source["plan"]["steps"]
    ) and not any(atom["type"] == "calculation" for source in sources for atom in source["evidence_items"])
    user_display = (request.explicit_comparison_values or compact_observations or strict_reference) and all(
        source.get("execution_mode") == "inquiry" for source in sources
    )
    presentations = value_presentations(
        sources, request.value_formats, formats_by_ref=formats_by_ref,
        fallback=request.fallback and not selective_recovery,
        default_amount_refs=default_amount_refs, user_display=user_display,
    )
    unconfirmed_codes = {code for code, metric in metrics.items() if unconfirmed_ratio(metric)}
    expanded_refs(atoms)
    unconfirmed_refs = (
        {
            ref
            for ref in atoms
            if any(
                atoms[parent].get("metric_code") in unconfirmed_codes
                for parent in expanded_refs([ref])
            )
        }
        if unconfirmed_codes
        else set()
    )
    fact_ids = {atom["fact_id"] for atom in atoms.values() if atom.get("fact_id")}
    if any(set(atom.get("input_fact_refs", [])) - fact_ids for atom in atoms.values()):
        raise ApplicationError(
            "ANALYSIS_REPORT_REFERENCE", "计算依据不完整，请重新取数。", status_code=422
        )
    verified_coverages = []
    organizations = []
    if request.summary_only or (request.availability_requests and not request.preview):
        with service.tasks.uow_factory() as uow:
            organizations = uow.organization_catalog.list_enabled()
    if request.availability_requests and not request.preview:
        org_names = {item.code: item.name for item in organizations}
        for spec in request.availability_requests:
            if (
                spec.dimension != "dates"
                or (spec.start is None) != (spec.end is None)
                or not spec.metric_codes
                or not spec.org_codes
                or set(spec.org_codes) - org_names.keys()
                or not any(
                    set(spec.org_codes) <= set(source["org_codes"])
                    and set(spec.metric_codes)
                    <= {metric["code"] for metric in source["metric_descriptors"]}
                    for source in current_queries
                )
            ):
                raise ApplicationError(
                    "ANALYSIS_REPORT_SCOPE",
                    "日期覆盖须限定本轮指标与机构，日期边界须成对提供。",
                    status_code=422,
                )
            try:
                coverage = execute_availability(
                    spec,
                    actor,
                    service.execution,
                    service.execution.planner.dialect,
                    {code: semantics.items[code].name for code in spec.metric_codes},
                    {code: org_names[code] for code in spec.org_codes},
                )
            except PermissionDeniedError as exc:
                raise ApplicationError(
                    "ANALYSIS_FORBIDDEN",
                    "无权读取日期覆盖范围。",
                    status_code=403,
                ) from exc
            if coverage["org_count"] != len(spec.org_codes):
                raise ApplicationError(
                    "ANALYSIS_FORBIDDEN",
                    "日期覆盖范围的权限已变化。",
                    status_code=403,
                )
            verified_coverages.append(coverage)

    # 名次沿用执行器的排序结果，不按报告文字重新排序；历史回执缺字段时不猜名次。
    rankings_by_fact: dict[str, list[dict]] = {}
    ranking_judgments = set()
    for source in sources:
        source_atoms = {atom["ref"]: atom for atom in source["evidence_items"]}
        facts_by_id = {
            atom["fact_id"]: atom
            for atom in source_atoms.values()
            if atom["type"] == "fact" and atom.get("fact_id")
        }
        ranking_steps = {step["id"]: step for step in source["plan"]["steps"]}
        for observation in source["observations"]:
            atom = source_atoms.get(observation.get("ref"), {})
            step = ranking_steps.get(observation.get("step_id"), {})
            rank = observation.get("rank")
            fact_refs = observation.get("fact_refs", [])
            fact = facts_by_id.get(fact_refs[0], {}) if len(fact_refs) == 1 else {}
            metric = metrics.get(fact.get("metric_code"), {})
            if (
                observation.get("type") != "ranking"
                or atom.get("judgment_kind") != "ranking"
                or type(rank) is not int
                or not 1 <= rank <= step.get("top_n", 0)
                or step.get("method") != "ranking"
                or not fact
                or fact.get("value") is None
                or observation.get("position") != step.get("position")
                or atom.get("rank") != rank
                or atom.get("position") != step.get("position")
                or observation.get("metric") != fact.get("metric_code")
                or metric.get("binding_ref") not in step.get("metric_refs", [])
                or fact["ref"] not in atom.get("input_refs", [])
                or fact["fact_id"] not in observation.get("comparison_fact_refs", [])
                or any(
                    observation.get(key) != fact.get(key) or atom.get(key) != fact.get(key)
                    for key in ("org_code", "date")
                )
            ):
                continue
            rankings_by_fact.setdefault(fact["ref"], []).append(atom)
            ranking_judgments.add(atom["ref"])

    invalid_binding_refs: set[str] = set()
    for binding in request.fact_bindings:
        atom = atoms.get(binding.ref)
        if (
            not atom
            or atom["type"] != "fact"
            or any(
                atom.get(key) != value
                for key, value in {
                    "org_code": binding.org_code,
                    "metric_code": binding.metric_code,
                    "date": binding.date.isoformat(),
                }.items()
            )
        ):
            if selective_recovery:
                invalid_binding_refs.add(binding.ref)
                continue
            raise ApplicationError(
                "ANALYSIS_REPORT_REFERENCE",
                "声明的机构、指标或统计日与事实引用不一致，请核对引用坐标。",
                status_code=422,
            )

    def is_temporal_comparison(atom):
        if atom["type"] not in {"fact", "calculation"}:
            return False
        if analysis_comparison(atom, metrics.get(atom.get("metric_code"), {})):
            return True
        # 跨时点补算可没有固定同比/环比枚举，比较身份取自已复核的两条输入。
        refs = atom.get("input_refs", [])
        if (atom["type"] != "calculation" or atom.get("name") not in {"difference", "change_rate"}
                or len(refs) != 2):
            return False
        current, base = (atoms[ref] for ref in refs)
        return bool(current.get("org_code") and current["org_code"] == base.get("org_code")
                    and current.get("date") and base.get("date") and current["date"] > base["date"])

    direction_kinds = {"comparison_direction", "baseline_divergence"}

    def citation_has_value(text, match):
        atom = atoms[match[1]]
        if atom["type"] not in {"fact", "calculation"} or atom.get("value") is None or match[1] in unconfirmed_refs:
            return False
        bound = CITED_QUANTITY.search(text[:match.start()])
        if bound:
            quantity = bound[1]
            shown = presentations.get(match[1])
            # 无符号的比较幅度可以对应负差额，显式符号须与来源一致。
            magnitude = quantity[0].isdigit() and comparison_fact(match[1])
            if shown and shown["kind"] == "money":
                # 金额可引用已舍入的展示值，也可按来源单位写出精确原值。
                parsed = parse_quantity(quantity)
                if parsed and parsed.unit in MONEY_UNIT_SCALES and accepts_raw_unit(match[1], parsed.unit):
                    source_value = Decimal(str(atom["value"]))
                    if parsed.value == (abs(source_value) if magnitude else source_value):
                        return True
            if matches_fact_quantity(quantity, atom, shown):
                return True
            if magnitude and Decimal(str(atom["value"])) < 0:
                return matches_fact_quantity("-" + quantity, atom, shown)
        return False

    def comparison_fact(ref):
        atom = atoms[ref]
        if atom["type"] == "fact" and atom.get("value") is not None:
            return analysis_comparison(atom, metrics.get(atom.get("metric_code"), {}))
        return None

    def magnitude_encoding_confirmed(ref):
        for parent in expanded_refs([ref]):
            atom = atoms[parent]
            metric = metrics.get(atom.get("metric_code"), {})
            comparison = comparison_fact(parent)
            if parent in unconfirmed_refs or presentations.get(parent, {}).get(
                "encoding_unconfirmed"
            ):
                return False
            raw = atom.get("value_policy", metric.get("value_policy")) == "source_raw_v1"
            ratio = metric.get("quantity_kind") == "ratio" or comparison and comparison[1] == "rate"
            if raw and ratio and metric.get("source_value_encoding") not in {"ratio", "percent"}:
                return False
        return True

    def known_direction(ref):
        comparison = comparison_fact(ref)
        if comparison:
            # 正式差额的符号不随百分数缩放而变；幅度仍须按来源编码核验。
            return comparison[1] == "difference" or magnitude_encoding_confirmed(ref)
        atom = atoms[ref]
        return (atom.get("judgment_kind") in direction_kinds and bool(atom.get("input_refs"))
                and all(known_direction(parent) for parent in atom["input_refs"]))

    def reference_displays(text):
        """区分数值、方向、已签发判断与仅作依据的引用，共用于正文、恢复和图表。"""
        displays: dict[str, str | None] = {}
        project = False
        for match in REFERENCE_TOKEN.finditer(text):
            ref, mode = match[1], match[2]
            comparison = comparison_fact(ref)
            if mode == "direction":
                project = True
            elif atoms[ref].get("judgment_kind") in direction_kinds:
                mode, project = "finding", True
            elif mode == "cite":
                if citation_has_value(text, match):
                    mode = "change" if comparison else "signed"
                else:
                    mode = "direction" if comparison else "cite"
                project |= bool(comparison)
            elif mode is None and request.explicit_comparison_values and comparison:
                if formats_by_ref.get(ref):
                    mode, project = "change", True
                elif user_display and presentations.get(ref, {}).get("kind") == "ratio" and magnitude_encoding_confirmed(ref):
                    mode = "change"
            # 同一事实还显式展示数值时，不因随后用于佐证而隐藏该值。
            if ref not in displays or displays[ref] == "cite" or displays[ref] == "direction" and mode != "cite":
                displays[ref] = mode
        return displays, project

    source_dates = {day for source in sources for day in source["actual_dates"]}
    org_names = {code: name for source in sources
                 for code, name in zip(source["org_codes"], source["org_names"], strict=True)}

    def fact_projection(displays):
        """只从被选中的事实与判断生成表述，不从不可见来源引用推导原因。"""
        parts = []
        for ref, mode in displays.items():
            atom = atoms[ref]
            metric = metrics.get(atom.get("metric_code"), {})
            period = comparison_fact(ref)
            scope = (f"截至{atom['date']}，" if atom.get("date") and len(source_dates) > 1 else "")
            scope += atom.get("org_name") or org_names.get(atom.get("org_code"), "")
            scope += "的" if scope and not scope.endswith("，") else ""
            if mode in {"direction", "finding"} and (not known_direction(ref) or mode == "direction" and not period):
                part = scope + (metric.get("name") or "所选指标") + "缺少可核验方向的正式比较口径。{{" + ref + "|cite}}"
            elif mode == "finding":
                org = org_names.get(atom.get("org_code"), "") if len(org_names) > 1 else ""
                part = (org + "：" if org else "") + "{{" + ref + "}}"
            elif mode == "direction":
                part = scope + comparison_label(metric) + PERIODS[period[0]] + "{{" + ref + "|direction}}。"
            elif mode == "cite":
                continue
            elif atom["type"] == "fact" and atom.get("value") is not None:
                if period and mode in {"change", "magnitude"}:
                    change = PERIODS[period[0]] + "{{" + ref + "|change}}。"
                    part = scope + comparison_label(metric) + change
                else:
                    label = metric["name"]
                    part = scope + label + "为{{" + ref + "|signed}}。"
            else:
                part = "{{" + ref + ("|" + mode if mode else "") + "}}"
            if part not in parts:
                parts.append(part)
        return "".join(parts)

    def body_record(index, evidence, text):
        record: BodyEvidence = {"paragraph": index, "evidence_refs": sorted(evidence)}
        displays, _ = reference_displays(text)
        # 筛选判断的输入包含未入选机构，绘图只取本段展示值和程序名单中的命中行。
        if any(
            mode in {"cite", "direction", "finding"}
            or atoms[ref].get("judgment_kind") in {"filter", "cohort"}
            for ref, mode in displays.items()
        ):
            values = {ref for ref, mode in displays.items() if mode not in {"cite", "direction", "finding"}
                      and atoms[ref]["type"] in {"fact", "calculation"} and atoms[ref].get("value") is not None}
            if values != set(evidence):
                record["chart_refs"] = sorted(values)
        return record

    def accepts_raw_unit(ref, unit):
        atom = atoms[ref]
        metric = metrics.get(atom.get("metric_code"), {})
        raw = atom.get("value_policy", metric.get("value_policy")) == "source_raw_v1"
        source_unit = None if raw else atom.get("unit") or metric.get("unit")
        encoding = (metric.get("source_value_encoding") if raw
                    else atom.get("value_encoding") or metric.get("value_encoding"))
        if encoding:
            return (encoding, unit.replace("％", "%")) in {("percent", "%"), ("ratio", "比值")}
        if source_unit == "名" or raw and metric.get("quantity_kind") == "ranking":
            return unit in {"名", "位"}
        return source_unit == unit and source_unit not in {"%", "％"}

    def plain_cell(text):
        return text.replace("**", "").replace("__", "").strip()

    def validate_references(text, references=None):
        refs = prose_refs(text)
        if invalid_binding_refs.intersection([*refs, *(references or [])]):
            raise ApplicationError(
                "ANALYSIS_REPORT_REFERENCE",
                "该段事实坐标与已核实的机构、指标或统计日不一致。",
                status_code=422,
            )
        if set(refs) - atoms.keys() or references is not None and set(references) - atoms.keys():
            raise ApplicationError(
                "ANALYSIS_REPORT_REFERENCE",
                "报告包含不存在的事实引用，请使用回执中的原子ref。",
                status_code=422,
                details={"reason": "unknown_draft_reference"},
            )
        expanded_refs([*refs, *(references or [])])
        if validate_draft:
            for ref, mode in REFERENCE_TOKEN.findall(text):
                shown = presentations.get(ref, {})
                if (mode in {"direction", "change", "magnitude"}
                        and comparison_fact(ref) and shown.get("encoding_unconfirmed")
                        and (mode != "direction" or not known_direction(ref))):
                    name = metrics[atoms[ref]["metric_code"]]["name"]
                    raise ApplicationError(
                        "ANALYSIS_REPORT_NUMBER",
                        f"{name}的比例编码未确认，核实的原值为{shown['value']}。请用该来源的|signed引用展示原值，"
                        "注明比例口径待确认，或用正式差额的|direction展示方向。请移除未经核实的百分数或百分点换算。",
                        status_code=422,
                    )
        return refs

    # 段号与章节定位沿用正文编排。只有实际展开比较引用时才记录幅度前缀。
    change_anchors: dict[tuple[int | None, int], list[tuple[str, str, str]]] = {}

    def confirmed_change_unit(ref, magnitude):
        atom = atoms[ref]
        metric = metrics.get(atom.get("metric_code"), {})
        shown = presentations.get(ref, {})
        if not magnitude_encoding_confirmed(ref):
            return False
        if atom.get("value_policy", metric.get("value_policy")) == "source_raw_v1":
            encoding = metric.get("source_value_encoding")
            return shown.get("kind") == "ratio" and (
                encoding in {"ratio", "percent"} and magnitude.endswith(("%", "个百分点"))
                or encoding == "ratio" and magnitude.startswith("比值")
            )
        unit = atom.get("unit") or metric.get("unit")
        if unit in MONEY_UNIT_SCALES:
            return magnitude.endswith(tuple(MONEY_UNIT_SCALES))
        if unit in {"%", "％"}:
            encoding = atom.get("value_encoding") or metric.get("value_encoding")
            return encoding in {"ratio", "percent"} and magnitude.endswith(("%", "个百分点"))
        return bool(unit and magnitude.endswith(unit))

    def render(text, references=None, location="主要判断", used_refs=None, *, change_target=None):
        def reject_number(value: str, *, unbound_table: bool = False) -> NoReturn:
            raise ApplicationError(
                "ANALYSIS_REPORT_NUMBER",
                f"{location}的结构化展示值与引用不一致：{value}。"
                "请核对引用的指标、机构、统计期、数值和单位；直接用{{ref}}展示已有结果。"
                "新增差额、增幅或倍数须先调用analysis_calculate取得计算结果；"
                "{{ref|cite}}仅关联依据，不能使不匹配或未经计算的数值通过核验。"
                "保留已正确的内容，只修正所指出的数值表达。",
                status_code=422,
                details={"reason": "unbound_table"} if unbound_table else None,
            )

        refs = validate_references(text, references)
        if any(
            ref in unconfirmed_refs and not (
                mode == "signed" and atoms[ref]["type"] == "fact"
                and presentations.get(ref, {}).get("encoding_unconfirmed")
                or atoms[ref].get("judgment_kind") in direction_kinds and known_direction(ref)
            ) for ref, mode in REFERENCE_TOKEN.findall(text)
            if mode in {"", "signed", "magnitude", "change"}
        ):
            raise ApplicationError(
                "ANALYSIS_REPORT_NUMBER",
                f"{location}引用了数值口径尚未确认的比率，请说明暂不用于分析，原始记录保留在明细中。",
                status_code=422,
            )
        def unsigned_display(display: str) -> str:
            # 已签发的缩放展示只去掉符号，保留单位和极小值的精度提示。
            return re.sub(r"^([^\d+-]*?)(?:[+-](?=\d)|负值，绝对值(?=小于))",
                          r"\1", display, count=1)

        def change_value(ref, mode):
            atom = atoms[ref]
            # 自定义金额测算有核验过的带符号结果，可取绝对值，不能推导同比或环比方向。
            if (mode == "magnitude" and atom["type"] == "calculation" and atom.get("formula")
                    and atom.get("calculation_id") and atom.get("unit") in MONEY_UNIT_SCALES):
                return Decimal(str(atom["value"])), unsigned_display(atom["display"])
            metric = metrics.get(atom.get("metric_code"), {})
            catalog_magnitude = (
                mode == "magnitude" and presentations.get(ref, {}).get("kind") in {"ratio", "money"}
                and catalog_comparison_role(atom, metric)
            )
            if (not (is_temporal_comparison(atom) or catalog_magnitude) or atom.get("value") is None
                    or not magnitude_encoding_confirmed(ref)):
                reject_number(f"{ref}（{atom.get('metric_name') or atom.get('metric_code') or '当前数值'}）的方向展示需要正式比较值，请用普通引用说明口径或补查可比证据")
            value = Decimal(str(atom["value"]))
            if ref in presentations:
                unsigned = format_value(
                    {**atom, "value": value.copy_abs()}, metric,
                    formats_by_ref.get(ref), user_display=user_display,
                )
                if unsigned is None:
                    reject_number("比较值无法按已确认格式展示")
                return value, unsigned["display"]
            return value, unsigned_display(atom["display"])

        def same_quantity(ref, mode, literal):
            presentation = presentations.get(ref)
            if mode in {"change", "magnitude"}:
                _, magnitude = change_value(ref, mode)
                presentation = {"display": magnitude}
            value = parse_quantity(literal)
            actual = parse_quantity((presentation or atoms[ref])["display"])
            if value and actual and value.unit != actual.unit:
                if not {value.unit, actual.unit} <= MONEY_UNIT_SCALES.keys():
                    return False
                # 查询回执与报告可能选用不同的金额单位。只认原值按正式展示规则换算的结果。
                atom = atoms[ref]
                verified_formula = (
                    model_draft and atom["type"] == "calculation"
                    and atom.get("value_policy") == "derived_v1"
                    and atom.get("calculation_id") and atom.get("formula")
                )
                if ((atom["type"] == "fact" or verified_formula) and atom.get("value") is not None
                        and atom.get("value_policy") != "source_raw_v1"):
                    amount = Decimal(str(atom["value"]))
                    if mode in {"change", "magnitude"}:
                        amount = amount.copy_abs()
                    reply = money_reply_fields(amount, atom.get("unit"))
                    if (reply.get("reply_unit") == value.unit
                            and Decimal(reply["reply_value"]) == value.value):
                        return True
            if not matches_fact_quantity(literal, atoms[ref], presentation):
                reject_number(literal)
            return True

        # 只绑定紧跟引用的纯数量括号；每个幅度都使用该引用的正式展示口径复核。
        markup = r"(?:\*\*|__|\*|_)?"
        reference = (
            rf"{markup}\{{\{{(?P<ref>[^{{}}|]+)"
            rf"(?:\|(?P<mode>signed|change|magnitude))?\}}\}}{markup}"
        )
        def bracket(inner):
            return rf"[ \t]*[（(][ \t]*(?:即[ \t]*)?(?:[约≈][ \t]*)?{inner}[ \t]*[）)]"

        quantity = rf"{markup}(?P<literal>{QUANTITY_PATTERN}){markup}"
        amount_note = re.compile(bracket(quantity))
        notes = bracket(rf"{markup}{QUANTITY_PATTERN}{markup}")

        def attached_values(match):
            # 不同量纲可独立并列，例如金额后的户数；相同量纲必须与引用一致。
            def verify_note(note):
                if not same_quantity(match["ref"], match["mode"], note["literal"]):
                    return note[0]
                # 仅在复核副本中遮住已经逐一核准的注释。保留单元格偏移和原稿中的换算。
                return " " * len(note[0]) if model_draft else ""

            return amount_note.sub(verify_note, match["notes"])

        def attached_reference(match, *, checking=False):
            ref, mode = match["ref"], match["mode"]
            if not same_quantity(ref, mode, match["literal"]):
                return match[0]
            atom = atoms[ref]
            if (mode is None and request.explicit_comparison_values and is_temporal_comparison(atom)
                    and atom.get("value") is not None and Decimal(str(atom["value"])) < 0):
                reject_number("负比较值需要显式方向或有符号引用")
            first = " " * len(match["first"]) if checking else match["first"]
            kept = (match["reference"] if mode in {"change", "magnitude"}
                    else first + "{{" + ref + "|cite}}")
            checked_notes = attached_values(match)
            return kept + (match["notes"] if model_draft and not checking else checked_notes)

        checked_text = re.sub(
            rf"(?P<reference>{reference})(?P<notes>(?:{notes})+)",
            lambda match: match["reference"] + attached_values(match), text,
        )
        reverse = re.compile(
            rf"(?P<first>{quantity})" + bracket(rf"(?P<reference>{reference})")
            + rf"(?P<notes>(?:{notes})*)",
        )
        value_text = reverse.sub(attached_reference, text if model_draft else checked_text)
        if model_draft:
            # “数值（引用）”和“引用（数值）”均先核对，再检查未绑定的其余数字。
            checked_text = reverse.sub(lambda m: attached_reference(m, checking=True), checked_text)
            claim_refs = [*refs, *(references or [])]
            if (empty_inquiry or empty_followup or strict_reference or filter_sources
                    or any("withdrawn_refs" in source for source in sources)
                    or not completed_query
                    or any(not item["complete"] for item in coverage_sources)):
                check_followup_numbers(checked_text, set(), claim_refs)
            else:
                # 查询完整也不能为同段其他手写数值授信。提问中的假设不算取数结果。
                check_followup_numbers(
                    checked_text, requested_quantities(include_ratio=True), claim_refs,
                    review_unbound_counts=True,
                )
        literal_refs: set[str] = set()
        signed_table_cells = []
        for header, cells in report_table_rows(checked_text if model_draft else value_text):
            if free_prose and not any(REFERENCE_TOKEN.search(c[0]) for c in cells):
                # 未绑定的分析表格只展示模型原稿，不作为正式数据或图表来源。
                continue
            cell_texts = [
                plain_cell(re.sub(r"\{\{[^{}|]+\|cite\}\}", "", cell[0])) for cell in cells
            ]
            date_cells = [_table_date(value) for value in cell_texts]
            cell_references = [prose_refs(cell[0]) for cell in cells]
            row_refs = {ref for refs in cell_references for ref in refs}
            cell_dates = [
                {atoms[ref]["date"] for ref in refs if atoms[ref].get("date")}
                for refs in cell_references
            ]
            if not _table_dates_match(date_cells, cell_dates):
                if not row_refs:
                    reject_number("表格行缺少事实引用。先回读历史来源或补查所需指标，"
                                  "未取得依据的行请省略", unbound_table=not refs)
                reject_number("表格日期与对应事实时点不一致")
            for index, column in enumerate(header):
                cell = cells[index][0]
                cell_refs = cell_references[index]
                if re.fullmatch(r"\{\{[^{}|]+\}\}", plain_cell(cell)):
                    signed_table_cells.append(cells[index][1:])
                # 表格的精确展示值有明确单元格边界，只核对本格显式关联的事实。
                literal = re.sub(r"\{\{[^{}]+\}\}", lambda match: " " * len(match[0]), cell)
                if free_prose and not cell_refs:
                    continue
                for quantity in re.finditer(QUANTITY_PATTERN, literal):
                    citation = re.match(
                        r"(?:\*\*|__|\*|_)?[ \t]*(?:[（(][ \t]*)?\{\{([^{}|]+)\|cite\}\}",
                        cell[quantity.end() :],
                    )
                    # 紧邻引用绑定本个值；无紧邻引用时仅接受本格唯一的明确来源。
                    bound = [citation[1]] if citation else cell_refs if len(cell_refs) == 1 else []
                    matching = [
                        atoms[ref] for ref in bound
                        if ref not in unconfirmed_refs
                        and atoms[ref]["type"] in {"fact", "calculation"}
                        and matches_fact_quantity(quantity[0], atoms[ref], presentations.get(ref))
                    ]
                    if not matching:
                        reject_number(quantity[0], unbound_table=not refs)
                label = re.fullmatch(
                    r"(?:排名|名次|序号)(?:[（(](前序|后序)[）)])?", plain_cell(column[0])
                )
                # cite只关联依据，不为同一单元格中手写的裸数字授信。
                ordinal = cell_texts[index]
                if date_cells[index]:
                    continue
                if not re.fullmatch(r"[+-]?\d[\d.,eE+-]*", ordinal):
                    continue
                if not label or not re.fullmatch(r"[1-9]\d{0,2}", ordinal):
                    # 数据单元格没有单位时无法推断量纲；事实使用引用，排名使用已执行名次。
                    reject_number(ordinal)
                # 纯文字清单的首列序号是排版信息，不代表机构排名。排名结果仍核对完整行归属。
                if index == 0 and label[0] == "序号" and not row_refs and not rankings_by_fact:
                    continue
                position = {"前序": "top", "后序": "bottom"}.get(label[1])
                candidates = [
                    ranking
                    for ref in row_refs
                    for ranking in rankings_by_fact.get(ref, [])
                    if ranking["rank"] == int(ordinal)
                    and (position is None or ranking["position"] == position)
                ]
                identities = {
                    (item["date"], item["position"], item["rank"], tuple(item["input_refs"]))
                    for item in candidates
                }
                if len(identities) == 1:
                    literal_refs.update(item["ref"] for item in candidates)
                else:
                    reject_number(ordinal)
        # 自然正文由模型依据来源组织；不解析数词、比较词或指代来判定整段真伪。
        # 只记录显式引用，不因措辞或数字碰巧相同就给段落补上证据。
        if references is not None and not refs and not references:
            raise ApplicationError(
                "ANALYSIS_REPORT_REFERENCE", "分析段落必须关联真实证据。", status_code=422
            )

        def display_reference(match):
            mode = match[2]
            ref = match[1]
            # 沿用事实投影对方向依据的限制，未确认倍率的增幅不能借判断或隐藏引用绕过。
            if validate_draft and (diagnostic or value_refs) and (
                atoms[ref].get("judgment_kind") in direction_kinds
                or mode == "|cite" and comparison_fact(ref)
            ) and not known_direction(ref):
                reject_number("该引用缺少可核验方向的正式比较口径")
            if mode == "|cite":
                # 正文不再重写，紧贴比较引用的金额仍需对应原始值或已核实的展示值。
                bound = CITED_QUANTITY.search(value_text, 0, match.start())
                if bound and comparison_fact(match[1]) and not citation_has_value(
                    value_text, match
                ):
                    reject_number(bound[1])
                return ""
            atom = atoms[match[1]]
            field, _, modifier = (mode or "")[1:].partition("|")
            if field in RANK_COUNT_FIELDS:
                count = atom.get(field)
                if match[1] not in ranking_judgments or type(count) is not int or count < 0:
                    reject_number("该排名判断缺少已核验的比较家数")
                return f"{count}家"
            if field in RANK_VALUE_FIELDS:
                statistic = atom.get(field)
                if ref not in ranking_judgments or not isinstance(statistic, str) or not statistic:
                    reject_number("该排名行没有已核验的同日统计值")
                return unsigned_display(statistic) if modifier == "magnitude" else statistic
            if ref in filter_counts and (not mode or mode == "|signed"):
                return filter_counts[ref]
            display = presentations.get(match[1], {}).get("display", atom["display"])
            # “第{{名次引用}}位”是引用的排版包装，只去掉展示中的重复量词，不改变名次。
            presentation = presentations.get(match[1], {})
            if (
                presentation.get("kind") == "ranking"
                and re.search(r"第\s*$", value_text[: match.start()])
            ):
                return (
                    presentation["value"]
                    if re.match(r"\s*[名位]", value_text[match.end() :])
                    else display.removeprefix("第")
                )
            if mode == "|direction":
                if not comparison_fact(match[1]) or not known_direction(match[1]):
                    reject_number("方向展示需要正式比较事实")
                return comparison_direction(Decimal(str(atom["value"])))
            # 正文的方向由模型表述，幅度引用只展开绝对值。旧引用仍交付完整短语。
            prefix = ""
            if mode in {"|magnitude", "|change"}:
                value, display = change_value(ref, mode[1:])
                if not is_temporal_comparison(atom):
                    return display
                if mode == "|change":
                    if value.is_zero():
                        return "持平"
                    prefix = "减少" if value < 0 else "增加"
            elif ((mode == "|signed" or selective_recovery and not mode)
                  and is_temporal_comparison(atom) and atom.get("value") is not None):
                value = Decimal(str(atom["value"]))
            else:
                return display
            if (
                change_target is not None and not value.is_zero()
                and not (request.preview or (request.fallback and not selective_recovery))
                and confirmed_change_unit(ref, display)
            ):
                change_anchors.setdefault(change_target, []).append(
                    ("".join(fragments) + prefix, display, "down" if value < 0 else "up")
                )
            return prefix + display

        # 首次仍要求模型明确展示形式。最后恢复时原样保留正式差额的符号，不猜测文案方向。
        if request.explicit_comparison_values and not selective_recovery:
            missing_formats = []
            for reference_index, match in enumerate(REFERENCE_TOKEN.finditer(value_text), 1):
                if match[2]:
                    continue
                atom = atoms[match[1]]
                if (atom.get("value") is not None
                        and is_temporal_comparison(atom)
                        and Decimal(str(atom["value"])) < 0
                        and not any(
                            left <= match.start() < right for left, right in signed_table_cells
                        )):
                    metric = metrics.get(atom.get("metric_code"), {})
                    name = atom.get("metric_name") or metric.get("name") or "计算结果"
                    missing_formats.append(f"第{reference_index}处引用（{name}）")
            if missing_formats:
                raise ApplicationError(
                    "ANALYSIS_REPORT_NUMBER",
                    "、".join(missing_formats) + "为负比较值。请逐处用{{ref|signed}}保留符号，"
                    "已说明方向时用{{ref|magnitude}}展示幅度。",
                    status_code=422,
                )

        fragments = []
        cursor = 0
        for match in re.finditer(r"\{\{([^{}|]+)(\|(?:" + REFERENCE_MODES + r"))?\}\}", value_text):
            fragments.append(value_text[cursor:match.start()])
            displayed_value = display_reference(match)
            fragments.append(displayed_value)
            cursor = match.end()
            if displayed_value:
                shown = presentations.get(match[1], {})
                # 同一排名引用既可展示名次，也可展示原值统计，单位跟随本次选择。
                if match[2] and match[2][1:].partition("|")[0] in RANK_VALUE_FIELDS:
                    shown = {"unit": next((u for u in ("万元", "亿元", "元", "个百分点", "%")
                                          if displayed_value.endswith(u)), None)}
                suffix = re.match(
                    rf"(?P<markup>[ \t*_]*)(?P<unit>[十百千万亿]+元|{QUANTITY_UNIT_PATTERN}|‰|比值)",
                    value_text[cursor:],
                )
                if shown.get("kind") == "raw":
                    if suffix and not accepts_raw_unit(match[1], suffix["unit"]):
                        raise ApplicationError(
                            "ANALYSIS_REPORT_FORMAT",
                            "原值未换算，所附单位与已核实的来源口径不一致。",
                            status_code=422,
                        )
                    if not shown.get("unit"):
                        continue
                unit = ("家" if match[2] and match[2][1:] in RANK_COUNT_FIELDS
                        else shown.get("unit") or atoms[match[1]].get("unit"))
                if not unit and (quantity := parse_quantity(atoms[match[1]]["display"])):
                    unit = quantity.unit
                # 引用已自带的单位只消费紧跟该引用的重复单位，不改动其他文字。
                if unit and displayed_value.endswith(unit):
                    while value_text.startswith(unit, cursor):
                        cursor += len(unit)
                if (suffix and cursor == match.end() and shown and match[2] != "|direction"
                        and re.match(r"(?:[ \t*_]*[，。；、！？,.!?:：;（()）|\n]|[ \t*_]*$)", value_text[cursor + suffix.end():])):
                    if suffix["unit"].replace("％", "%") == unit:
                        fragments.append(suffix["markup"])
                        cursor += suffix.end()
                    elif shown.get("kind") != "raw":
                        raise ApplicationError("ANALYSIS_REPORT_FORMAT", "引用已包含正式单位，请移除与其冲突的量词。",
                                               status_code=422)
        rendered = "".join([*fragments, value_text[cursor:]])
        if used_refs is not None:
            used_refs.update(expanded_refs([*refs, *literal_refs, *(references or [])]))
        return rendered

    def requested_quantities(*, include_ratio=False):
        return {
            value for source in current for item in source["plan"]["requirements"]
            for literal in re.findall(QUANTITY_PATTERN, item["question"])
            if (value := parse_quantity(literal))
            and (value.unit in MONEY_UNIT_SCALES or include_ratio and value.unit == "%")
        }

    def scenario_quantity(text):
        return parse_quantity(text + "元" if text.endswith(("万", "亿")) else text)

    def refer_to_inputs(text, quantities):
        # 提问中的假设只能用文字指代，不能签发为查询事实。
        def placeholder(match):
            value = scenario_quantity(match[0])
            if value not in quantities:
                return match[0]
            return "您提出的比例" if value.unit == "%" else "〔提问金额〕"

        return re.sub(QUANTITY_OR_SHORT_AMOUNT, placeholder, text) if quantities else text

    def plain_explanation(text):
        return not re.search(QUANTITY_OR_SHORT_AMOUNT, plain_cell(text))

    def check_followup_numbers(text, amounts, claim_refs, *, review_unbound_counts=False):
        nonlocal quantity_review
        # 保留已核验的显式引用和提问中的假设金额。其余手写数值交原模型纠正，
        # 避免按行静默删掉依据，却留下依赖它的结论。
        fragments, offset = [], 0
        for match in REFERENCE_TOKEN.finditer(text):
            bound = CITED_QUANTITY.search(text, 0, match.start()) if match[2] == "cite" else None
            verified = bound and match[1] in atoms and citation_has_value(text, match)
            if (model_draft and bound and not verified
                    and bound[1].endswith(("元", "%", "％", "个百分点", "倍", "户", "笔"))
                    and atoms[match[1]]["type"] in {"fact", "calculation"}):
                raise ApplicationError(
                    "ANALYSIS_REPORT_NUMBER",
                    "紧邻引用的数值与该来源不符。请核对指标、期间和单位，用对应事实显示数值。",
                    status_code=422,
                )
            fragments.append(text[offset:bound.start() if verified else match.start()])
            offset = match.end()
        fragments.append(text[offset:])
        if free_prose:
            return
        remaining = refer_to_inputs(" ".join(fragments), amounts)
        if model_draft:
            # 只核验有明确量纲的业务值。自然周期、范围个数等不构成金额或比率断言。
            for match in re.finditer(QUANTITY_OR_SHORT_AMOUNT, plain_cell(remaining)):
                literal = match[0]
                # 未绑定的抽样数量与正式结果无法仅凭量词区分。明确引用已逐一核对，
                # 表格仍由单元格校验，查空、筛选及不完整结果维持原有保护。
                if review_unbound_counts and literal.endswith(("户", "笔")):
                    quantity_review = True
                    continue
                quantity = scenario_quantity(literal)
                if literal.endswith("家") and filter_sources:
                    raise ApplicationError(
                        "ANALYSIS_REPORT_NUMBER",
                        "筛选家数请直接引用已核验的筛选结果。未签发结果时说明限制，不能报告家数。",
                        status_code=422,
                    )
                if not literal.endswith((
                    "元", "亿", "万", "%", "％", "个百分点", "倍", "户", "笔",
                )):
                    continue
                if not quantity or not any(
                    atoms[ref]["type"] in {"fact", "calculation"} and ref not in unconfirmed_refs
                    and matches_fact_quantity(
                        literal, atoms[ref], presentations.get(ref) or atoms[ref],
                    )
                    for ref in claim_refs
                ):
                    raise ApplicationError(
                        "ANALYSIS_REPORT_NUMBER",
                        f"有未核实的数值（{literal}）。引用已取得的对应事实，缺数时说明限制，"
                        "仅修正相关断言及依赖它的判断。",
                        status_code=422,
                    )
            return
        if not plain_explanation(remaining):
            raise ApplicationError(
                "ANALYSIS_REPORT_NUMBER",
                "正文仍有未核实的数值。请回读需要保留的历史来源并重新引用，"
                "按本轮实际缺口修正相关段落及依赖它们的判断，不要重复查询。",
                status_code=422,
            )

    def verified_rows(lines, rows, amounts, *, unbound):
        header = "\n".join(lines[:2])
        kept = []
        for row, (_, cells) in zip(lines[2:], rows, strict=True):
            if not unbound and not any(REFERENCE_TOKEN.search(c[0]) for c in cells):
                continue
            if amounts:
                # 独立数值格仍按原规则核验，不能把数值列替换成文字后通过。
                standalone = {scenario_quantity(plain_cell(cell[0])) for cell in cells}
                row = refer_to_inputs(row, amounts.difference(standalone))
            try:
                render(f"{header}\n{row}")
            except ApplicationError:
                continue
            kept.append(row)
        return header, kept

    summary_refs: set[str] = set()
    body_evidence: list[BodyEvidence] = []
    sections: list[RenderedReportSection]
    # 引用与依据链是硬边界，正常、恢复和部分交付都不得跳过。
    draft_refs = [] if selective_recovery else validate_references(request.summary)
    if selective_recovery:
        # 坏引用应在所属段落内失败，不能在全篇预检时提前淘汰有效段落。
        draft_texts = [request.summary, *(section.title for section in request.sections),
                       *(section.text for section in request.sections)]
        for text in draft_texts:
            try:
                draft_refs.extend(prose_refs(text))
            except ApplicationError:
                pass
        draft_refs.extend(ref for section in request.sections for ref in section.evidence_refs)
    else:
        for section in request.sections:
            draft_refs.extend(validate_references(section.title))
            draft_refs.extend(validate_references(section.text, section.evidence_refs))
    repaired: NarrativeCoverage | None = None
    omitted_tables: list[ApplicationError] = []
    table_notice = "表格中未核实的内容已省略，已核验的结果见数据明细。"
    has_fact_conflicts = any(source.get("has_fact_conflicts") for source in sources)
    execution_uncertain = any(source.get("inquiry_issues") for source in sources)
    execution = combined_query_execution(coverage_sources)
    completed_query = (
        not has_fact_conflicts and not execution_uncertain
        and execution["status"] == "completed"
    )
    verified_empty_scope = bool(verified_coverages) or any(
        source.get("empty_coverages")
        or any(task.get("status") == "succeeded" for task in source.get("tasks", []))
        for source in sources
    )
    # 没有取值时复核已执行的任务，未完成的范围只交付缺口，不能推断为零条。
    empty_inquiry = (
        (verified_empty_scope or execution_uncertain or has_fact_conflicts or strict_reference)
        and any(source.get("execution_mode") == "inquiry" for source in sources)
        and not any(atom.get("type") in {"fact", "calculation"} for atom in atoms.values())
    )
    followup_gap = (
        _verify_empty_inquiry(
            service, actor, current, verified_coverages, summary_only=request.summary_only,
            verify_only=model_draft,
        )
        if empty_followup and not empty_inquiry else ""
    )
    followup_amounts = requested_quantities() if followup_gap else set()
    free_prose = (analytical and completed_query and not empty_inquiry and not empty_followup
                  and not strict_reference and not any(s.get("withdrawn_refs") for s in sources)
                  and any(a["type"] == "fact" and a.get("value") is not None
                          for a in atoms.values()))
    if (model_draft or status_only) and empty_inquiry:
        _verify_empty_inquiry(service, actor, sources, verified_coverages, verify_only=True)
    if model_draft and strict_reference:
        # 没有共同日时只允许按各自时点展示取值，不能签发跨日的比较或排名。
        restricted = {
            atom["ref"] for source in current or sources if source.get("common_date_status")
            for atom in source["evidence_items"]
        }
        if any(atoms[ref]["type"] not in {"fact", "gap"} and
               restricted.intersection(expanded_refs([ref])) for ref in draft_refs):
            raise ApplicationError(
                "ANALYSIS_REPORT_NUMBER", "共同统计日未确认。保留独立说明和建议，"
                "参考值按各自实际日期引用，不提交同日比较或排名。",
                status_code=422, details={"reason": "common_date_unavailable"},
            )
    filter_views: list[dict] | None = None
    companion_gaps: list[str] = []
    delivery_recovery_incomplete = False
    topic_report = (request.presentation is not None
                    and request.presentation.document_kind == "report" and validate_draft
                    and REPORT_HEADING.match(request.summary.lstrip()) is not None)

    def append_factual_paragraphs(body: list[str], items: list[NarrativeParagraph]) -> None:
        for item in items:
            validate_references(item["text"], item["evidence_refs"])
            for paragraph in re.split(r"\n\s*\n", item["text"]):
                if paragraph.strip():
                    used: set[str] = set()
                    body.append(render(paragraph, used_refs=used, change_target=(None, len(body))))
                    summary_refs.update(used)
                    body_evidence.append(body_record(len(body), used, paragraph))

    if value_refs:
        selected = set(value_refs)
        if (not direct_observation
                or any(atoms.get(ref, {}).get("type") != "fact" or atoms[ref].get("value") is None
                       for ref in selected)
                or not (observation_diagnosis or any(spec.kind in {"raw", "ratio"} and spec.ref in selected
                                                     for spec in request.value_formats))
                or any(spec.ref not in selected for spec in request.value_formats)
                or (not request.fallback and selected != set(draft_refs))
                or (request.fallback and not selected <= set(request.focus_refs))):
            raise ApplicationError(
                "ANALYSIS_REPORT_REFERENCE", "取值清单须对应本次普通查询所选的原值及其他数值。", status_code=422
            )

    has_compound_filter_table = False
    attributed_graphs = {}

    def append_attribution(paragraphs):
        # 只补充用户选定总项的正式下钻依据，统计日和比较期各自独立。
        inquiries = [s for s in current if s.get("execution_mode") == "inquiry"]
        history = [
            s for s in sources
            if s["run_ref"] in context_refs and s.get("execution_mode") == "inquiry"
        ]
        for ref in dict.fromkeys(request.attribution_refs):
            evidence = report_lineage_evidence(
                semantics, inquiries, ref, reference_sources=history,
                presentations=presentations, include_same_scope_children=True,
            )
            if evidence:
                if model_draft:
                    # 图谱按父项签发。混合基期或含独立事实的段落不能整体归到同一父项。
                    family = set(evidence.changes.values())
                    for item in body_evidence:
                        if ref not in item["evidence_refs"]:
                            continue
                        attributed_graphs[ref] = evidence.graph
                        if set(item["evidence_refs"]) <= family:
                            item["attribution_parent_ref"] = ref
                    continue
                attributed_graphs[ref] = evidence.graph
                refs = list(evidence.changes.values())
                # 正文已展示同组变化时复用段落，只补确有依据的分项比较或贡献。
                if not any("contribution_pct" in node for node in evidence.graph["children"]):
                    shown = set(refs)
                    parent = next((
                        item for item in body_evidence
                        if "chart_refs" not in item and set(item["evidence_refs"]) == shown
                    ), None)
                    if parent is not None:
                        parent["attribution_parent_ref"] = ref
                        continue
                    if evidence.comparison_note and shown.issubset(
                        r for item in body_evidence
                        for r in item.get("chart_refs", item["evidence_refs"])
                    ):
                        paragraphs.append(evidence.comparison_note)
                        body_evidence.append({
                            "paragraph": len(paragraphs), "evidence_refs": sorted(refs),
                            "chart_refs": [], "attribution_parent_ref": ref,
                        })
                        continue
                append_factual_paragraphs(paragraphs, [{
                    "text": evidence.paragraph(), "evidence_refs": refs,
                }])
                body_evidence[-1]["attribution_parent_ref"] = ref
            elif not model_draft and any(
                     a["ref"] == ref and a["type"] == "fact" and a.get("value") is not None
                     for s in inquiries for a in s["evidence_items"]) and comparison_fact(ref):
                metric = metrics[atoms[ref]["metric_code"]]
                name = metric.get("base_name") or metric["name"]
                text = (
                    atoms[ref]["org_name"] + "的" + name + metric["value_basis"]
                    + "{{" + ref + "|change}}。当前可用数据不足以按直接下级拆解这项变化。"
                )
                append_factual_paragraphs(paragraphs, [{"text": text, "evidence_refs": [ref]}])

    # 命中名单和家数只认筛选回执。分析可以只引用对照机构，不能据此扩展名单。
    def append_filter_results(paragraphs: list[str]) -> None:
        nonlocal filter_views, has_compound_filter_table
        # 只将已经展开的正式判断视为已展示，佐证引用不会代替名单或名次。
        displayed = {
            ref for ref, mode in REFERENCE_TOKEN.findall(request.summary)
            if mode in {"", "signed", "magnitude", "change"}
        } if paragraphs else set()
        filter_views = []
        for source in filter_sources:
            detail, rows = filter_narrative(source, presentations)
            filter_views.append({**source, "rows": rows})
            if status_only:
                continue
            if model_draft:
                # 明细始终按签发的命中集合投影。原稿自行安排结论及解释的位置。
                issued = {item["ref"] for item in source["observations"]
                          if item["type"] == "filter"}
                if not free_prose and issued - displayed:
                    raise ApplicationError(
                        "ANALYSIS_REPORT_PROSE_COVERAGE",
                        "请用对应的筛选结果引用展示已核实的命中情况。候选行或出处引用不代表名单。",
                        status_code=422,
                    )
                continue
            for item in detail:
                # 超时摘要保留筛选结论和依据，逐行名单由同一批明细呈现。
                if (compact_fallback or request.summary_only) and any(
                    report_table_rows(item["text"])
                ):
                    continue
                if len(item["evidence_refs"]) == 1 and item["evidence_refs"][0] in displayed:
                    continue
                # 名单表首个引用是筛选判断，后续是每个命中行的实际展示值。
                # 正文已逐项展示时只保留正式家数、筛选条件和明细，佐证引用不算展示。
                refs = item["evidence_refs"]
                if len(refs) > 1 and set(refs[1:]) <= displayed:
                    continue
                text = item["text"]
                paragraphs.append(filter_counts.get(refs[0], text) if len(refs) == 1 else text)
                summary_refs.update(item["evidence_refs"])
                paragraph_evidence: BodyEvidence = {
                    "paragraph": len(paragraphs), "evidence_refs": item["evidence_refs"],
                }
                if "chart_refs" in item:
                    paragraph_evidence["chart_refs"] = item["chart_refs"]
                    has_compound_filter_table = True
                body_evidence.append(paragraph_evidence)
        if request.summary_only:
            return
        # 子问共享事实时分别交付其计算和判断；名单之外的数值只按独立取数范围展示。
        selected = set(atoms) - original_refs
        filter_refs = set(request.focus_refs).union(draft_refs)
        for source in sources:
            if source["run_ref"] in context_refs:
                selected.update(
                    a["ref"] for a in source["evidence_items"] if a["ref"] in filter_refs
                )
                continue
            step_refs, judgments, gaps_for_steps = companion_refs(source)
            selected.update(step_refs)
            companion_gaps.extend(gaps_for_steps)
            if model_draft or status_only:
                continue
            for ref in sorted(judgments - displayed):
                if ref in unconfirmed_refs:
                    continue
                used: set[str] = set()
                paragraphs.append(render("{{" + ref + "}}", used_refs=used))
                summary_refs.update(used)
                body_evidence.append({"paragraph": len(paragraphs), "evidence_refs": sorted(used)})
        if selected:
            filter_views.extend(focused_sources(sources, list(selected)))
        if not (model_draft or status_only) and selected - displayed:
            views = focused_sources(sources, list(selected - displayed))
            for view in views:
                # 排名只允许上面已签发的判断。部分取值在这里以事实展示，不能重算排名。
                view["plan"] = {**view["plan"], "steps": [
                    step for step in view["plan"]["steps"] if step["method"] != "ranking"
                ]}
            supplemental = fact_narrative(views)["paragraphs"]
            if supplemental:
                supplemental[0]["text"] = "补充取值\n" + supplemental[0]["text"]
            append_factual_paragraphs(paragraphs, supplemental)

    if selective_recovery and strict_reference and not request.summary and not request.sections:
        summary = "当前数据无法满足同日比较条件，暂不形成比较结论；已核实结果保留在下方数据明细中。"
        sections = []
        body_evidence = [{"paragraph": 1, "evidence_refs": []}]
        delivery_recovery_incomplete = True
    elif status_only:
        # 中断只能改变正文状态，不能把未命中或尚未签发的候选行变成结果。
        if filter_sources:
            append_filter_results([])
        if request.fallback_summary:
            summary = "模型响应超时，未能完成分析回答。"
        elif empty_inquiry:
            summary = "本轮已核对查询范围，没有可用于分析的数值。"
        elif execution_uncertain or any(source.get("complete") is False for source in sources):
            summary = (
                "本轮查询未能全部完成，已取得的结果保留在下方数据明细中；"
                "未完成范围见下方说明。"
            )
        else:
            summary = "本轮未能形成经过事实核验的分析结论，已取得的结果保留在下方数据明细中。"
        sections = []
        body_evidence = [{"paragraph": 1, "evidence_refs": []}]
        delivery_recovery_incomplete = True
    elif not model_draft and filter_sources and not (
        empty_inquiry and (has_fact_conflicts or execution_uncertain)
    ) and (
        request.fallback or empty_inquiry or not request.summary.strip()
        or not any(o["type"] == "filter" for s in filter_sources for o in s["observations"])
    ):
        paragraphs: list[str] = []
        sections = []
        append_filter_results(paragraphs)
        summary = "\n\n".join(paragraphs)
    elif (
        (compact_observations or strict_reference) and not model_draft
        and not empty_inquiry
        and not request.concise_incomplete
        and not selective_recovery
    ):
        # 正文只选取少量已授权事实。完整结果和原有查询覆盖仍由整组来源生成。
        latest_facts = {}
        for source in current or sources:
            for atom in source["evidence_items"]:
                ref = atom["ref"]
                if (atom["type"] != "fact" or atom.get("value") is None
                        or ref in unconfirmed_refs and not presentations.get(ref, {}).get("encoding_unconfirmed")
                        or not atom.get("date") or not atom.get("org_name") or atom.get("metric_code") not in metrics):
                    continue
                key = (atom["org_code"], atom["metric_code"])
                if key not in latest_facts or atom["date"] > latest_facts[key]["date"]:
                    latest_facts[key] = atom
        groups = {}
        selected = list(latest_facts.values())[:3]
        for atom in selected:
            ref = atom["ref"]
            metric = metrics[atom["metric_code"]]
            period = comparison_fact(ref) if magnitude_encoding_confirmed(ref) else None
            label = comparison_label(metric) + PERIODS[period[0]] if period else metric["name"]
            suffix = "|change" if period and period[1] == "difference" else "|signed"
            if suffix == "|signed":
                label += "增幅为" if period else "为"
            groups.setdefault((atom["date"], atom["org_name"]), []).append(label + "{{" + ref + suffix + "}}")
        paragraphs = []
        # 没有全员共同日时，只有已查范围完整且有效值同日，才用覆盖家数代替前三条示例。
        coverage_only = (
            strict_reference and not request.preview and completed_query
            and len(sources) == len(coverage_sources) == len(metrics) == 1
            and first.get("common_date_status") == "missing" and len(first["actual_dates"]) == 1
            and all(atom["date"] == first["actual_dates"][0] for atom in latest_facts.values())
            and len(selected) < len(latest_facts) < len(first["org_codes"])
            and set(first["org_codes"]) <= {
                org for task in first["tasks"]
                for org in (task.get("request") or {}).get("org_codes", [])
            }
        )
        if coverage_only:
            total, covered = len(first["org_codes"]), len(latest_facts)
            metric_name = metrics[selected[0]["metric_code"]]["name"]
            summary_refs.update(atom["ref"] for atom in latest_facts.values())
            paragraphs.append(
                f'{first["actual_dates"][0]}，在本次可查的{total}家机构中，'
                f"{covered}家有{metric_name}的有效记录，另有{total - covered}家未取得有效值。"
                "统计仅限上述可查范围。"
            )
            body_evidence.append({
                "paragraph": 1, "evidence_refs": sorted(summary_refs), "chart_refs": [],
            })
        elif strict_reference:
            paragraphs.append("以下为各机构和指标的最新可用值，按各自统计日列示，仅供参考。")
            body_evidence.append({"paragraph": 1, "evidence_refs": [], "chart_refs": []})
        if selected and not coverage_only:
            text = "。".join(f"截至{day}，{org}的" + "、".join(parts) for (day, org), parts in groups.items())
            append_factual_paragraphs(paragraphs, [{"text": text + "。", "evidence_refs": [a["ref"] for a in selected]}])
        elif not selected:
            paragraphs.append("本轮暂无可在正文确认的指标值。")
        if not coverage_only and sum(len(source["rows"]) for source in sources) > len(selected):
            paragraphs.append("其他已取得的结果可展开数据明细查看。")
        summary, sections = "\n\n".join(paragraphs), []
    elif (request.fallback and not selective_recovery) or (empty_inquiry and not model_draft):
        if empty_inquiry:
            summary = _verify_empty_inquiry(
                service, actor, sources, verified_coverages, summary_only=request.summary_only,
            )
            sections = []
            repaired = {"missing_count": 1, "replaced_gaps": [], "coverage": []}
        else:
            repaired = fact_narrative(sources, exact_run_refs=context_refs,
                                      ranking_preview_limit=3 if compact_fallback else None)
            if coverage_sources is not sources:
                # 展示投影不代表缺数；覆盖说明复用完整执行来源的同一计算规则。
                complete_coverage = fact_narrative(coverage_sources, exact_run_refs=context_refs)
                repaired["coverage"] = complete_coverage["coverage"]
                repaired["replaced_gaps"] = complete_coverage["replaced_gaps"]
                repaired["missing_count"] = complete_coverage["missing_count"]
            paragraphs = []
            # 兼容未启用简洁失败回执的旧内部调用；运行时失败链路显式选择 concise_incomplete。
            displays, project = reference_displays(request.summary)
            if not displays and value_refs and any(
                spec.kind == "raw" for spec in request.value_formats
            ):
                # 无稿恢复的显式原值沿用符号与精度，不改成方向加幅度。
                displays = dict.fromkeys(value_refs, "signed")
                project = True
            if (request.focus_refs and (project or "cite" in displays.values())
                    and displays.keys() <= set(request.focus_refs)):
                projected = fact_projection(displays)
                if not projected:
                    projected = "本轮所引资料仅作为背景，尚无明确的取值或比较结果。" + "".join(
                        "{{" + ref + "|cite}}" for ref in displays
                    )
                append_factual_paragraphs(paragraphs, [{"text": projected, "evidence_refs": list(displays)}])
            else:
                append_factual_paragraphs(paragraphs, repaired["paragraphs"])
            summary, sections = "\n\n".join(paragraphs), []
    else:
        if not request.summary and not (selective_recovery and request.sections):
            raise ApplicationError(
                "ANALYSIS_REPORT_SUMMARY", "请根据目标与事实提交核心判断。", status_code=422
            )
        failures = []
        issues = []

        def unscaled_facts(refs):
            return [
                ref for ref in sorted(expanded_refs(refs))
                if atoms[ref]["type"] == "fact" and not magnitude_encoding_confirmed(ref)
            ]

        unscaled_draft_refs = [] if selective_recovery else unscaled_facts(draft_refs)

        def validate_render(
            text, references=None, location="主要判断", used_refs=None, *,
            recover_table=False, change_target=None,
        ):
            try:
                # 各段沿用自己的数值口径。单独成段的换算没有引用时才回看原稿。
                claim_refs = [*prose_refs(text), *(references or [])]
                if followup_gap and not model_draft:
                    check_followup_numbers(text, followup_amounts, claim_refs)
                if selective_recovery and used_refs is not None and not claim_refs:
                    raise ApplicationError(
                        "ANALYSIS_REPORT_REFERENCE", "该段结论未关联本轮已核实事实。",
                        status_code=422,
                    )
                claim_unscaled_refs = unscaled_facts(claim_refs) if claim_refs else unscaled_draft_refs
                if claim_unscaled_refs and (claim_refs or not free_prose):
                    # 数字须由本段引用的已知展示值支持，不能借用其他段落的方向判断赋予它单位。
                    for match in re.finditer(QUANTITY_PATTERN, text):
                        literal = match[0]
                        quantity = parse_quantity(literal)
                        if not quantity or quantity.unit not in {"%", "个百分点"}:
                            continue
                        if any(
                            atoms[ref]["type"] in {"fact", "calculation"} and magnitude_encoding_confirmed(ref)
                            and matches_fact_quantity(literal, atoms[ref], presentations.get(ref) or atoms[ref])
                            for ref in claim_refs
                        ):
                            continue
                        pending = "、".join(f"{metrics[atoms[ref]['metric_code']]['name']}（原值{atoms[ref]['value']}）"
                                          for ref in claim_unscaled_refs)
                        raise ApplicationError(
                            "ANALYSIS_REPORT_NUMBER",
                            f"{location}的{literal}缺少可核对的来源。以下指标的比例口径待确认：{pending}。"
                            "请引用已核实的百分数或百分点来源；未定倍率差额可以用|direction说明方向，或用|signed展示原值。",
                            status_code=422,
                        )
                return render(text, references, location, used_refs, change_target=change_target)
            except ApplicationError as error:
                # 错行可能在后续单元格失败，不能把前面已登记的涨跌位置留给下一段。
                if change_target is not None:
                    change_anchors.pop(change_target, None)
                if (recover_table and not selective_recovery and not model_draft
                        and error.details == {"reason": "unbound_table"}):
                    omitted_tables.append(error)
                    return ""
                message = error.message
                if not message.startswith(location):
                    message = f"{location}：{message}"
                if model_draft and len(issues) < 12:
                    # 限于本段已经过来源校验的引用。只供定位，不能替未绑定的值推断所属指标。
                    issue = {"code": error.code, "message": message, "location": location}
                    if not request.summary_only:
                        issue["source_refs"] = list(dict.fromkeys(
                            ref for ref, _ in REFERENCE_TOKEN.findall(text)
                            if ref in atoms and ref not in unconfirmed_refs
                            and atoms[ref]["type"] in {"fact", "calculation"}
                        ))[:12]
                    issues.append(issue)
                failures.append(ApplicationError(
                    error.code, message,
                    status_code=error.status_code, details=error.details,
                ))
                return ""

        recover_table = not request.preview and all(
            source.get("execution_mode") == "inquiry" for source in sources
        )
        paragraphs = []
        for index, paragraph in enumerate(re.split(r"\n\s*\n", request.summary), 1):
            if not paragraph.strip():
                continue
            paragraph_refs: set[str] = set()
            location = f"正文第{index}段"
            omitted_count = len(omitted_tables)
            rendered = validate_render(
                paragraph, location=location, used_refs=paragraph_refs,
                recover_table=recover_table, change_target=(None, len(paragraphs)),
            )
            unbound = len(omitted_tables) > omitted_count
            if not rendered and recover_table and (selective_recovery or unbound):
                # 只拆独立表格，按原表头逐行复核。合并后再次核对整表并生成正式依据和位置。
                lines = paragraph.strip().splitlines()
                rows = list(report_table_rows(paragraph))
                if not rows or len(lines) != len(rows) + 2:
                    if unbound:
                        failures.append(omitted_tables.pop())
                    continue
                question_amounts = requested_quantities() if unbound else set()
                if len(rows) > 1 or question_amounts:
                    header, kept = verified_rows(lines, rows, question_amounts, unbound=unbound)
                    if kept:
                        paragraph = "\n".join([header, *kept])
                        rendered = validate_render(
                            paragraph, location=location, used_refs=paragraph_refs,
                            change_target=(None, len(paragraphs)),
                        )
                        if unbound and rendered and len(kept) == len(rows):
                            omitted_tables.pop()
                if unbound and not rendered:
                    # 整张附表无法展示时，保留原段位，不移动后续证据和图表位置。
                    paragraph = rendered = table_notice
            if rendered:
                paragraphs.append(rendered)
                summary_refs.update(paragraph_refs)
                body_evidence.append(body_record(len(paragraphs), paragraph_refs, paragraph))
        if filter_sources and not failures and not request.preview:
            append_filter_results(paragraphs)
        if diagnostic and request.attribution_refs and not (
            request.fallback or failures or request.preview
        ):
            # 分项依据和贡献由已核实的下钻提供，只补充到分析之后。
            append_attribution(paragraphs)
        summary = "\n\n".join(paragraphs)
        # 只有另有可独立交付的事实正文时，才略去完全无引用的附表。表格本身仍须逐格核验。
        if omitted_tables and not any(
            paragraph.strip()
            and any(atoms[ref]["type"] in {"fact", "calculation"} for ref in item["evidence_refs"])
            and not any(report_table_rows(paragraph))
            for paragraph, item in zip(paragraphs, body_evidence, strict=True)
        ):
            failures.extend(omitted_tables)
        sections = []
        for index, section in enumerate(request.sections, 1):
            section_refs: set[str] = set()
            section_location = f"章节第{index}项"
            title = validate_render(section.title, location=f"{section_location}标题")
            if not title and selective_recovery:
                continue
            text = validate_render(
                section.text, section.evidence_refs,
                location=section_location, used_refs=section_refs,
                change_target=(len(sections), 0),
            )
            if title and text:
                sections.append({
                    "title": title,
                    "text": text,
                    "evidence_refs": sorted(section_refs),
                })
        if failures and not selective_recovery:
            # 一次指出各段问题，避免模型逐段试错耗尽有界纠错预算。
            raise ApplicationError(
                failures[0].code,
                "请同时修正以下文案问题：\n"
                + "\n".join(dict.fromkeys(error.message for error in failures)),
                status_code=422,
                details={"issues": issues, "truncated": len(failures) > len(issues)}
                if model_draft else None,
            )
        if selective_recovery and failures:
            note = ("部分内容未核实，已省略。仅凭保留的数据无法确认原分析的全部结论。"
                    if summary or sections else "现有依据无法核实这次分析，请查看数据明细。")
            companion_gaps.append(note)
            summary = "\n\n".join([*paragraphs, note])
            body_evidence.append({"paragraph": len(paragraphs) + 1, "evidence_refs": []})
    if model_draft and not summary.strip() and not any(s["text"].strip() for s in sections):
        raise ApplicationError(
            "ANALYSIS_REPORT_SUMMARY", "正文没有可见内容，请根据核验结果写出回答或说明限制。",
            status_code=422,
        )
    dates = sorted({day for source in sources for day in source["actual_dates"]}
                   | {item.day for item in cohort_results})
    # 文案先通过原事实校验，再精简共同时点；不同截至日不能相互替代。
    if not strict_reference and not model_draft:
        summary = shared_date_text(summary, dates)
    counts, named = None, False
    if request.summary_only:
        # 只识别已授权的正式实体及目录别名，不根据提问措辞猜偏好，不切改模型段落。
        catalog = {item.code: item for item in organizations if item.code in authorized_names}
        entities = [
            OrganizationCatalogItem(code=code, name=name, aliases=[
                catalog[code].name, *getattr(catalog[code], "aliases", []),
            ] if code in catalog else [])
            for code, name in authorized_names.items()
        ]
        draft = "\n".join([
            summary, request.missing_inputs, REFERENCE_TOKEN.sub("", request.summary),
            *(item["title"] + "\n" + item["text"] for item in sections),
        ])
        named = bool(source_organization_codes(draft, entities))
        if named and not request.fallback:
            raise ApplicationError(
                "ANALYSIS_REPORT_SUMMARY_ONLY",
                "本轮只报告汇总。请移除机构名称和名单，保留统计日期、口径、家数和必要限制，无需重复查询。",
                status_code=422,
            )
        if completed_query and not empty_inquiry:
            counts = _inquiry_coverage_counts(
                [source for source in coverage_sources if source["run_ref"] not in context_refs]
                or coverage_sources
            )
        if status_only:
            summary = "仅汇总范围内的分析未完成，本轮不展示机构明细。"
        elif request.fallback and not empty_inquiry and named:
            # 退修后仍列名时仅保留完整执行范围可证明的统计，不沿用具名原稿及其排版锚点。
            summary, summary_refs = counts or ("本轮无法核实汇总家数，暂不形成结论。", set())
            sections = []
            body_evidence = [{
                "paragraph": 1, "evidence_refs": sorted(summary_refs), "chart_refs": [],
            }]
            change_anchors.clear()
            delivery_recovery_incomplete = True
    cohort_gaps = [
        f"集合分析第{i}步有{item.view['excluded_missing_count']}家缺值或分母为零，"
        "未纳入该步及其后续分组。"
        for i, item in enumerate(cohort_results, 1) if item.view["excluded_missing_count"]
    ]
    if request.preview:
        # 流式前缀共用来源、引用和结构化展示校验；全题覆盖与正式展示等正文完成后再处理。
        return {
            "kind": "analysis_report_preview",
            "status": "succeeded",
            "preview_text": summary,
            **({"requires_full_summary": True} if diagnostic or cohort_results else {}),
            "body_evidence": body_evidence,
            **({"value_presentations": presentations} if presentations else {}),
        }
    # 原始子问题不会因最后一次补查缩小而消失；报告必须实际引用各子问题的证据。
    for rendered_section in sections:
        rendered_section["evidence_refs"] = sorted(expanded_refs(rendered_section["evidence_refs"]))
    # 事实展示可聚焦，原计划和已执行范围仍从完整来源计算，避免把未展示当成未查询。
    coverage_current = [
        source for source in coverage_sources if source["run_ref"] not in context_refs
    ]
    cited_refs = summary_refs | {ref for section in sections for ref in section["evidence_refs"]}
    alias_gaps = _inquiry_alias_gaps(
        coverage_current, coverage_sources, cited_refs, semantics.items,
    )
    if alias_gaps and not request.fallback:
        raise ApplicationError(
            "ANALYSIS_REPORT_PROSE_COVERAGE",
            "请核对并补查明确指定的指标。" + "".join(alias_gaps),
            status_code=422,
        )
    companion_gaps.extend(alias_gaps)
    requirement_coverage = []
    # 不同运行可能使用相同的 q1 表达不同子问；按原始问题去重。
    origins = coverage_current or coverage_sources
    requirements: dict[str, dict] = {}
    for source in origins if filter_sources else origins[:1]:
        for item in source["plan"]["requirements"]:
            requirements.setdefault(item["question"], item)
    for requirement in requirements.values():
        # 各批次的q1可以指不同问题；只按完整问题关联后续取证，不凭编号并入。
        codes, related_atoms = set(), set()
        for source in coverage_current or coverage_sources:
            ids = {
                item["id"]
                for item in source["plan"]["requirements"]
                if item["question"] == requirement["question"]
            }
            requirement_steps = [
                step for step in source["plan"]["steps"] if ids.intersection(step["answers"])
            ]
            step_ids = {step["id"] for step in requirement_steps}
            binding_refs = {ref for step in requirement_steps for ref in step["metric_refs"]}
            source_codes = {
                metric["code"]
                for metric in source["metric_descriptors"]
                if metric["binding_ref"] in binding_refs
            }
            codes.update(source_codes)
            source_atoms = {atom["ref"]: atom for atom in source["evidence_items"]}
            fact_refs = {
                atom["fact_id"]: ref for ref, atom in source_atoms.items() if atom.get("fact_id")
            }
            # 新回执按实际步骤归属；旧回执只在本批来源内按步骤绑定兼容。
            pending = [
                ref
                for ref, atom in source_atoms.items()
                if (
                    step_ids.intersection(atom["step_ids"])
                    if "step_ids" in atom
                    else atom.get("metric_code") in source_codes
                )
            ]
            pending.extend(
                item["ref"]
                for item in source["observations"]
                if item.get("step_id") in step_ids and item["ref"] in source_atoms
            )
            visited = set()
            while pending:
                ref = pending.pop()
                if ref in visited or ref not in source_atoms:
                    continue
                visited.add(ref)
                atom = source_atoms[ref]
                pending.extend(atom.get("input_refs", []))
                pending.extend(
                    fact_refs[fact_id]
                    for fact_id in atom.get("input_fact_refs", [])
                    if fact_id in fact_refs
                )
            related_atoms.update(visited)
        if reuse_view and not codes:
            continue  # 历史追问只核对本次所选指标，不将旧主题冒充本轮任务。
        titles = [
            section["title"]
            for section in sections
            if related_atoms.intersection(section["evidence_refs"])
        ]
        # 一个自然回答可以同时回应多个目标，无须为通过覆盖校验拆成固定栏目。
        if related_atoms.intersection(summary_refs):
            titles.insert(0, "正文开篇")
        if (
            len(requirements) > 1
            and related_atoms
            and not titles
            and not free_prose
            and not request.fallback
        ):
            raise ApplicationError(
                "ANALYSIS_REPORT_PROSE_COVERAGE",
                f"报告遗漏原始子问题：{requirement['question']}。请在正文开篇或展开段落中回应，并引用实际证据；不要求每个子问题单独成章。",
                status_code=422,
            )
        requirement_coverage.append(
            {
                "id": requirement["id"],
                "question": requirement["question"],
                "status": "covered"
                if titles
                else "pending"
                if requirement.get("deferred_reason") and not related_atoms
                else "gap"
                if not related_atoms
                else "facts_only",
                "sections": titles,
            }
        )
    rows = report_rows(filter_views if filter_views is not None else sources,
                       presentations, rankings_by_fact)
    metric_names = {code: item.name for code, item in semantics.items.items()}
    unscaled_differences = {
        atom["metric_code"] for ref, atom in atoms.items()
        if atom.get("metric_code") in unconfirmed_codes
        and (comparison := comparison_fact(ref)) and comparison[1] == "difference"
    }
    gaps = list(
        dict.fromkeys(
            cleaned
            for item in [
                *(item for source in coverage_sources for item in source["gaps"]),
                *cohort_gaps,
                *request.planning_gaps,
                *companion_gaps,
                *([table_notice] if omitted_tables else []),
                *(
                    f"尚未完成：{item['question']}。"
                    for item in requirement_coverage
                    if item["status"] == "pending"
                ),
                *(
                    f"{metrics[code]['name']}的比例编码尚待确认，暂不展示变动幅度。"
                    if code in unscaled_differences
                    else f"{metrics[code]['name']}的数值口径尚待确认，暂不用于分析。"
                    for code in sorted(unconfirmed_codes)
                ),
            ]
            if (cleaned := public_analysis_gap(item, metric_names))
        )
    )
    limitations = list(
        dict.fromkeys(item for source in coverage_sources for item in source["limitations"])
    )
    defaults = list(
        dict.fromkeys(item for source in sources for item in source["defaults_applied"])
    )
    sections = sections if model_draft else [
        {**section, "text": shared_date_text(section["text"], dates)} for section in sections
    ]
    report_orgs = dict(zip(first["org_codes"], first["org_names"], strict=False))
    if all(source.get("execution_mode") == "inquiry" for source in sources):
        # 保留本轮原始目标；历史宽范围仅并入正文实际使用的机构。
        report_orgs = {
            code: name
            for source in current or sources
            for code, name in zip(source["org_codes"], source["org_names"], strict=False)
        }
        for source in sources:
            if source["run_ref"] not in context_refs:
                continue
            cited_orgs = {
                atom.get("org_code")
                for atom in source["evidence_items"]
                if atom["ref"] in cited_refs
            }
            report_orgs.update(
                (code, name)
                for code, name in zip(source["org_codes"], source["org_names"], strict=False)
                if code in cited_orgs
            )
    if request.summary_only:
        for source in coverage_current:
            report_orgs.update(zip(source["org_codes"], source["org_names"], strict=True))
    scope = (f"{len(report_orgs)}家机构" if request.summary_only or len(report_orgs) > 5
             else "、".join(report_orgs.values()))
    # 只读历史的投影仅代表所选明细，不能以此改变原始范围或声称整组均参与比较。
    if (cohort_results and reuse_view and not request.summary_only
            and len(original_scope) > len(report_orgs)):
        scope = f"引用来源共{len(original_scope)}家 · 明细涉及{len(report_orgs)}家"
    if cohort_results and not implicit_cohorts:
        # 条件和比较范围属于报告元数据，正文引用整组时不用重复列出完整条件。
        shown = {ref for ref, mode in REFERENCE_TOKEN.findall(request.summary) if not mode}
        subset_scope = " · ".join(
            (f"第{i}步 " if len(cohort_results) > 1 else "") +
            (f"分析总体{len(item.population)}家，可比{item.view['comparable_count']}家，"
             f"命中{len(item.matched)}家" if item.plan.set_id in shown else item.view["summary"])
            for i, item in enumerate(cohort_results, 1)
        )
        if (len(cohort_results) > 1 and len({item.day for item in cohort_results}) == 1
                and all(item.plan.set_id in shown and item.population == original_scope
                        and item.view["comparable_count"] == len(original_scope)
                        and not item.plan.parents for item in cohort_results)):
            # 各项命中数和条件已经在正文展开。独立计划不标作递进步骤。
            scope = f"分析总体{len(original_scope)}家，全部同日可比"
        elif any(item.population != original_scope for item in cohort_results):
            scope += f" · 其中集合分析：{subset_scope}"
        else:
            scope = subset_scope
    requested_start, requested_end = first["requested_start"], first["requested_end"]
    separate_snapshots = len(dates) > 1 and all(
        source.get("execution_mode") == "inquiry" and len(source["actual_dates"]) == 1
        for source in sources
    )
    date_text = "、".join(dates) or (
        "尚未核实" if execution_uncertain or has_fact_conflicts else "暂无数据"
    )
    requested_periods = {
        (item["requested_start"], item["requested_end"]) for item in sources if item["actual_dates"]
    }
    if len(requested_periods) > 1 and not separate_snapshots:
        date_label = "实际数据日期：" if len(dates) > 1 else ""
        scope += f" · {date_label}{date_text}"
    elif (
        requested_start
        and not separate_snapshots
        and (dates != [requested_start] or requested_start != requested_end)
    ):
        scope += f" · 查询期间：{requested_start}至{requested_end}"
        scope += f" · 实际数据日期：{date_text}"
    else:
        date_label = "最新可用数据：" if first["date_selection"] == "latest_snapshot" else ""
        scope += f" · {date_label}{date_text}"
    if strict_reference:
        unverified = any(
            source.get("common_date_status") == "unverified" for source in current or sources
        )
        status = "整组共同统计日尚未核实" if unverified else "所查范围内没有整组共同统计日"
        scope = f"{scope} · {status}"
    elif separate_snapshots:
        scope += "（各项数据的统计日不同）"
    if model_draft:
        if has_fact_conflicts:
            scope += " · 存在取值冲突"
        if execution_uncertain or execution["status"] in {"partial", "failed", "not_executed"}:
            scope += " · 查询未全部完成"
        elif request.planning_gaps or cohort_gaps or (
            any(not item["complete"] for item in coverage_sources) and not empty_inquiry
        ):
            scope += " · 部分范围未覆盖"
    # 范围由服务端统一展示；只去除完全相同且不承载事实的重复首段。
    # 不推断自然语言中的机构或日期，更不能删去与实际范围冲突的表述。
    opening, separator, remainder = summary.partition("\n\n")
    first_paragraph = 0
    if (
        separator
        and opening.strip() == scope
        and body_evidence
        and not body_evidence[0]["evidence_refs"]
    ):
        summary = remainder
        first_paragraph = 1
        body_evidence = [{**item, "paragraph": item["paragraph"] - 1} for item in body_evidence[1:]]
    plans = [
        {
            **source["plan"],
            "questions": [
                public_analysis_gap(item["question"], metric_names)
                for item in source["plan"]["requirements"]
            ],
        }
        for source in coverage_sources
    ]
    presentation = _presentation_plan(request, sources, sections, rows)
    if topic_report and not repaired and not omitted_tables:
        heading = REPORT_HEADING.match(summary)
        if heading:
            presentation["document_title"] = heading[1].strip()
    # 缺口只补入正式可见正文一次，复制和历史展示复用同一正文。
    visible_body = "\n".join([summary, *(item["text"] for item in sections)])
    # 正常缺数的逐项记录只进数据范围与说明，未执行、冲突等限制仍需显式披露。
    visible_gaps = gaps
    if model_draft:
        visible_gaps = []
    elif status_only:
        # 指标错配是已核实的中断原因。只披露该限制，不从其他缺口重建正文或展开汇总名单。
        visible_gaps = [] if request.summary_only else [
            public_analysis_gap(gap, metric_names) for gap in alias_gaps
        ]
    if repaired:
        replaced = set(repaired["replaced_gaps"])
        visible_gaps = [gap for gap in gaps if gap not in replaced] + repaired["coverage"]
    if followup_gap:
        # 已有历史事实时，直接披露本轮已复核的查空范围，避免把本轮覆盖计数当成整篇结论。
        replaced = {
            public_analysis_gap(gap, metric_names) for source in current for gap in source["gaps"]
        }.difference(request.planning_gaps)
        visible_gaps = [gap for gap in visible_gaps if gap not in replaced]
        visible_gaps.extend(followup_gap.split("\n\n"))
    if not filter_sources and not execution_uncertain and (
        empty_inquiry or all(
            source.get("execution_mode") == "inquiry"
            and not any(
                atom.get("type") in {"fact", "calculation"} for atom in source["evidence_items"]
            )
            for source in sources
        )
    ):
        # 无数值的问数由已核验正文解释，覆盖计数留在回执中；部分有值的缺口仍照常披露。
        visible_gaps = [gap for gap in visible_gaps if gap in request.planning_gaps]
    quotes = str.maketrans('“”', '""')
    visible_body = visible_body.translate(quotes)
    missing_gaps = [gap for gap in dict.fromkeys(visible_gaps)
                    if gap.translate(quotes) not in visible_body]
    # 无共同日时保留已核验的分日参考值，只从独立字段接收补数建议。
    common_advice = (
        strict_reference and direct_observation and request.missing_inputs
        and not (request.fallback or context_refs or request.planning_gaps)
        and all(source.get("common_date_status") == "missing" for source in current)
    )
    if (not model_draft and validate_draft and completed_query and not filter_sources and not named
            and (common_advice or empty_inquiry and not strict_reference)):
        explanation = request.missing_inputs
        if not explanation and direct_observation and not request.fallback and not context_refs:
            explanation = request.summary
        # 仅查空说明允许指代假设比例，不放宽历史事实和表格数值的核验。
        inputs = (
            requested_quantities(include_ratio=True)
            if explanation and not request.missing_inputs else set()
        )
        amounts = {value for value in inputs if value.unit in MONEY_UNIT_SCALES}

        if empty_followup and not request.missing_inputs:
            check_followup_numbers(explanation, amounts, [])

        parts = []
        for table, block in groupby(explanation.splitlines(), key=lambda line: "|" in line):
            lines = [line.strip() for line in block if "{{" not in line and "}}" not in line]
            if not table:
                for line in lines:
                    text = refer_to_inputs(line, inputs)
                    if text and plain_explanation(text):
                        parts.append(text)
                continue
            if request.missing_inputs:
                continue
            rows = list(report_table_rows("\n".join(lines)))
            if rows and len(lines) == len(rows) + 2:
                header, kept = verified_rows(lines, rows, amounts, unbound=True)
                kept = [row for row in kept if plain_explanation(row)]
                if kept and plain_explanation(header):
                    parts.append("\n".join([header, *kept]))
        public = public_analysis_gap("\n\n".join(parts), metric_names) if parts else ""
        if public and not request.missing_inputs:
            summary = f"{public}\n\n{summary}"
        elif empty_inquiry:
            summary = f"现有数据不足以得出结论。\n\n{summary}"
        if public and request.missing_inputs:
            summary += "\n\n**补数建议**\n\n" + public
    if request.summary_only and missing_gaps:
        # 原始逐项缺口仍在审计回执中。仅汇总的公开说明即使只有一条缺口也不附名单。
        unnamed = [
            gap for gap in missing_gaps
            if gap not in request.planning_gaps and not source_organization_codes(gap, entities)
        ]
        if len(unnamed) != len(missing_gaps):
            note = (counts[0] if counts else "部分查询范围或指标口径尚未核实。"
                    if completed_query else "查询未能全部核实，不能据此判断完整范围。")
            if note not in visible_body:
                unnamed.append(note)
        missing_gaps = unnamed
    elif not request.fallback and completed_query and len(missing_gaps) > 1:
        # 正文合并同轮缺数，逐项记录仍在“数据范围与说明”。任务失败和口径限制单独披露。
        data_gaps = {
            public_analysis_gap(gap, metric_names)
            for source in coverage_sources
            if not source["complete"]
            and source.get("data_availability", {}).get("status") in (
                EMPTY_DATA_STATUSES | {"partial"}
            )
            for gap in source["gaps"]
        }
        omitted = data_gaps.intersection(missing_gaps).difference(request.planning_gaps)
        if len(omitted) > 1:
            missing_gaps = [gap for gap in missing_gaps if gap not in omitted]
            note = "部分指标或期间缺少有效数据，具体范围见“数据范围与说明”。"
            if note.translate(quotes) not in visible_body:
                missing_gaps.append(note)
    if missing_gaps and compact_fallback:
        scope_note = "数据范围与说明：" + "；".join(missing_gaps[:6])
        if len(missing_gaps) > 6:
            scope_note += "；其余范围见数据详情。"
        summary = "\n\n".join(filter(None, [summary, scope_note]))
    elif missing_gaps:
        summary = "\n\n".join(
            filter(
                None,
                [
                    summary,
                    f"**{presentation['labels']['gaps']}**\n\n"
                    + "\n".join(f"- {gap}" for gap in missing_gaps),
                ],
            )
        )
    if change_anchors:
        changes = []

        def utf16_length(text):
            return len(text.encode("utf-16-le", errors="surrogatepass")) // 2

        def place_changes(text, section_index, paragraph, offset):
            for prefix, magnitude, direction in change_anchors.get((section_index, paragraph), []):
                if section_index is None and not model_draft:
                    prefix = shared_date_text(prefix, dates)
                if text.startswith(prefix + magnitude):
                    # 浏览器按 UTF-16 代码单元索引，保留非 BMP 字符后的正确位置。
                    change = {"start": offset + utf16_length(prefix), "text": magnitude,
                              "direction": direction}
                    if section_index is not None:
                        change["section_index"] = section_index
                    changes.append(change)

        offset = 0
        for paragraph, text in enumerate(summary.split("\n\n"), first_paragraph):
            place_changes(text, None, paragraph, offset)
            offset += utf16_length(text) + 2
        for index, delivered_section in enumerate(sections):
            place_changes(delivered_section["text"], index, 0, 0)
        if changes:
            presentation["changes"] = changes
    lineage = attributed_graphs.get(request.lineage_ref) if request.lineage_ref else None
    if (
        not request.attribution_refs
        and diagnostic
        and request.lineage_ref
        and validate_draft
        and not request.sections
        and any(request.lineage_ref in item["evidence_refs"] for item in body_evidence)
    ):
        inquiries = [source for source in sources if source.get("execution_mode") == "inquiry"]
        lineage = build_report_lineage(
            semantics, [source for source in inquiries if reuse_view or
                        source["run_ref"] not in context_refs],
            request.lineage_ref,
            reference_sources=[source for source in inquiries if source["run_ref"] in context_refs
                               and not reuse_view], presentations=presentations,
        )
    answer = "\n\n".join(
        [
            scope,
            # 内部口径与来源保留在回执中，公共正文仅交付业务内容与实际范围。
            summary,
            *[f"**{item['title']}**\n\n{item['text']}" for item in sections],
        ]
    )
    data_statuses = {source.get("data_availability", {}).get("status") for source in coverage_sources}
    result = {
        "kind": "business_report",
        "status": "succeeded",
        "delivery": "business_evidence_v1",
        "answer_policy": "verified_report_v1",
        "analysis_protocol": "general-analysis-v1",
        "query_execution": execution,
        "data_availability": {
            "status": "partial" if rows and (
                empty_followup or data_statuses.intersection(EMPTY_DATA_STATUSES | {"partial"})
            )
            else "available" if rows
            else "null_values" if data_statuses == {"null_values"}
            else "no_records" if empty_inquiry and not execution_uncertain and
            all(has_empty_record_coverage(source) for source in coverage_sources)
            else "no_values" if empty_inquiry and not execution_uncertain else "unknown",
            "sources": [{"run_ref": source["run_ref"],
                         **source.get("data_availability", {"status": "unknown"})}
                        for source in coverage_sources],
        },
        "public_answer": answer,
        **({"answer_origin": "system_status"} if status_only else {}),
        **({"quantity_review": True} if quantity_review else {}),
        "partial_analysis": bool(request.fallback and current and context_refs)
        or bool(cohort_gaps)
        or delivery_recovery_incomplete
        or execution_uncertain
        or bool(companion_gaps)
        or bool(omitted_tables)
        or bool(request.planning_gaps)
        or bool(unconfirmed_codes)
        or bool(repaired and repaired["missing_count"])
        or any(
            not source["complete"]
            and (
                not source.get("requirement_dispositions")
                or any(
                    item["status"] not in {"completed", "pending"}
                    for item in source["requirement_dispositions"]
                )
            )
            for source in coverage_sources
        )
        # 完整取得的事实没有段落锚点时，仍保留 facts_only，不将其当作缺数或已核实正文。
        or any(item["status"] != "covered" and not (free_prose and item["status"] == "facts_only")
               for item in requirement_coverage),
        "narrative_repaired": not status_only and bool(
            repaired or omitted_tables or (strict_reference and not model_draft)
        ),
        "run_refs": [source["run_ref"] for source in coverage_sources],
        "evidence_view": {"kind": "focused_reuse", "focus_refs": request.focus_refs}
        if reuse_view
        else None,
        "org_codes": list(report_orgs),
        **({"cohort_scopes": [
            {k: item.view[k] for k in (
                "set_id", "day", "population_count", "pool_count", "comparable_count",
                "matched_count", "excluded_missing_count",
            )}
            for item in cohort_results
        ]} if cohort_results else {}),
        "tasks": list(
            {
                item["task_id"]: item for source in coverage_sources for item in source["tasks"]
            }.values()
        ),
        "analysis_date": max(dates) if dates else None,
        "rows": rows,
        "row_count": len(rows),
        "columns": list(dict.fromkeys([*first["columns"], "rank"]))
        if any("rank" in row for row in rows) else first["columns"],
        "gaps": gaps,
        "report": {
            "summary": summary,
            "body_evidence": body_evidence,
            **({"lineage": lineage} if lineage else {}),
            "sections": sections,
            # 页面按结构展示，完整 public_answer 继续供旧客户端、复制和导出使用。
            "presentation": {
                "version": 1,
                "scope": scope,
                "source_notices": list(dict.fromkeys([*defaults, first["source_notice"]])),
                "limitations": limitations,
                **({"default_result_view": "table"} if has_compound_filter_table else {}),
                **presentation,
            },
            "plans": plans,
            "evidence_refs": [source["run_ref"] for source in coverage_sources],
            "requirement_coverage": requirement_coverage,
        },
        "requirement_dispositions": [
            item for source in coverage_sources for item in source["requirement_dispositions"]
        ],
        "evidence_items": list(atoms.values()),
        **({"value_presentations": presentations} if presentations else {}),
        "source_notice": first["source_notice"],
    }
    result["result_completeness"] = (
        "partial" if rows and (result["partial_analysis"]
                               or result["query_execution"]["status"] != "completed")
        else "complete" if rows
        else "empty" if result["query_execution"]["status"] == "completed"
        and result["data_availability"]["status"] in EMPTY_DATA_STATUSES else "unknown"
    )
    return result
