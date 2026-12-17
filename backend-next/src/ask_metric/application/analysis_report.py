"""通用报告交付：只读取已授权运行回执，事实数字与观察由服务端插入。"""

import re
from collections import Counter
from datetime import date
from decimal import Decimal, localcontext
from itertools import combinations, groupby
from typing import Literal, NoReturn, NotRequired, TypedDict

from pydantic import BaseModel, ConfigDict, Field

from ask_metric.application.analysis_calculation import (
    CalculationReference,
    attach_calculation_sources,
    verified_query_evidence,
)
from ask_metric.application.analysis_filter_report import (
    companion_refs,
    filter_narrative,
    filter_report_sources,
    ranking_filter_steps,
)
from ask_metric.application.analysis_lineage import (
    build_report_lineage,
    comparison_anchors,
    formal_rate_period,
    period_observations,
    report_lineage_evidence,
    supporting_changes,
)
from ask_metric.application.analysis_report_coverage import (
    RequiredObservation,
    comparison_gaps,
    covers_order,
    empty_inquiry_narrative,
    grouped_report_gaps,
    missing_observations,
    missing_trend_edges,
    order_claim,
    repairable_comparisons,
    requested_change,
    requested_orders,
    shared_trend_window,
    verified_report_coverages,
)
from ask_metric.application.analysis_report_view import (
    NarrativeCoverage,
    NarrativeParagraph,
    calculation_paragraph,
    expanded_report_refs,
    fact_narrative,
    focused_sources,
    report_rows,
    shared_date_text,
    unconfirmed_ratio,
    validated_report_atoms,
)
from ask_metric.application.conversation_answer import select_facts
from ask_metric.application.data_availability import AvailabilityRequest
from ask_metric.application.query_result_status import (
    EMPTY_DATA_STATUSES,
    combined_query_execution,
    has_empty_record_coverage,
)
from ask_metric.application.report_claims import (
    AMOUNT_NOTE,
    CHANGE_WRAPPER,
    LITERAL_FIRST,
    ORDER_LABELS,
    RANK_COUNT_FIELDS,
    RANK_NOTE,
    RATE_WRAPPER,
    REFERENCE_FIRST,
    REFERENCE_MODES,
    REFERENCE_TOKEN,
    ModelInterpretation,
    NumericComparison,
    bind_comparison_values,
    bound_value_pair,
    check_coordinates,
    checked_interpretations,
    comparison_column,
    comparison_origins,
    comparison_parts,
    comparison_sentence,
    displays_support_order,
    numeric_text_supported,
    revision,
    same_direction,
    single_value_label,
    trailing_point,
    unbound_quantity,
    unverified_measurement_period,
    value_layout,
    value_tail,
)
from ask_metric.application.report_quantities import (
    QUANTITY_PATTERN,
    QUANTITY_UNIT_PATTERN,
    RANK_AMOUNT_FIELDS,
    matches_fact_quantity,
    normalize_amount_literals,
    parse_quantity,
)
from ask_metric.application.verified_findings import (
    PERIODS,
    analysis_comparison,
    baseline_refs,
    comparison_direction,
    comparison_groups,
    comparison_label,
    published_base_code,
    sample_scope,
)
from ask_metric.core.errors import ApplicationError
from ask_metric.domain.metric_value_semantics import (
    is_ordinal_metric,
    is_raw_amount_base,
    is_raw_amount_difference,
    ranking_descending,
    raw_amount_difference_base,
)
from ask_metric.domain.query_execution import MAX_ORG_CODES
from ask_metric.domain.value_formatting import ValueFormat, format_value, value_presentations
from ask_metric.domain.value_presentation import MONEY_UNIT_SCALES

# 宿主每轮最多调查16次；每次最多100指标、按32项分批，最多产生4个运行。
# 此处容纳既有调查预算内的完整来源，不增加调查次数。
REPORT_SOURCE_LIMIT = 64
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
    displayed_refs: NotRequired[list[str]]
    attribution_parent_ref: NotRequired[str]
    interpretation_index: NotRequired[int]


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
    filter_output: Literal["count"] | None = None
    document_kind: Literal["report"] | None = None


class AnalysisReportRequest(BaseModel):
    model_config = ConfigDict(extra="forbid")
    run_refs: list[str] = Field(min_length=1, max_length=REPORT_SOURCE_LIMIT)
    context_run_refs: list[str] = Field(default_factory=list, max_length=REPORT_SOURCE_LIMIT)
    requested_org_codes: list[str] = Field(default_factory=list, max_length=MAX_ORG_CODES)
    required_observations: list[RequiredObservation] = Field(default_factory=list, max_length=300)
    focus_refs: list[str] = Field(default_factory=list)
    attribution_refs: list[str] = Field(default_factory=list, max_length=100)
    attribution_goal: Literal["cause", "breakdown", "contribution"] | None = None
    lineage_ref: str | None = Field(default=None, min_length=1, max_length=200)
    calculation_refs: list[CalculationReference] = Field(default_factory=list, max_length=16)
    summary: str = Field(default="", max_length=32000)
    fact_bindings: list[ReportFactBinding] = Field(default_factory=list, max_length=300)
    interpretations: list[ModelInterpretation] | None = Field(default=None, max_length=8)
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


_COLUMN_UNIT = re.compile(r"[（(]\s*(亿元|万元|元|%|％|个?百分点)\s*[）)]$")
_METRIC_COLUMNS = {"指标", "指标名称"}
_VALUE_COLUMNS = {"数值", "指标值", "取值", "值", "本期", "上期"}
_COORDINATE_COLUMNS = _METRIC_COLUMNS | {"机构", "统计日", "日期"}


_RANK_STATISTICS = {
    "mean": "同日均值", "median": "同日中位数",
    "difference_from_mean": "本机构减同日均值",
    "difference_from_median": "本机构减同日中位数",
    "higher_count": "原值较高的机构", "lower_count": "原值较低的机构",
    "equal_count": "原值相等的机构（含本机构）",
}


def _unit_name(unit: str) -> str:
    return "个百分点" if unit == "百分点" else unit.replace("％", "%")


def _column_name(caption: str) -> str:
    # 表头只描述坐标，禁止把值或隐形引用放进标题绕过逐格校验。
    if REFERENCE_TOKEN.search(caption):
        raise ApplicationError(
            "ANALYSIS_REPORT_FORMAT", "请将引用放在数据单元格，表头只填写标签和单位。",
            status_code=422,
        )
    return _COLUMN_UNIT.sub("", caption).strip()


def report_table_rows(text: str, *, boundaries_only=False):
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
            # 溢出列可能被 Markdown 隐藏，也可能随缩进变为原文。两种情况下都不能计为交付。
            if boundaries_only:
                yield header, cells
            elif any(value for value, _, _ in cells[len(header):]):
                raise ApplicationError(
                    "ANALYSIS_REPORT_FORMAT",
                    "数据行超出表头列数，请为每个非空单元格提供对应表头。",
                    status_code=422,
                )
            else:
                empty = ("", offset + len(line), offset + len(line))
                yield header, (cells + [empty] * max(0, len(header) - len(cells)))[:len(header)]
        else:
            header = None
        previous = cells
        offset += len(line)


def report_blocks(text: str):
    """表后说明须独立成段，避免 Markdown 将其排入第一列。反馈沿用草稿的段号。"""
    normalized = "\n".join(text.splitlines())
    for number, paragraph in enumerate(re.split(r"\n\s*\n", normalized), 1):
        start = end = 0
        # 边界识别只负责分段。列数等格式错误在对应表内处理，不能牵连独立正文。
        for header, cells in report_table_rows(paragraph, boundaries_only=True):
            row_start = paragraph.rfind("\n", 0, header[0][1]) + 1
            if row_start >= end:
                if end > start:
                    yield number, paragraph[start:end].rstrip("\r\n")
                if row_start > end:
                    yield number, paragraph[end:row_start].rstrip("\r\n")
                start = row_start
            row_end = paragraph.find("\n", cells[0][1])
            end = row_end + 1 if row_end >= 0 else len(paragraph)
        if end > start:
            yield number, paragraph[start:end].rstrip("\r\n")
        if end < len(paragraph):
            yield number, paragraph[end:]


def _report_sources(
    service, actor, request: AnalysisReportRequest
) -> tuple[list[dict], list[dict], set[str]]:
    """预览、正式回答与恢复共用同一来源边界，先校验引用集合再读取快照。"""
    read_source = getattr(service, "report_evidence", service.authorized_evidence)
    # 跨轮追问只能显式带入已重新鉴权的同会话背景；计算仍受原scope约束。
    context_refs = set(request.context_run_refs)
    has_current = any(ref not in context_refs for ref in request.run_refs)
    reuse_view = bool(request.focus_refs) and not has_current
    if (
        (not has_current and not reuse_view)
        or len(set(request.run_refs)) != len(request.run_refs)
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
    sources = [read_source(actor, reference) for reference in request.run_refs]
    current = [source for source in sources if source["run_ref"] not in context_refs]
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

    if not all(compatible_source(source) for source in sources):
        raise ApplicationError(
            "ANALYSIS_REPORT_SCOPE",
            "报告来源的会话、回合或统计范围不匹配。",
            status_code=422,
        )
    return sources, current, context_refs


def _observation_refs(sources: list[dict], methods: set[str]) -> set[str]:
    """混合调查只保留能追溯到直接取值步骤的事实，不能把排名样本当作独立查询。"""
    refs = set()
    for source in sources:
        steps = source["plan"]["steps"]
        ordinary = all(step["method"] in methods for step in steps)
        bindings = {item["code"]: item["binding_ref"] for item in source["metric_descriptors"]}
        direct = {
            (step["id"], binding) for step in steps
            if step["method"] in methods and not step.get("depends_on")
            for binding in step["metric_refs"]
        }
        for atom in source["evidence_items"]:
            if atom["type"] == "fact" and (ordinary or any(
                (owner, bindings[atom["metric_code"]]) in direct
                for owner in atom.get("step_ids", [])
            )):
                refs.add(atom["ref"])
    return refs


def _latest_observations(
    sources: list[dict],
    metrics: dict,
    unconfirmed_refs: set[str],
    presentations: dict,
    goals: list[RequiredObservation],
    preferred_refs: set[str],
    eligible_refs: set[str] | None,
) -> list[dict]:
    """先保留已受理的取值范围。明确选择的两个日期不能折叠成各自最新。"""
    latest_facts: dict[tuple[str, str, str], dict] = {}
    dated_goals = [goal for goal in goals if goal.dates]
    for source in sources:
        excluded = baseline_refs(source) | set(source.get("withdrawn_refs", []))
        for atom in source["evidence_items"]:
            ref = atom["ref"]
            if (
                atom["type"] != "fact"
                or atom.get("value") is None
                or ref in unconfirmed_refs
                and not presentations.get(ref, {}).get("encoding_unconfirmed")
                or not atom.get("date")
                or not atom.get("org_name")
                or atom.get("metric_code") not in metrics
            ):
                continue
            if ref in excluded or eligible_refs is not None and ref not in eligible_refs:
                continue
            dated = dated_goals and requested_change(dated_goals, atom, metrics)
            if goals and not dated and not requested_change(goals, atom, metrics):
                continue
            day = atom["date"] if dated else ""
            key = (atom["org_code"], atom["metric_code"], day)
            previous = latest_facts.get(key)
            if (not previous or atom["date"] > previous["date"]
                    or atom["date"] == previous["date"] and ref in preferred_refs
                    and previous["ref"] not in preferred_refs):
                latest_facts[key] = atom
    return list(latest_facts.values())


def _organization_labels(names: dict[str, str]) -> dict[str, str]:
    counts = Counter(names.values())
    return {
        code: f"{name}（{code}）" if counts[name] > 1 else name
        for code, name in names.items()
    }


def _single_trend_point(queries: list[dict]) -> bool:
    """按已执行的多期方法判断，不从简短摘要或单次取值推断数据覆盖。"""
    days = {day for source in queries for day in source["actual_dates"]}
    if len(days) != 1:
        # 不同机构或不同指标各有一个有效点，并不构成可比较的时间序列。
        series: dict[tuple[str, str], set[str]] = {}
        for source in queries:
            if not any(step["method"] == "trend" for step in source["plan"]["steps"]):
                return False
            for atom in source["evidence_items"]:
                if atom["type"] == "fact" and atom.get("date") and atom.get("value") is not None:
                    key = (atom["org_code"], atom["metric_code"])
                    series.setdefault(key, set()).add(atom["date"])
        return bool(series) and all(len(points) == 1 for points in series.values())
    for source in queries:
        if not source["actual_dates"]:
            continue
        if any(step["method"] == "trend" for step in source["plan"]["steps"]):
            return True
        start, end = source.get("requested_start"), source.get("requested_end")
        if start and end and start != end:
            selection = source["date_selection"]
            if selection == "all_in_range" or (
                selection == "available_in_range" and start[:7] != end[:7]
            ):
                return True
    return False


def _recover_withdrawal(
    request: AnalysisReportRequest, sources: list[dict],
) -> tuple[AnalysisReportRequest, bool, bool]:
    withdrawn = {ref for source in sources for ref in source.get("withdrawn_refs", [])}
    # 只撤下失效依赖。正文全由仍有效的原值组成时，跨批输入及解读回执继续走完整复核。
    live_refs = {a["ref"] for s in sources for a in s["evidence_items"]} - withdrawn
    tasks = {t["task_id"] for s in sources for t in s["tasks"]}
    body_refs = list(dict.fromkeys(m[1] for m in REFERENCE_TOKEN.finditer(request.summary)))
    selected_refs = set(body_refs + request.focus_refs + request.value_refs)
    selected_refs.update(spec.ref for spec in request.value_formats)
    selected_refs.update(item.ref for item in request.fact_bindings)
    if (body_refs and not request.sections and selected_refs <= live_refs
            and all(c.task_id in tasks for c in request.calculation_refs)):
        return request, False, False
    # 首次请求没有恢复焦点，按正文原有顺序保留仍可核验的输入，不能扩展到其他调查结果。
    original_focus = request.focus_refs or body_refs
    remaining_focus = [ref for ref in original_focus if ref in live_refs]
    focus_changed = len(remaining_focus) != len(original_focus)
    if focus_changed and request.calculation_refs:
        # 已失效的计算可能是唯一恢复焦点。原稿直接展示的原值仍可独立恢复。
        visible = {a["ref"] for s in sources for a in s["evidence_items"] if a["type"] == "fact"}
        visible &= live_refs
        remaining_focus.extend(r for r in body_refs if r in visible and r not in remaining_focus)
    lost_focus = focus_changed and not remaining_focus
    retained = []
    for match in REFERENCE_TOKEN.finditer(request.summary):
        if match[1] in remaining_focus:
            # 保留相邻金额供精度复核。撤回的引用和自由断言不进入恢复正文。
            quantity = (CITED_QUANTITY.search(request.summary, 0, match.start())
                        if match[2] == "cite" else None)
            retained.append((quantity[1] if quantity else "") + match[0])
    request = request.model_copy(update={
        "fallback": True, "summary": "\n".join(retained),
        "sections": [], "fact_bindings": [],
        "calculation_refs": [c for c in request.calculation_refs if c.task_id in tasks],
        "value_formats": [], "value_refs": [],
        "focus_refs": remaining_focus,
        "availability_requests": [],
    })
    return request, focus_changed, lost_focus


def compose_analysis_report(service, actor, request: AnalysisReportRequest):
    orders = [item for item in request.required_observations if item.relation == "order"]
    trends = [item for item in request.required_observations if item.relation == "trend"]
    if any(item.comparisons or item.ranking for item in trends):
        raise ApplicationError(
            "ANALYSIS_REPORT_SCOPE", "趋势需要同一指标多个时点的原值。", status_code=422
        )
    if any(item.comparisons or item.ranking or item.aggregate or
           len(set(item.org_codes)) * (len(set(item.dates)) or 1) != 2 for item in orders):
        raise ApplicationError(
            "ANALYSIS_REPORT_SCOPE", "请明确一对可比的机构或日期。", status_code=422
        )
    selective_recovery = request.fallback and request.preserve_valid_conclusions
    validate_draft = not request.fallback or selective_recovery
    if request.preview and (request.fallback or request.sections):
        raise ApplicationError(
            "ANALYSIS_REPORT_FORMAT",
            "正文预览只接受原始正文，不执行报告恢复或章节交付。",
            status_code=422,
        )
    sources, current, context_refs = _report_sources(service, actor, request)
    # 展示、预览、解读和覆盖从同一集合选值。损坏的计算不能经原始引用重新进入正文。
    embedded: dict[str, dict] = {}
    rejected: set[str] = set()
    verified_sources = []
    for source in sources:
        checked, calculations = verified_query_evidence(source)
        if checked is not source:
            rejected.update({a["ref"] for a in source["evidence_items"]} - {
                a["ref"] for a in checked["evidence_items"]
            })
        verified_sources.append(checked)
        embedded.update(calculations)
    sources = verified_sources
    current = [source for source in sources if source["run_ref"] not in context_refs]
    invalid_blocks: set[int] = set()
    original_numbers: dict[int, int] = {}
    filtered_summary = None
    if rejected:
        blocks = []
        for number, block in report_blocks(request.summary):
            block_tokens = list(REFERENCE_TOKEN.finditer(block))
            if any(token[1] in rejected for token in block_tokens):
                invalid_blocks.add(number)
                block = "、".join(
                    t[0] for t in block_tokens if t[1] not in rejected and t[2] != "cite"
                )
            if block.strip():
                blocks.append(block)
                original_numbers[len(blocks)] = number
        if invalid_blocks and not any(REFERENCE_TOKEN.search(block) for block in blocks):
            raise ApplicationError(
                "ANALYSIS_REPORT_REFERENCE", "所选计算无法按原值复核，请重新取证。", status_code=422
            )
        if invalid_blocks:
            filtered_summary = "\n\n".join(blocks)
        request = request.model_copy(update={
            "summary": filtered_summary or request.summary,
            "value_refs": [ref for ref in request.value_refs if ref not in rejected],
            "fact_bindings": [item for item in request.fact_bindings if item.ref not in rejected],
            "value_formats": [item for item in request.value_formats if item.ref not in rejected],
        })
    comparison_sources = sources
    current_queries = current
    coverage_sources = None
    reuse_view = not current
    first = (current or sources)[0]
    # 预览只复核本轮来源及必要映射依赖；最终交付保留完整目录，供未查询的
    # 规划缺口与正式指标名称转换使用，不把正文匹配规则带进目录取数。
    semantics = (
        service.semantics(actor, metric_codes={
            metric["code"] for source in sources for metric in source["metric_descriptors"]
        })
        if request.preview else service.semantics(actor)
    )
    # 目录限制仅用于口径展示。运行快照中的两份文字来自同一描述，不能独立签发断言。
    catalog_limits: dict[str, list[str]] = {}
    for source in sources:
        for metric in source["metric_descriptors"]:
            binding = metric["binding_ref"]
            descriptor = semantics.resolve(binding)
            if isinstance(descriptor, dict) and descriptor.get("code") == metric["code"]:
                catalog_limits[binding] = descriptor.get("limitations") or []
    original_refs = {atom["ref"] for source in sources for atom in source["evidence_items"]}
    refresh = bool(current) and not request.preview and any("withdrawn_refs" in s for s in sources)
    receipts = request.calculation_refs
    if refresh and receipts:
        # 目录变更可能同时撤下整个任务，禁止用已经撤下的任务重读运算。
        retained_tasks = {t["task_id"] for s in sources for t in s["tasks"]}
        receipts = [c for c in receipts if c.task_id in retained_tasks]
    sources = attach_calculation_sources(service, actor, sources, receipts, semantics=semantics)
    atoms = validated_report_atoms(sources)
    focus_changed = lost_focus = False
    if refresh:
        # 焦点可能直接选择差额。完成任务归属、原值和算式复核后才能判断它是否仍有效。
        request, focus_changed, lost_focus = _recover_withdrawal(request, sources)

    # 已签发但缺数的机构或指标仍能出现在表中，不能仅从有数事实反推标签。
    issued_orgs = {name for source in sources for name in source["org_names"] if name}
    issued_metrics = {
        item["name"] for source in sources for item in source["metric_descriptors"]
        if item.get("name")
    }

    # 先核对全部来源和运算，再投影恢复范围；不能靠裁剪隐藏坏的依据链。
    # 历史追问和多主题仍依其本轮目标交付；单个当前筛选直接使用执行出的完整集合。
    filter_sources = (
        filter_report_sources(current)
        if not lost_focus else []
    )
    note_changes: set[str] = set()
    note_calculations: set[str] = set()
    if request.fallback or reuse_view:
        expanded_report_refs(atoms)
        if (validate_draft and not (request.preview or focus_changed or lost_focus)
                and request.interpretations and request.focus_refs):
            # 聚焦只裁展示范围。解读声明的同批正式变化随正文原值参加核验，
            # 不把解读引用加入正文选值，也不能用它引入另一批、另一日或另一机构。
            # 引用合法与前提已证实是两件事。未证实的文字无需因聚焦而重试。
            cited = {ref for note in request.interpretations for ref in note.evidence_refs}
            focus = set(request.focus_refs)
            body = {t[1] for t in REFERENCE_TOKEN.finditer(request.summary)}
            if cited - focus:
                catalog = {m["code"]: m for s in sources for m in s["metric_descriptors"]}
                point_refs = {
                    a["ref"] for s in sources for a in s["evidence_items"]
                    if a["type"] == "fact" and a.get("value") is not None
                    and a["ref"] not in s.get("withdrawn_refs", [])
                }
                linked = comparison_origins(sources, catalog, point_refs, focus & body)
                note_changes = (cited - focus - body) & linked.keys()
                # 新签发的运算不替代原值焦点，两个输入均入选才跟随投影。
                note_calculations = {
                    ref for ref in (cited & atoms.keys()) - original_refs
                    if atoms[ref].get("name") in {"difference", "change_rate"}
                    and set(atoms[ref]["input_refs"]) <= focus & body & point_refs
                }
    # 在任何展示裁剪之前复算，不接受作者自报的合计或重放中缩减后的样本。
    samples = {}
    for source in sources:
        if not source.get("sample_counts"):
            continue
        issued_samples: dict[str, dict | None] = {}
        for item in source["sample_counts"]:
            if isinstance(item, dict) and isinstance(item.get("ref"), str):
                key = item["ref"]
                issued_samples[key] = None if key in issued_samples else item
        for sample in sample_scope(source):
            issued = issued_samples.get(sample["ref"])
            if issued and type(issued.get("value")) is int and issued == sample:
                samples[sample["ref"]] = sample
    projection_refs = [*request.focus_refs, *sorted(note_changes)]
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
        sources = focused_sources(sources, projection_refs)
        current = [source for source in sources if source["run_ref"] not in context_refs]
        first = (current or sources)[0]
        filter_sources = [source for source in current if any(
            obs["type"] == "filter" and obs["ref"] in request.focus_refs
            for obs in source["observations"]
        )]
    elif request.fallback:
        selected = expanded_report_refs(atoms, request.focus_refs)
        retained_refs = original_refs | selected | note_calculations
        for source in sources:
            source["evidence_items"] = [
                atom for atom in source["evidence_items"] if atom["ref"] in retained_refs
            ]
        if current:
            current = [source for source in sources if source["run_ref"] not in context_refs]
            history_refs = {
                atom["ref"] for source in sources if source["run_ref"] in context_refs
                for atom in source["evidence_items"]
            }
            # 跨运行计算在完整来源中展开父链；本轮目标保持完整，历史只保留所选依据。
            history = []
            if selected & history_refs and any(
                atom["type"] == "fact" and atom.get("value") is not None
                for source in current for atom in source["evidence_items"]
            ):
                history = [
                    source for source in focused_sources(sources, projection_refs)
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
                    *focused_sources(sources, projection_refs),
                ]
                current = [source for source in sources if source["run_ref"] not in context_refs]
                first = (current or sources)[0]
    if reuse_view:
        sources = focused_sources(sources, projection_refs)
        first = sources[0]
    if coverage_sources is None:
        coverage_sources = sources
    strict_reference = any(source.get("common_date_status") for source in current or sources)
    if strict_reference:
        # 严格条件未满足时按实际日期交付参考值。
        request = request.model_copy(update={"summary": "", "sections": [], "value_refs": []})
    if request.fallback or reuse_view:
        atoms = {item["ref"]: item for source in sources for item in source["evidence_items"]}
    metrics = {item["code"]: item for source in sources for item in source["metric_descriptors"]}
    metric_names = {code: item.name for code, item in semantics.items.items()}
    catalog_names = set(metric_names.values())
    prose_labels = issued_metrics | {m["base_name"] for m in metrics.values() if m.get("base_name")}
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

    # 样本输入仅支持这项统计，不能触发按承载事实重写的取值或归因路径。
    has_sample = any(t[2] == "sample_count" for t in REFERENCE_TOKEN.finditer(request.summary))
    value_refs = [] if has_sample else list(dict.fromkeys(request.value_refs))
    diagnostic = bool(
        request.attribution_goal
        or request.presentation and request.presentation.profile == "diagnostic"
    )
    # 已查科目再多也不能改变任务。只有明确的诊断任务使用观察值重建归因边界。
    direct_observation = not (request.sections or request.calculation_refs or filter_sources) and all(
        not source.get("topic_execution") and not source["plan"].get("inquiry")
        and source["plan"]["steps"] and all(step["method"] == "observe" for step in source["plan"]["steps"])
        for source in (coverage_sources or sources)
    )
    # 恢复用已核验的焦点配置取值格式，草稿的坏引用由各段分别处理。
    chosen = list(dict.fromkeys(request.focus_refs if request.fallback else prose_refs(request.summary)))
    if diagnostic and direct_observation and not value_refs and not has_sample:
        if not chosen and not request.fallback:
            raise ApplicationError("ANALYSIS_REPORT_REFERENCE", "请引用本轮已核验的观察值。", status_code=422,
                                   details={"reason": "missing_body_reference"})
        if all(ref in atoms and atoms[ref]["type"] == "fact" and atoms[ref].get("value") is not None for ref in chosen):
            value_refs = chosen
    observation_diagnosis = bool(diagnostic and direct_observation and value_refs)
    default_amount_refs = set(value_refs or chosen) if diagnostic else set()
    if observation_diagnosis and request.attribution_refs:
        # 下钻会补入同轮已核实的直接分项，金额也须从原值换算，不能沿用旧的展示字符串。
        default_amount_refs.update(
            ref for ref, fact in atoms.items() if fact["type"] == "fact"
            and analysis_comparison(fact, metrics[fact["metric_code"]])
        )
    if request.explicit_comparison_values:
        # 差额的正负表达和展示单位分别确定；已核实量纲的幅度沿用金额格式。
        difference_codes = {code for code, metric in metrics.items()
                            if is_raw_amount_difference(metric, metrics.values())}
        for text in [request.summary, *(section.text for section in request.sections),
                     *(section.title for section in request.sections)]:
            default_amount_refs.update(
                match[1] for match in REFERENCE_TOKEN.finditer(text)
                if atoms.get(match[1], {}).get("metric_code") in difference_codes
                and (match[2] in {"signed", "change"}
                     or match[2] == "cite" and CITED_QUANTITY.search(text, 0, match.start()))
            )
    compact_fallback = request.fallback and request.fallback_summary and not selective_recovery
    # 排名和计算沿用已核验的顺序、输入与精度；普通取值可压缩为少量观测值。
    concise_observations = (
        request.fallback
        and request.concise_incomplete
        and not selective_recovery
        and bool(current)
        and all(source.get("execution_mode") == "inquiry" for source in current)
    )
    scoped_interruption = bool(
        concise_observations and first.get("scope_id") and not (context_refs or strict_reference)
        and all(s.get("scope_id") == first["scope_id"]
                and s.get("execution_turn_id") == first.get("execution_turn_id")
                and not s.get("inquiry_scope_role") for s in current)
    )
    observation_methods = {"observe", "trend"} if concise_observations else {"observe"}
    compact_observations = (
        (concise_observations or (compact_fallback and not request.concise_incomplete))
        and all(step["method"] in observation_methods
                for source in sources for step in source["plan"]["steps"])
        and not any(atom["type"] == "calculation" for atom in atoms.values())
    )
    eligible_refs = None
    if (scoped_interruption
            and not (compact_observations or request.calculation_refs or filter_sources)
            and any(not (g.ranking or g.aggregate or g.comparisons)
                    for g in request.required_observations)):
        eligible_refs = _observation_refs(current, observation_methods)
        compact_observations = bool(eligible_refs)
    user_display = (request.explicit_comparison_values or compact_observations or strict_reference) and all(
        source.get("execution_mode") == "inquiry" for source in sources
    )
    presentations = value_presentations(
        sources, request.value_formats, formats_by_ref=formats_by_ref,
        fallback=request.fallback and not selective_recovery,
        default_amount_refs=default_amount_refs, user_display=user_display,
    )
    explicit_amount_refs = {
        ref for ref, spec in formats_by_ref.items() if spec and spec.kind == "money" and spec.unit
    }
    unconfirmed_codes = {code for code, metric in metrics.items() if unconfirmed_ratio(metric)}
    expanded_report_refs(atoms)
    unconfirmed_refs = (
        {
            ref
            for ref in atoms
            if any(
                atoms[parent].get("metric_code") in unconfirmed_codes
                for parent in expanded_report_refs(atoms, [ref])
            )
        }
        if unconfirmed_codes
        else set()
    )
    fact_ids = {atom["fact_id"] for atom in atoms.values() if atom.get("fact_id")}
    if any(
        not isinstance(item, str) or item not in fact_ids
        for atom in atoms.values() for item in atom.get("input_fact_refs", [])
    ):
        raise ApplicationError(
            "ANALYSIS_REPORT_REFERENCE", "计算依据不完整，请重新取数。", status_code=422
        )
    verified_coverages = (
        verified_report_coverages(
            service, actor, semantics, current_queries, request.availability_requests
        )
        if request.availability_requests and not request.preview
        else []
    )

    # 名次沿用执行器的排序结果，不按报告文字重新排序；历史回执缺字段时不猜名次。
    rankings_by_fact: dict[str, list[dict]] = {}
    ranked_facts: dict[str, dict] = {}
    board_positions: set[str] = set()
    for source in sources:
        board_goals = [
            goal for goal in request.required_observations
            if goal.ranking and (
                set(goal.org_codes) == set(source["org_codes"])
                or not goal.aggregate and len(goal.org_codes) == 1
                and goal.org_codes == request.requested_org_codes
            )
        ] if user_display and source["run_ref"] not in context_refs else []
        providers = ranking_filter_steps(source)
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
            ranked_facts[atom["ref"]] = fact
            if (board_goals and observation["step_id"] not in providers
                    and requested_change(board_goals, fact, metrics, ranking=True)):
                board_positions.add(atom["ref"])

    def rank_order(ref: str) -> str:
        metric = metrics[ranked_facts[ref]["metric_code"]]
        order = "从高到低" if ranking_descending(metric, atoms[ref]["position"]) else "从低到高"
        return "本次按原名次数值" + order if is_ordinal_metric(metric) else order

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
        return matches_cited_value(text[:match.start()], match[1])

    def matches_cited_value(prefix, ref):
        atom = atoms[ref]
        if (atom["type"] not in {"fact", "calculation"} or atom.get("value") is None
                or ref in unconfirmed_refs):
            return False
        bound = CITED_QUANTITY.search(prefix)
        if bound:
            quantity = bound[1]
            shown = presentations.get(ref)
            if shown and shown["kind"] == "money":
                # 金额可引用已舍入的展示值，也可按来源单位写出精确原值。
                parsed = parse_quantity(quantity)
                if parsed and parsed.unit in MONEY_UNIT_SCALES and accepts_raw_unit(
                    ref, parsed.unit
                ):
                    source_value = Decimal(str(atom["value"]))
                    if parsed.value == source_value or (
                        comparison_fact(ref) and parsed.value == abs(source_value)
                    ):
                        return True
            if matches_fact_quantity(quantity, atom, shown):
                return True
            # “减少若干元”可写绝对量。展示时方向仍只由带符号的正式比较事实决定。
            if comparison_fact(ref) and Decimal(str(atom["value"])) < 0 and quantity[0].isdigit():
                return matches_fact_quantity("-" + quantity, atom, shown)
        return False

    def comparison_fact(ref):
        atom = atoms[ref]
        if atom["type"] == "fact" and atom.get("value") is not None:
            return analysis_comparison(atom, metrics.get(atom.get("metric_code"), {}))
        return None

    # 独立命名的正式变化列有自己的坐标，不能成为其他通用变动列的基础指标。
    change_names = {
        fact["metric_name"] for ref, fact in atoms.items()
        if fact.get("metric_name") and comparison_fact(ref)
    }

    def visible_facts(text):
        for token in REFERENCE_TOKEN.finditer(text):
            if token[2] == "sample_count" or (
                token[2] == "cite" and not citation_has_value(text, token)
            ):
                continue
            fact = ranked_facts.get(token[1], atoms[token[1]])
            if fact["type"] == "fact":
                yield fact

    def current_codes(values):
        return {fact["metric_code"] for fact in values if not comparison_fact(fact["ref"])}

    def same_measure(fact, codes):
        code = fact["metric_code"]
        if not codes:
            return True
        metric = metrics[code]
        if metric.get("base_metric_code") or metric.get("source_amount_base_code"):
            return codes == {published_base_code(code, metric)}
        # 老目录的来源编码只有确实指向同名、同源的当日数时才可共用行名。
        origin = metric.get("source_metric_code")
        base = metrics.get(origin, {})
        return bool(
            origin and codes == {origin} and base.get("source_metric_code") == origin
            and base.get("value_basis") == "当日数" and base.get("base_name")
            and base["base_name"] == metric.get("base_name")
        )

    def magnitude_encoding_confirmed(ref):
        for parent in expanded_report_refs(atoms, [ref]):
            atom = atoms[parent]
            metric = metrics.get(atom.get("metric_code"), {})
            comparison = comparison_fact(parent)
            if (parent in unconfirmed_refs or presentations.get(parent, {}).get("encoding_unconfirmed")
                    or comparison and atom.get("value_policy", metric.get("value_policy")) == "source_raw_v1"
                    and (metric.get("quantity_kind") == "ratio" or comparison[1] == "rate")
                    and metric.get("source_value_encoding") not in {"ratio", "percent"}):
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

    org_labels = _organization_labels(org_names)
    amount_results = {
        ref: atom for ref, atom in atoms.items()
        if atom["type"] == "calculation"
        and atom.get("name") in {"amount_ratio", "amount_difference", "reconcile"}
    }

    def rank_statistic(ref: str, field: str) -> str:
        shown = "{{" + ref + "|" + field + "}}"
        if field == "difference_from_median":
            # 严格低于或高于本机构的数量至少占一半时，本机构才落在中位数一侧。
            # 家数按同批原值签发，偶数样本和并列均不从已舍入的两个展示值反推。
            item = atoms[ref]
            lower, equal, higher = (
                item.get(key) for key in ("lower_count", "equal_count", "higher_count")
            )
            if all(type(n) is int and n >= 0 for n in (lower, equal, higher)) and equal:
                if lower >= equal + higher:
                    return "该机构高于同日中位数（差值" + shown + "）"
                if higher >= equal + lower:
                    return "该机构低于同日中位数（差值" + shown + "）"
        return _RANK_STATISTICS[field] + "为" + shown

    def fact_projection(
        displays, *, compact=False, omit_scope=False, preceding_day=None, rank_modes=(),
    ):
        """只从被选中的事实与判断生成表述，不从不可见来源引用推导原因。"""
        parts = []
        if (compact and len(org_names) > 1 and set(displays.values()) == {"change"}
                and not selected_positions.keys() & displays.keys()):
            # 只合并同日同指标的多机构正式差额，判断、缺值和重复坐标仍走逐条核验。
            groups: dict[tuple, dict[str, str]] = {}
            for ref in displays:
                atom = atoms[ref]
                period = comparison_fact(ref)
                if not period or not magnitude_encoding_confirmed(ref):
                    break
                key = atom["date"], atom["metric_code"], period[0]
                groups.setdefault(key, {})[atom["org_code"]] = ref
            else:
                if (sum(map(len, groups.values())) == len(displays)
                        and all(len(group) > 1 for group in groups.values())):
                    labels = _organization_labels(org_names)
                    for (day, code, basis), group in groups.items():
                        prefix = (
                            f"截至{day}，" if len(source_dates) > 1 and day != preceding_day else ""
                        )
                        title = comparison_label(metrics[code]) + PERIODS[basis]
                        values = [
                            labels[org] + "{{" + ref + "|change}}" for org, ref in group.items()
                        ]
                        parts.append(prefix + title + "：" + "，".join(values) + "。")
                        preceding_day = day
                    return "".join(parts)
        preceding_base = None
        preceding_org = None
        previous_value = None
        for ref, mode in displays.items():
            adjacent_value, previous_value = previous_value, None
            atom = atoms[ref]
            metric = metrics.get(atom.get("metric_code"), {})
            period = comparison_fact(ref)
            previous_base, preceding_base = preceding_base, None
            day = atom.get("date")
            scope = f"截至{day}，" if day and len(source_dates) > 1 and day != preceding_day else ""
            if mode != "cite":
                preceding_day = day
            scope += org_labels.get(atom.get("org_code") or "") or atom.get("org_name") or ""
            scope += "的" if scope and not scope.endswith("，") else ""
            coordinate = (atom.get("org_code"), day) if compact and atom["type"] == "fact" else None
            if omit_scope or coordinate and coordinate == preceding_org:
                scope = ""
            preceding_org = coordinate
            if mode == "sample_count":
                part = "{{" + ref + "|sample_count}}。"
            elif mode in {"direction", "finding"} and (
                not known_direction(ref) or mode == "direction" and not period
            ):
                if validate_draft:
                    raise ApplicationError("ANALYSIS_REPORT_NUMBER", "该引用缺少可核验方向的正式比较口径。",
                                           status_code=422)
                part = scope + (metric.get("name") or "所选指标") + "缺少可核验方向的正式比较口径。{{" + ref + "|cite}}"
            elif mode == "finding":
                org = org_names.get(atom.get("org_code"), "") if len(org_names) > 1 else ""
                part = (org + "：" if org else "") + "{{" + ref + "}}"
            elif mode == "direction":
                part = scope + comparison_label(metric) + PERIODS[period[0]] + "{{" + ref + "|direction}}。"
            elif ref in ranked_facts and mode != "cite":
                fact = ranked_facts[ref]
                label = metrics[fact["metric_code"]]["name"]
                # 只合并同一句、同一排名判断的不同统计项。每项保留自己的校验引用。
                fields = []
                for field in [mode, *(key for item, key in rank_modes if item == ref)]:
                    if field == "cite":
                        continue
                    if field in _RANK_STATISTICS:
                        fields.append(rank_statistic(ref, field))
                    elif field is None:
                        show_position = presentations.get(ref, {}).get("kind") == "ranking"
                        # 整榜标题按前后序选段，单家位置直接标明同业原值的排序方向。
                        order = "前序" if atom["position"] == "top" else "后序"
                        if request.requested_org_codes == [fact["org_code"]]:
                            order = rank_order(ref)
                        prefix = order if show_position else ""
                        fields.append(prefix + "{{" + ref + "}}")
                    else:
                        raise ApplicationError(
                            "ANALYSIS_REPORT_FORMAT",
                            "排名只支持已核实名次和分布统计。",
                            status_code=422,
                        )
                if adjacent_value == fact["ref"] and parts:
                    parts[-1] = parts[-1].removesuffix("。") + "，" + "，".join(fields) + "。"
                    continue
                part = scope + label + "，" + "，".join(fields) + "。"
            elif atom["type"] == "calculation" and mode != "cite":
                part = calculation_paragraph(
                    atom, atoms, metric, org_names[atom["org_code"]]
                )["text"]
            elif mode == "cite":
                continue
            elif atom["type"] == "fact" and atom.get("value") is not None:
                base = (atom.get("org_code"), atom.get("date"),
                        metric.get("source_metric_code"), metric.get("base_name"))
                if period and mode == "change":
                    change = PERIODS[period[0]] + "{{" + ref + "|change}}。"
                    if compact and presentations.get(ref, {}).get("encoding_unconfirmed"):
                        change = PERIODS[period[0]] + "变动为{{" + ref + "|signed}}。"
                    if previous_base == base and ref not in selected_positions:
                        parts[-1] = parts[-1].removesuffix("。") + "，" + change
                        continue
                    part = scope + comparison_label(metric) + change
                else:
                    label = metric["name"]
                    # 仅同一机构、日期和来源指标的当期值可承接下一条正式差额。
                    if compact and metric.get("value_basis") == "当日数" and all(base):
                        preceding_base = base
                        label = metric["base_name"]
                    part = scope + label + "为{{" + ref + "|signed}}。"
            else:
                part = "{{" + ref + ("|" + mode if mode else "") + "}}"
            if ref in selected_positions and mode in {None, "signed", "change"}:
                position, order = selected_positions[ref]
                part = part.removesuffix("。") + "（" + order + "{{" + position + "}}）。"
            if part not in parts:
                parts.append(part)
                if atom["type"] == "fact" and mode in {None, "signed"} and not period:
                    previous_value = ref
        return "".join(parts)

    def body_record(index: int, evidence: set[str], shown: dict[str, bool]) -> BodyEvidence:
        # 同一引用可以同时是计算输入、标注和表中的值。按最终渲染记录可见项，
        # 不能用草稿中的取值方式推断。仅有方向时可作调查起点，不能作图。
        record: BodyEvidence = {"paragraph": index, "evidence_refs": sorted(evidence)}
        if shown.keys() != evidence:
            record["displayed_refs"] = sorted(shown.keys() & evidence)
        chartable = {
            ref for ref, numeric in shown.items() if numeric and ref in evidence
            and atoms[ref]["type"] in {"fact", "calculation"}
            and atoms[ref].get("value") is not None
        }
        if chartable != evidence:
            record["chart_refs"] = sorted(chartable)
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
        if validate_draft:
            for ref, mode in REFERENCE_TOKEN.findall(text):
                shown = presentations.get(ref, {})
                if (mode in {"direction", "change"} and comparison_fact(ref) and shown.get("encoding_unconfirmed")
                        and (mode == "change" or not known_direction(ref))):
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

    visible_refs: set[str] = set()
    visible_numbers: set[str] = set()
    repaired_units: set[str] = set()
    comparison_values: set[str] = set()
    comparison_directions: set[str] = set()

    def render(
        text, references=None, location="主要判断", used_refs=None, *,
        change_target=None, layout_only=False, displayed: dict[str, bool] | None = None,
    ):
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
            ) for ref, mode in REFERENCE_TOKEN.findall(text) if mode in {"", "signed", "change"}
        ):
            raise ApplicationError(
                "ANALYSIS_REPORT_NUMBER",
                f"{location}引用了数值口径尚未确认的比率，请说明暂不用于分析，原始记录保留在明细中。",
                status_code=422,
            )
        def rate_period(ref):
            atom = atoms[ref]
            if atom["type"] == "fact" and atom.get("value") is not None:
                return formal_rate_period(
                    atom, metrics[atom["metric_code"]], presentations.get(ref, {})
                )
            return None

        def change_value(ref):
            atom = atoms[ref]
            if (not (is_temporal_comparison(atom) or rate_period(ref)) or atom.get("value") is None
                    or not magnitude_encoding_confirmed(ref)):
                reject_number(f"{ref}（{atom.get('metric_name') or atom.get('metric_code') or '当前数值'}）的方向展示需要正式比较值，请用普通引用说明口径或补查可比证据")
            value = Decimal(str(atom["value"]))
            if ref in presentations:
                unsigned = format_value(
                    {**atom, "value": value.copy_abs()}, metrics.get(atom.get("metric_code"), {}),
                    formats_by_ref.get(ref), user_display=user_display,
                )
                if unsigned is None:
                    reject_number("比较值无法按已确认格式展示")
                return value, unsigned["display"]
            # 历史展示可能已缩放，保留其单位与精度。
            return value, re.sub(r"^([^\d+-]*?)(?:[+-](?=\d)|负值，绝对值(?=小于))",
                                 r"\1", atom["display"], count=1)

        def rank_amount(ref, field):
            display = atoms[ref].get(field)
            if ref not in ranked_facts or not isinstance(display, str) or not display:
                reject_number("该排名缺少可核验的同日比较集合或统计口径，不能计算分布统计量或相应差额")
            return display

        def rank_stat_unit(ref, mode):
            # 金额小于显示精度时仍使用原来的万元提示；比率和比率差不能共用单位。
            display = rank_amount(ref, mode)
            parsed = parse_quantity(display)
            return parsed.unit if parsed else "万元" if display.endswith("万元") else None

        def same_quantity(ref, mode, literal):
            presentation = presentations.get(ref)
            if mode == "change":
                _, magnitude = change_value(ref)
                presentation = {"display": magnitude}
            elif mode in RANK_AMOUNT_FIELDS:
                presentation = {"display": rank_amount(ref, mode)}
            value = parse_quantity(literal)
            if (mode is None and ref in ranked_facts and value
                    and value.unit in {"名", "位"}):
                if value.value != atoms[ref]["rank"]:
                    reject_number(literal)
                return True
            actual = parse_quantity((presentation or atoms[ref])["display"])
            if value and actual and value.unit != actual.unit and not (
                {value.unit, actual.unit} <= {"元", "万元", "亿元"}
            ):
                return False
            if not matches_fact_quantity(literal, atoms[ref], presentation):
                reject_number(literal)
            return True

        def attached_values(match):
            # 不同量纲可独立并列，例如金额后的户数；相同量纲必须与引用一致。
            kept = []
            for note in AMOUNT_NOTE.finditer(match["notes"]):
                literal = note["literal"]
                if other := note["other"]:
                    left, right = parse_quantity(literal), parse_quantity(other)
                    if not (left and right and left.unit in MONEY_UNIT_SCALES
                            and right.unit in MONEY_UNIT_SCALES):
                        kept.append(note[0])
                        continue
                    with localcontext() as context:
                        context.prec = max(len(literal), len(other)) + 10
                        if (left.value * MONEY_UNIT_SCALES[left.unit]
                                != right.value * MONEY_UNIT_SCALES[right.unit]):
                            reject_number(note[0])
                    shown = presentations.get(match["ref"]) or atoms[match["ref"]]
                    shown_value = parse_quantity(str(shown.get("display", "")).removeprefix("约"))
                    if shown_value and shown_value.unit == right.unit:
                        literal = other
                if not same_quantity(match["ref"], match["mode"], literal):
                    kept.append(note[0])
            return "".join(kept)

        def attached_reference(match):
            ref, mode = match["ref"], match["mode"]
            if not same_quantity(ref, mode, match["literal"]):
                return match[0]
            atom = atoms[ref]
            if (mode is None and request.explicit_comparison_values and is_temporal_comparison(atom)
                    and atom.get("value") is not None and Decimal(str(atom["value"])) < 0):
                reject_number("负比较值需要显式方向或有符号引用")
            kept = (match["reference"] if mode == "change" or ref in explicit_amount_refs
                    else match["first"] + "{{" + ref + "|cite}}")
            return kept + attached_values(match)

        value_text = REFERENCE_FIRST.sub(
            lambda match: match["reference"] + attached_values(match), text
        )
        value_text = LITERAL_FIRST.sub(attached_reference, value_text)
        # 正式名次按机构和统计日对齐；榜单名次须匹配该行事实，不能只看全榜比较依据。
        named_ordinals = set()
        for layout in dict.fromkeys((text, value_text)):
            for pair in RANK_NOTE.finditer(layout):
                fact_ref, rank_ref = pair["ref"], pair["rank"]
                fact, rank_atom = atoms[fact_ref], atoms[rank_ref]
                if (
                    fact["type"] != "fact"
                    or presentations.get(rank_ref, {}).get("kind") != "ranking"
                ):
                    continue
                if rank_atom["type"] == "fact":
                    # 正式排名是独立指标。同机构同日不能证明上一项数值就是排名对象。
                    if layout == value_text:
                        named_ordinals.add(pair.start("rank"))
                    if any(rank_atom[key] != fact[key] for key in ("org_code", "date")):
                        reject_number("括号内正式名次与前一项数值的机构或统计日不一致")
                elif not any(r["ref"] == rank_ref for r in rankings_by_fact.get(fact_ref, [])):
                    reject_number("括号内名次与前一项数值不属于同一条排名，请按该行的事实引用选择对应名次")

        literal_refs: set[str] = set()
        signed_table_cells = []
        for header, cells in report_table_rows(value_text):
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
                reject_number("表格日期与对应事实时点不一致", unbound_table=not row_refs)
            # 只使用整行唯一的正式机构名称。双机构对照表不能按第一列强行归属。
            row_orgs = issued_orgs.intersection(cell_texts)
            captions = [plain_cell(column[0]) for column in header]
            headings = [_column_name(caption) for caption in captions]
            row_metrics = {
                value for column, value in zip(headings, cell_texts, strict=True)
                if column in _METRIC_COLUMNS and value in prose_labels
            }
            # 通用变动列没有自己的指标名，须与同一行可见的基础值对应。
            # 上下期以本行实际展示的算式为准。独立的两次查询都可以签发当期角色。
            row_changes = [
                note_atoms[token[1]]["input_refs"]
                for cell, _, _ in cells for token in REFERENCE_TOKEN.finditer(cell)
                if token[2] != "cite" or citation_has_value(cell, token)
                if note_atoms[token[1]].get("type") == "calculation"
                and note_atoms[token[1]].get("name") in {"difference", "change_rate"}
                and len(note_atoms[token[1]].get("input_refs", [])) == 2
            ]
            base_inputs = {pair[1] for pair in row_changes}
            row_current = [
                fact for cell, _, _ in cells for fact in visible_facts(cell)
                if not comparison_fact(fact["ref"]) and fact["ref"] not in base_inputs
                and (row_changes or fact.get("role") != "base")
            ]
            row_bases = {fact["metric_code"] for fact in row_current}
            row_coordinates = {(fact["org_code"], fact["date"]) for fact in row_current}
            base_labels = prose_labels.intersection(headings) - change_names
            column_orgs = issued_orgs.intersection(headings)
            column_days = [day for label in headings if (day := _table_date(label))]
            for index, column in enumerate(header):
                cell = cells[index][0]
                caption = captions[index]
                if headings[index] in _COORDINATE_COLUMNS and any(
                    token[2] != "cite" or citation_has_value(cell, token)
                    for token in REFERENCE_TOKEN.finditer(cell)
                ):
                    raise ApplicationError(
                        "ANALYSIS_REPORT_REFERENCE",
                        f"{location}请将第{index + 1}列的坐标与取值分列。",
                        status_code=422,
                    )
                # 横排表的列标题与纵排表的行标题都绑定到本格。名次只认获排名的原值，
                # 不能把同一比较集合中的另一家机构当成本行的机构。
                heading = headings[index]
                column_day = _table_date(heading)
                # 表头是列坐标，比较基期和量纲相互独立，均须与本格引用一致。
                column_period, column_role = comparison_column(heading)
                for ref in cell_references[index]:
                    subject = ranked_facts.get(ref, atoms[ref])
                    period = comparison_fact(ref)
                    if rate := rate_period(ref):
                        period = (rate, "rate")
                    if subject.get("type") == "calculation":
                        if column_day and (not subject.get("date") or not _table_dates_match(
                            [column_day], [{subject["date"]}]
                        )):
                            raise ApplicationError(
                                "ANALYSIS_REPORT_REFERENCE",
                                f"{location}第{index + 1}列统计日与计算结果不一致。",
                                status_code=422,
                            )
                        role = (
                            "rate" if subject.get("name") == "change_rate" else subject.get("name")
                        )
                        period = (subject.get("comparison"), role)
                    if ((column_period and (not period or column_period != period[0]))
                            or (column_role and (not period or column_role != period[1]))):
                        raise ApplicationError(
                            "ANALYSIS_REPORT_REFERENCE",
                            f"{location}第{index + 1}列比较基期或量纲与取值不一致。",
                            status_code=422,
                        )
                    if heading in {"本期", "上期"}:
                        if row_changes:
                            slot = 0 if heading == "本期" else 1
                            if len({pair[slot] for pair in row_changes}) != 1 or not any(
                                ref == pair[slot]
                                and atoms[pair[0]]["org_code"] == atoms[pair[1]]["org_code"]
                                and atoms[pair[0]]["date"] > atoms[pair[1]]["date"]
                                for pair in row_changes
                            ):
                                reject_number("本期或上期列与计算所用原值不符")
                        elif subject.get("type") == "fact" and subject.get("role"):
                            if subject["role"] != ("current" if heading == "本期" else "base"):
                                reject_number("本期或上期列与实际取值期间不符")
                    if subject.get("type") == "calculation" and (column_period or column_role):
                        parents = note_atoms[ref].get("input_refs", [])
                        if (len(parents) != 2 or row_current
                                and {parents[0]} != {f["ref"] for f in row_current}):
                            reject_number("变动列与该行计算所用本期取值不符")
                        subject = atoms[parents[0]]
                    if subject.get("type") != "fact":
                        continue
                    metric = metrics[subject["metric_code"]]
                    # 变动列属于基础指标族，普通值列仍须精确匹配正式指标。
                    # 正式基础名也须属于本格，不能借用同一回执中别的指标名称。
                    labels = {subject.get("metric_name"), metric.get("base_name")}
                    row_names = labels.copy()
                    if column_period or column_role:
                        origin = published_base_code(subject["metric_code"], metric)
                        if origin in metrics:
                            row_names.add(metrics[origin]["name"])
                    if (column_period or column_role) and (
                        atoms[ref]["type"] == "fact" and not same_measure(subject, row_bases)
                        or row_current and row_coordinates != {
                            (subject["org_code"], subject["date"])
                        }
                        or not row_current and (
                            not base_labels <= row_names
                            or column_orgs and column_orgs != {subject.get("org_name")}
                            or column_days and not _table_dates_match(
                                column_days, [{subject["date"]}] * len(column_days)
                            )
                        )
                    ):
                        raise ApplicationError(
                            "ANALYSIS_REPORT_REFERENCE",
                            f"{location}第{index + 1}列变动没有对应的唯一本期指标，请分列标明。",
                            status_code=422,
                        )
                    if ((heading in issued_orgs and subject.get("org_name") != heading)
                            or not row_metrics <= row_names
                            or (heading in prose_labels and (
                                heading not in labels
                                or period and heading != subject["metric_name"]
                            ))
                            or (len(row_orgs) == 1 and subject.get("org_name") not in row_orgs)
                            or (column_day and not _table_dates_match(
                                [column_day], [{subject["date"]}]
                            ))):
                        raise ApplicationError(
                            "ANALYSIS_REPORT_REFERENCE",
                            f"{location}第{index + 1}列的机构或统计日与所引事实不一致。",
                            status_code=422,
                        )
                column_unit = _COLUMN_UNIT.search(caption)
                if column_unit:
                    expected_unit = _unit_name(column_unit[1])
                    for ref, mode in REFERENCE_TOKEN.findall(cell):
                        if mode == "cite" or atoms[ref]["type"] == "gap":
                            continue  # 手写数值由下方逐项核对，裸引用和缺数不提供单位。
                        shown = presentations.get(ref, {})
                        if shown.get("kind") == "raw":
                            valid_unit = accepts_raw_unit(ref, expected_unit)
                        elif mode in RANK_AMOUNT_FIELDS:
                            valid_unit = expected_unit == rank_stat_unit(ref, mode)
                        elif mode in RANK_COUNT_FIELDS or mode == "direction":
                            valid_unit = False
                        else:
                            value = parse_quantity(atoms[ref]["display"])
                            scale = shown.get("unit") or (value.unit if value else "")
                            valid_unit = (
                                not shown.get("encoding_unconfirmed")
                                and _unit_name(scale) == expected_unit
                            )
                        if not valid_unit:
                            raise ApplicationError(
                                "ANALYSIS_REPORT_FORMAT",
                                f"{location}第{index + 1}列的表头单位与实际展示不一致。",
                                status_code=422,
                            )
                cell_refs = cell_references[index]
                if re.fullmatch(r"\{\{[^{}|]+\}\}", plain_cell(cell)):
                    signed_table_cells.append(cells[index][1:])
                # 表格的精确展示值有明确单元格边界，只核对本格显式关联的事实。
                literal = re.sub(r"\{\{[^{}]+\}\}", lambda match: " " * len(match[0]), cell)
                for number_match in re.finditer(QUANTITY_PATTERN, literal):
                    citation = re.match(
                        r"(?:\*\*|__|\*|_)?[ \t]*(?:[（(][ \t]*)?\{\{([^{}|]+)\|cite\}\}",
                        cell[number_match.end() :],
                    )
                    # 紧邻引用绑定本个值；无紧邻引用时仅接受本格唯一的明确来源。
                    bound = [citation[1]] if citation else cell_refs if len(cell_refs) == 1 else []
                    matching = [
                        atoms[ref] for ref in bound
                        if ref not in unconfirmed_refs
                        and atoms[ref]["type"] in {"fact", "calculation"}
                        and matches_fact_quantity(
                            number_match[0], atoms[ref], presentations.get(ref)
                        )
                    ]
                    if not matching:
                        reject_number(number_match[0], unbound_table=not refs)
                    elif column_unit and (cell_quantity := parse_quantity(number_match[0])):
                        if _unit_name(cell_quantity.unit) != expected_unit:
                            reject_number("表头单位与单元格量值不一致")
                label = re.fullmatch(
                    r"(?:排名|名次|序号)(?:[（(](前序|后序)[）)])?", plain_cell(column[0])
                )
                position = {"前序": "top", "后序": "bottom"}.get(label[1]) if label else None
                if label and any(
                    ref not in ranked_facts or position and atoms[ref]["position"] != position
                    for ref in cell_refs
                ):
                    reject_number("名次列与签发的排序方向或引用类型不符")
                # cite只关联依据，不为同一单元格中手写的裸数字授信。
                ordinal = cell_texts[index]
                if date_cells[index]:
                    continue
                if not re.fullmatch(r"[+-]?\d[\d.,eE+-]*", ordinal):
                    continue
                if not label or not re.fullmatch(r"[1-9]\d{0,2}", ordinal):
                    # 数据单元格没有单位时无法推断量纲；事实使用引用，排名使用已执行名次。
                    reject_number(ordinal)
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
            if mode == "|cite":
                return ""
            atom = atoms[match[1]]
            field = mode[1:] if mode else None
            if field == "sample_count":
                sample = samples.get(match[1])
                if (not sample or not set(sample["input_refs"]) <= atoms.keys()
                        or any(report_table_rows(value_text))):
                    reject_number("有数机构数须在正文独立引用完整的同日样本")
                name = metrics[sample["metric_code"]]["name"]
                return f"{sample['date']} · {name} · {sample['value']}家机构有数"
            if field in RANK_AMOUNT_FIELDS:
                return rank_amount(match[1], field)
            if field in RANK_COUNT_FIELDS:
                count = atom.get(field)
                if match[1] not in ranked_facts or type(count) is not int or count < 0:
                    reject_number("该排名判断缺少已核验的比较家数")
                return f"{count}家"
            display = presentations.get(match[1], {}).get("display", atom["display"])
            if mode is None and match[1] in ranked_facts:
                ordinal = re.search(r"第[ \t*_]*(\d+)[ \t*_]*[名位][ \t*_]*$", fragments[-1])
                if ordinal:
                    if int(ordinal[1]) != atom["rank"]:
                        reject_number(ordinal[0])
                    fragments[-1] = fragments[-1].rstrip(" \t")
                    return ""
            if mode == "|direction":
                if not comparison_fact(match[1]) or not known_direction(match[1]):
                    reject_number("方向展示需要正式比较事实")
                return comparison_direction(Decimal(str(atom["value"])))
            # 幅度名词自己表达方向；中性的变动率、表格和单独的有符号引用保留原符号。
            rate_label = RATE_WRAPPER.search(fragments[-1])
            if (rate_label and (basis := comparison_fact(match[1])) and basis[1] == "difference"
                    and presentations.get(match[1], {}).get("verified_amount")):
                reject_number("变动额引用不能用于幅度百分比，请核对展示口径")
            elif rate_label and rate_period(match[1]):
                # 完整的正式指标名是取值标签，保留目录中的名称与有符号原值。
                label_text = fragments[-1][:rate_label.end("label")]
                if (mode != "|change" and rate_label["label"] == "增幅"
                        and label_text.endswith(metrics[atom["metric_code"]]["name"])):
                    return display
                value, magnitude = change_value(match[1])
                if not value or (rate_label["label"] == "降幅") != (value < 0):
                    reject_number("幅度标注与正式变动率不一致，请使用有符号的变动率")
                return magnitude
            if mode == "|change":
                value, magnitude = change_value(match[1])
                wrapper = CHANGE_WRAPPER.search(fragments[-1])
                if wrapper and not same_direction(wrapper["verb"], value):
                    reject_number("方向标注与变动额不一致，请核对原句或仅使用变动引用")
                if value.is_zero():
                    return "" if wrapper else "持平"
                verb = "" if wrapper else comparison_direction(value)
                if (
                    change_target is not None
                    and not (request.preview or (request.fallback and not selective_recovery))
                    and confirmed_change_unit(match[1], magnitude)
                ):
                    change_anchors.setdefault(change_target, []).append(
                        ("".join(fragments) + verb, magnitude, "down" if value < 0 else "up")
                    )
                return verb + magnitude
            if mode == "|signed":
                comparison = analysis_comparison(atom, metrics.get(atom.get("metric_code"), {}))
                if (atom["type"] != "fact" or not comparison or comparison[1] != "difference"
                        or atom.get("value") is None or Decimal(str(atom["value"])) >= 0):
                    return display
            elif request.explicit_comparison_values or not is_temporal_comparison(atom):
                return display
            # 只处理紧贴事实引用的幅度包装；独立差额、余额和表格保留自己的符号。
            wrapper = re.search(
                r"(?:(?:减少|下降|降低|回落|降|减)|(?P<increase>增加|上升))"
                r"\s*(?:了|约为|约|为)?\s*(?:\*\*|__)?\s*$", value_text[: match.start()],
            )
            if not wrapper:
                return display
            if wrapper["increase"]:
                if mode == "|signed":
                    reject_number("方向与负差额冲突，请用{{ref|change}}生成方向和幅度")
                return display
            if mode == "|signed":
                return change_value(match[1])[1]
            return re.sub(r"^(约?)-(?=.)", r"\1", display, count=1)

        if request.explicit_comparison_values:
            for match in re.finditer(r"\{\{([^{}|]+)\}\}", value_text):
                atom = atoms[match[1]]
                if (atom.get("value") is not None
                        and is_temporal_comparison(atom)
                        and Decimal(str(atom["value"])) < 0
                        and not (rate_period(match[1])
                                 and RATE_WRAPPER.search(value_text, 0, match.start()))
                        and not any(
                            left <= match.start() < right for left, right in signed_table_cells
                        )):
                    raise ApplicationError(
                        "ANALYSIS_REPORT_NUMBER",
                        "请明确负比较值的展示方式：用{{ref|change}}生成完整方向及幅度，"
                        "或用{{ref|signed}}展示带符号差额。表格中的单独数值可直接引用。",
                        status_code=422,
                    )

        fragments = []
        explicit_amounts: set[int] = set()
        verified_units = []
        cursor = 0
        for match in re.finditer(r"\{\{([^{}|]+)(\|(?:" + REFERENCE_MODES + r"))?\}\}", value_text):
            fragments.append(value_text[cursor:match.start()])
            displayed_value = display_reference(match)
            if not match[2] and match.start(1) in named_ordinals:
                displayed_value = metrics[atoms[match[1]]["metric_code"]]["name"] + displayed_value
            fragments.append(displayed_value)
            cursor = match.end()
            if displayed_value:
                if (
                    atoms[match[1]]["type"] == "gap"
                    and displayed_value.endswith("。")
                    and value_text.startswith("。", cursor)
                ):
                    cursor += 1
                if match[1] in explicit_amount_refs:
                    explicit_amounts.add(len(fragments) - 1)
                shown = presentations.get(match[1], {})
                suffix = re.match(
                    r"(?P<markup>[ \t*_]*)"
                    rf"(?P<unit>[十百千万亿]+元|{QUANTITY_UNIT_PATTERN}|‰|比值)",
                    value_text[cursor:],
                )
                if shown.get("kind") == "ranking" and not match[2]:
                    # 名次的前缀和量词只处理一次，保留正文原有的“名/位”和加粗范围。
                    verified_rank = match[1] in ranked_facts
                    if atoms[match[1]]["type"] == "observation" and not verified_rank:
                        reject_number("该名次缺少已核验的排名依据")
                    before = fragments[-2]
                    if re.search(r"第[ \t*_]*\Z", before):
                        fragments[-1] = displayed_value.removeprefix("第")
                    if suffix and suffix["unit"] in {"名", "位"} and fragments[-1].endswith("名"):
                        fragments[-1] = fragments[-1].removesuffix("名")
                        continue
                if shown.get("kind") == "raw":
                    if suffix and not accepts_raw_unit(match[1], suffix["unit"]):
                        raise ApplicationError(
                            "ANALYSIS_REPORT_FORMAT",
                            "原值未换算，所附单位与已核实的来源口径不一致。",
                            status_code=422,
                        )
                    if not shown.get("unit"):
                        continue
                field = match[2][1:] if match[2] else None
                unit: str | None
                if field in RANK_AMOUNT_FIELDS:
                    unit = rank_stat_unit(match[1], field)
                elif field in RANK_COUNT_FIELDS:
                    unit = "家"
                else:
                    unit = shown.get("unit") or atoms[match[1]].get("unit")
                if not unit and (parsed := parse_quantity(atoms[match[1]]["display"])):
                    unit = parsed.unit
                # 已签发的计算百分比直接沿用回执展示，未必另有展示格式记录。
                atom = atoms[match[1]]
                derived_percent = (
                    atom["type"] == "calculation" and atom.get("value_policy") == "derived_v1"
                    and atom.get("value_encoding") in {"ratio", "percent"}
                    and unit == "%" and displayed_value.endswith("%")
                )
                # 引用已自带的单位只消费紧跟该引用的重复单位，不改动其他文字。
                if unit and displayed_value.endswith(unit):
                    while value_text.startswith(unit, cursor):
                        cursor += len(unit)
                if (suffix and cursor == match.end()
                        and (shown or derived_percent or field in RANK_AMOUNT_FIELDS)
                        and match[2] != "|direction"
                        and (unit in MONEY_UNIT_SCALES and suffix["unit"] in MONEY_UNIT_SCALES
                             or derived_percent and suffix["unit"] == "倍" or re.match(
                            r"(?:[ \t*_]*[，。；、！？,.!?:：;（()）|\n]|[ \t*_]*$)",
                            value_text[cursor + suffix.end():],
                        ))):
                    if suffix["unit"].replace("％", "%") == unit:
                        fragments.append(suffix["markup"])
                        cursor += suffix.end()
                    elif (derived_percent and suffix["unit"] == "倍"
                          and atom.get("name") == "change_rate"):
                        raise ApplicationError(
                            "ANALYSIS_REPORT_FORMAT",
                            "该引用是百分比变化率，不能作为倍数。请保留已核实的差额，"
                            "删去倍数表述。如需说明相对变化，改为“相对变化率为{{ref}}”。",
                            status_code=422,
                        )
                    elif shown.get("kind") != "raw":
                        raise ApplicationError(
                            "ANALYSIS_REPORT_FORMAT", "引用已包含正式单位，请移除与其冲突的量词。",
                            status_code=422, details={"reason": "display_unit"},
                        )
                if layout_only and cursor > match.end() and suffix:
                    verified_units.append((match.end() + len(suffix["markup"]), cursor))
        fragments.append(value_text[cursor:])
        if layout_only:
            # 括注和紧贴取值的重复单位已经核实，仅从待核对布局中折叠，不动实际输出。
            for start, end in reversed(verified_units):
                value_text = value_text[:start] + value_text[end:]
            return value_text
        if used_refs is not None:
            # 在最终展示文本上登记交付身份，展开上游引用仅用于验证依赖。
            direct_values = dict.fromkeys(literal_refs, True)
            for token in REFERENCE_TOKEN.finditer(value_text):
                ref, mode = token[1], token[2]
                if mode == "sample_count":
                    used_refs.update(samples[ref]["input_refs"])
                    continue
                if ref in ranked_facts and mode is not None:
                    continue
                if mode != "cite" or citation_has_value(value_text, token):
                    if atoms[ref].get("judgment_kind") in direction_kinds and known_direction(ref):
                        # 后端签发的升降判断只展示方向，不能据其输入补足数额。
                        direct_values.setdefault(ref, False)
                        visible_refs.update(atoms[ref]["input_refs"])
                    elif mode == "direction":
                        direct_values.setdefault(ref, False)
                    else:
                        direct_values[ref] = True
            visible_refs.update(direct_values)
            visible_numbers.update(ref for ref, numeric in direct_values.items() if numeric)
            if displayed is not None:
                displayed.update(direct_values)
            used_refs.update(
                expanded_report_refs(atoms, [*refs, *literal_refs, *(references or [])])
            )
        explicit_raw = any((spec := formats_by_ref.get(ref)) and spec.kind == "raw" for ref in refs)
        if user_display and not explicit_raw:
            # 已按指定单位从原值换算的引用不再作为正文金额字面量二次换算。
            if explicit_amounts:
                return "".join(
                    part if index in explicit_amounts else normalize_amount_literals(part)
                    for index, part in enumerate(fragments)
                )
            return normalize_amount_literals("".join(fragments))
        return "".join(fragments)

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
    # 仅为模型已选择的榜单数值附上同一回执中的唯一名次，不从正文顺序猜名次，
    # 也不因排名的依赖集合而自行选取另一家机构。已有排名表达仍按原格式核验。
    selected_positions: dict[str, tuple[str, str]] = {}
    draft_set = set(draft_refs)
    authored_positions = {
        m[1] for text in [request.summary, *(section.text for section in request.sections)]
        for m in REFERENCE_TOKEN.finditer(text) if m[2] is None and m[1] in board_positions
    } if board_positions else set()
    # 同一机构、指标和统计日若参加了不同范围的排名，单凭原值不能决定展示哪份名次。
    def rank_coordinate(fact):
        return fact["org_code"], fact["metric_code"], fact["date"]

    coordinate_counts = Counter(rank_coordinate(fact) for fact in ranked_facts.values())
    for ref in board_positions - authored_positions:
        fact_ref = ranked_facts[ref]["ref"]
        if fact_ref not in draft_set or coordinate_counts[rank_coordinate(ranked_facts[ref])] != 1:
            continue
        spec = ValueFormat(ref=ref, kind="ranking")
        shown = format_value(atoms[ref], {}, spec)
        if shown:
            presentations[ref] = shown
            selected_positions[fact_ref] = (ref, rank_order(ref))
    repaired: NarrativeCoverage | None = None
    omitted_tables: list[ApplicationError] = []
    table_notice = "这张表未能核对数据来源，已核验的结果见数据明细。"
    has_fact_conflicts = any(source.get("has_fact_conflicts") for source in sources)
    execution_uncertain = any(source.get("inquiry_issues") for source in sources)
    query_execution = combined_query_execution(coverage_sources)
    verified_empty_scope = bool(verified_coverages) or any(
        source.get("empty_coverages")
        or any(task.get("status") == "succeeded" for task in source.get("tasks", []))
        for source in sources
    )
    empty_inquiry = (
        (execution_uncertain or has_fact_conflicts or strict_reference or verified_empty_scope)
        and any(source.get("execution_mode") == "inquiry" for source in sources)
        and not any(atom.get("type") in {"fact", "calculation"} for atom in atoms.values())
    )
    filter_views = None
    # 只压缩显式请求的简短筛选，保持多主题、先排名再筛选及旧调用的展示不变。
    count_only = bool(
        request.presentation and request.presentation.filter_output == "count"
        and not request.presentation.document_kind
        and not request.sections and not request.calculation_refs and len(sources) == 1
        and len(sources[0]["plan"]["requirements"]) == 1
        and all(step["method"] == "filter" for step in sources[0]["plan"]["steps"])
    )
    companion_gaps: list[str] = []
    delivery_recovery_incomplete = False
    topic_report = (request.presentation is not None
                    and request.presentation.document_kind == "report" and validate_draft
                    and REPORT_HEADING.match(request.summary.lstrip()) is not None)

    def projected_opening(default_topic: str) -> list[str]:
        # 事实重建会去除未经证实的断言，标题同样只使用正式指标名称或中性的主题名。
        if not topic_report or empty_inquiry:
            return []
        # 仅按正文用到的已签发指标命名，旁路调查不应改变报告主题。
        names = {
            metrics[code].get("base_name") or metrics[code]["name"]
            for ref in draft_refs if ref in atoms
            if (code := atoms[ref].get("metric_code")) in metrics
        }
        topic = next(iter(names)) if len(names) == 1 else default_topic
        body_evidence.append({"paragraph": 1, "evidence_refs": []})
        return [f"# {topic}分析报告"]

    def append_factual_paragraphs(body: list[str], items: list[NarrativeParagraph]) -> None:
        for item in items:
            validate_references(item["text"], item["evidence_refs"])
            for paragraph in re.split(r"\n\s*\n", item["text"]):
                if paragraph.strip():
                    used: set[str] = set()
                    shown: dict[str, bool] = {}
                    body.append(render(paragraph, used_refs=used, displayed=shown,
                                       change_target=(None, len(body))))
                    summary_refs.update(used)
                    body_evidence.append(body_record(len(body), used, shown))

    revision_notes: list[dict[str, str]] = []
    omitted_values = False
    unbound_paragraphs = invalid_blocks.copy()
    paragraph_feedback: dict[str, list[dict]] = {
        str(n): [{"reason": "invalid_calculation", "input_refs": []}] for n in invalid_blocks
    }
    paragraph_number = 0
    omitted_coordinates: list[ApplicationError] = []
    uncertain_refs = {
        ref for ref in draft_refs if ref in atoms and user_display and
        unverified_measurement_period(metrics.get(atoms[ref].get("metric_code"), {}))
    }
    unverified_period = bool(uncertain_refs)
    # 只有明确比较要求或声明了比较的解读才进入关系交付。普通并列取值不产生高低义务。
    change_refs_in_body = {
        ref for ref in draft_refs if ref in atoms and (
            comparison_fact(ref) or atoms[ref].get("judgment_kind") in direction_kinds
            or atoms[ref].get("name") in {"difference", "change_rate"}
        )
    }
    distinct_changes = len({
        atoms[r]["metric_code"] for r in change_refs_in_body if comparison_fact(r)
    }) > 1
    requested_relations = any(
        item.comparisons or item.relation for item in request.required_observations
    )
    selected_orgs = {atoms[r]["org_code"] for r in chosen
                     if r in atoms and atoms[r]["type"] == "fact"}
    peer_amounts = bool(
        user_display and not diagnostic and len(selected_orgs) == 2 and not request.calculation_refs
        and all(presentations.get(r, {}).get("verified_amount") for r in chosen)
        and any(comparison_fact(r) for r in chosen)
    )
    bases = {ref for source in comparison_sources for ref in baseline_refs(source)}
    table_values: set[str] = set()
    amount_context: set[str] = set()

    def calculation_evidence(refs):
        results = amount_results.keys() & refs if user_display else set()
        return expanded_report_refs(atoms, results) if results else set()

    delivered_orders: list[list[dict]] = []
    block_orders: set[tuple[str, str]] = set()

    def record_orders(visible):
        # 只有保留了完整布局，且最终正文同时显示双方时，才认领行内高低关系。
        delivered_orders.extend(
            [atoms[left], atoms[right]] for left, right in block_orders
            if {left, right} <= visible & visible_numbers
        )

    # 草稿诊断只用于具体纠错。已声明的问数目标按最终可见的值、关系和解释核对。
    scoped_answer = user_display and bool(request.required_observations) and not topic_report

    def record_issue(
        statement: str, reason: str = "binding", *,
        omitted: bool = False, relation: str | None = None,
    ) -> None:
        nonlocal omitted_values
        omitted_values |= omitted
        unbound_paragraphs.add(paragraph_number)
        # 反馈本句实际引用，不借前段推断所指对象，也不回传原稿中的未核实数字。
        refs = dict.fromkeys(t[1] for t in REFERENCE_TOKEN.finditer(statement) if t[1] in atoms)
        issues = paragraph_feedback.setdefault(str(paragraph_number), [])
        issue = {"reason": reason, "input_refs": list(refs)[:8]}
        if relation and frozenset(refs) in pairs:
            issue["relation"] = relation
        if reason in {"quantity", "sample"} and samples:
            issue["sample_refs"] = [ref for ref in samples if ref in atoms][:4]
        if issue not in issues and len(issues) < 4:
            issues.append(issue)

    def catalog_note(text: str, preceding: set[str]) -> tuple[str, list[str]] | None:
        """仅当前目录说明可依附已展示的原值。显式引用不能指向另一对象。"""
        matches: dict[str, list[str]] = {}
        field = text.strip()
        for ref in sorted(preceding):
            fact = atoms.get(ref)
            if not fact or fact["type"] != "fact":
                continue
            binding = metrics[fact["metric_code"]]["binding_ref"]
            label = field.removesuffix("{{" + ref + "|cite}}").rstrip()
            if (label and label in catalog_limits.get(binding, [])
                    and not REFERENCE_TOKEN.search(label)):
                matches.setdefault(binding, []).append(ref)
        if len(matches) != 1:
            return None
        refs = next(iter(matches.values()))
        return field.removesuffix("{{" + refs[0] + "|cite}}").rstrip(), refs

    def summary_blocks(text: str):
        # 只分离完整的目录说明。前文先正常核验，分段本身不授予说明任何引用。
        notes = {note for values in catalog_limits.values() for note in values if note}
        for number, block in report_blocks(text):
            if not any(note in block for note in notes) or any(report_table_rows(block)):
                yield number, block
                continue
            start = offset = 0
            # 口径后的 cite 随本项保留。普通数值的句子不在此处改写。
            for boundary in re.finditer(r"[。！？；\n](?:[ \t]*\{\{[^{}|]+\|cite\}\})?|$", block):
                end = boundary.end()
                part = block[offset:end].strip()
                if REFERENCE_TOKEN.sub("", part).strip() in notes:
                    before = block[start:offset]
                    if before.strip():
                        yield number, before.rstrip()
                    yield number, part
                    start = end
                offset = end
            if block[start:].strip():
                yield number, block[start:]

    value_selections: list[BodyEvidence] = []

    def selected_paragraph(selection):
        return selection.project(
            atoms, metrics, presentations,
            lambda displays: fact_projection(
                displays, compact=True, omit_scope=len(org_names) == len(source_dates) == 1,
            ),
        )

    def draft_text(text, previous_scope=None, *, checked_refs: set[str] | None = None):
        nonlocal amount_context
        # 混合稿里的纯引用段也走普通问答的同一投影，不从句式推断比较。
        if user_display and (selection := select_facts(text, atoms, metrics)):
            return selected_paragraph(selection), None, True
        if any(report_table_rows(text)):
            table_refs = set(prose_refs(text))
            table_values.update(table_refs)
            amount_context = calculation_evidence(table_refs)
            return text, None, False
        rendered = []
        projected_values = 0
        previous_projection = None
        preceding_day = None
        paragraph_bases = current_codes(visible_facts(text))
        # 先完成逐句坐标核验。首句数字格式出错时，后面的独立选值仍有自己的核验结果。
        checked_statements: list[str | None] = []
        for statement in re.split(r"(?<=[。！？；\n])(?!\s*\{\{[^{}]+\|cite\}\})", text):
            if not statement:
                continue
            try:
                check_coordinates(
                    statement, atoms, metrics, issued_orgs, prose_labels, catalog_names
                )
            except ApplicationError as error:
                if not user_display or not validate_draft:
                    raise
                record_issue(statement, "coordinate", omitted=True)
                omitted_coordinates.append(error)
                revision(revision_notes, statement, "", "本句机构、指标、期间或方向与签发来源不符")
                checked_statements.append(None)
                continue
            checked_statements.append(statement)
            if checked_refs is not None:
                checked_refs.update(m[1] for m in REFERENCE_TOKEN.finditer(statement))
        for checked in checked_statements:
            if checked is None:
                previous_projection = previous_scope = preceding_day = None
                continue
            statement = checked
            displays, project = reference_displays(statement)
            if any(t[2] == "sample_count" for t in REFERENCE_TOKEN.finditer(statement)):
                # 样本量是按组签发的独立字段，不能给其他对象、名次或裸数量背书。
                token = REFERENCE_TOKEN.fullmatch(statement.strip(" 。；\n*_"))
                if (token and token[1] in samples
                        and set(samples[token[1]]["input_refs"]) <= atoms.keys()):
                    rendered.append(statement)
                else:
                    record_issue(statement, "sample", omitted=True)
                    revision(revision_notes, statement, "", "样本量须独立引用本批完整统计")
                    values = {t[1]: t[2] for t in REFERENCE_TOKEN.finditer(statement)
                              if t[2] != "sample_count"}
                    if values:
                        rendered.append(fact_projection(values))
                previous_projection = previous_scope = preceding_day = None
                continue
            if (amount_context and statement.strip() and displays.keys() <= amount_context
                    and all(mode == "cite" for mode in displays.values())):
                revision(revision_notes, statement, "", "计算结果不能支持未另引依据的结论")
                record_issue(statement, "calculation", omitted=True)
                previous_projection = previous_scope = preceding_day = None
                continue
            if displays:
                amount_context = calculation_evidence(displays.keys())
            calculation_label = False
            if amount_context and displays:
                # 单独报出结果可沿用签发量名。带解释的计算展示原公式及未舍入的对账结论。
                field = REFERENCE_TOKEN.sub("", statement).strip(" 。：:*\n").removesuffix("为")
                result_atom = atoms[next(iter(displays))]
                if (request.summary.strip() != statement.strip() or len(displays) > 1
                        or field not in {
                    result_atom["label"],
                    "比值" if result_atom["name"] == "amount_ratio" else "差额",
                }):
                    verified = fact_projection(displays, compact=True)
                    revision(revision_notes, statement, verified, "按签发的计算公式及原值核对结果")
                    rendered.append(verified)
                    previous_projection = previous_scope = preceding_day = None
                    continue
                calculation_label = True
            if peer_amounts and table_values and displays and displays.keys() <= table_values:
                # 只去掉表格已完整呈现的纯报数句，保留任何解释及不同展示方式。
                rest = REFERENCE_TOKEN.sub("", statement)
                for label in sorted(issued_orgs | prose_labels, key=len, reverse=True):
                    rest = rest.replace(label, "")
                if not rest.strip("，。、；, \n"):
                    continue
            unbound = user_display and unbound_quantity(statement, matches_cited_value)
            if unbound and unscaled_draft_refs:
                raise ApplicationError(
                    "ANALYSIS_REPORT_NUMBER", "比例口径尚未核实，请保留已确认的方向。",
                    status_code=422,
                )
            if unbound and not displays:
                record_issue(statement, "quantity", omitted=True)
                revision(revision_notes, statement, "", "数量未关联已签发的取值或计算")
                continue
            if unbound:
                # 只保留本句能按正式来源独立表述的事实。不借用别段的同值、同单位数字。
                record_issue(statement, "quantity", omitted=True)
                project = True
            elif not displays:
                if (user_display or protected_claims) and statement.strip():
                    record_issue(statement)
                    revision(
                        revision_notes,
                        statement,
                        "",
                        "比较正文有未绑定的断言，请单列分析及核查依据",
                    )
                    continue
                rendered.append(statement)
                previous_projection = previous_scope = None
                continue
            elif project and user_display and all(
                mode in {None, "change"} for mode in displays.values()
            ):
                # 方向紧贴引用、或同一正式指标按列举顺序共用方向，逐值绑定。无法确证才改用事实句。
                bound = bind_comparison_values(statement, displays, atoms, metrics)
                if bound is not None:
                    statement, project = bound, False
            if (user_display or protected_claims) and not calculation_label:
                # 先核验原引用和修饰的格式、单位、名次，不能借事后投影绕开这些检查。
                layout_text = statement
                if not unbound and not project:
                    try:
                        layout_text = render(statement, layout_only=True)
                    except ApplicationError as error:
                        # 手写量词不能更改正式口径。只有坐标已核实的直接选值可独立重验，
                        # 不保留冲突句的关系或推论，原值编码、表格及计算仍执行各自的严格校验。
                        if not scoped_answer or error.details != {"reason": "display_unit"}:
                            raise
                        tokens = " ".join(t[0] for t in REFERENCE_TOKEN.finditer(statement))
                        unit = select_facts(tokens, atoms, metrics)
                        if not unit or any(
                            ref in unconfirmed_refs or ref in invalid_binding_refs
                            or presentations.get(ref, {}).get("kind") == "raw"
                            for ref, _ in unit.items
                        ):
                            raise
                        verified = selected_paragraph(unit)
                        repaired_units.update(ref for ref, _ in unit.items)
                        revision(
revision_notes, statement, verified, "所附量词冲突，按签发口径重验所选值"
                        )
                        rendered.append(verified)
                        previous_projection = previous_scope = preceding_day = None
                        continue
                    if single_value_ref and statement.strip() == request.summary.strip():
                        dated = trailing_point(
                            layout_text, single_value_ref, atoms[single_value_ref]["date"]
                        )
                        if dated != layout_text:
                            revision(revision_notes, statement, dated, "按所引原值核对统计日")
                            statement = layout_text = dated
                    # 等值明写和直接引用的坐标要求相同。只折叠已核实的普通数值，不替代方向。
                    for token in reversed(list(REFERENCE_TOKEN.finditer(layout_text))):
                        ref = token[1]
                        if (token[2] == "cite" and not comparison_fact(ref)
                                and citation_has_value(layout_text, token)):
                            quantity = CITED_QUANTITY.search(layout_text, 0, token.start())
                            if quantity:
                                layout_text = (
                                    layout_text[:quantity.start()] + "{{" + ref + "}}"
                                    + layout_text[token.end():]
                                )
                    # 已由 render 复核的括注与原引用是同一展示单元，布局检查不重复认领。
                    layout_text = RANK_NOTE.sub(
                        lambda m: "{{" + m["ref"] + "}}"
                        if presentations.get(m["rank"], {}).get("kind") == "ranking"
                        and atoms[m["ref"]]["type"] == "fact"
                        else m[0],
                        layout_text,
                    )
                matched: set[tuple[str, str]] = set()
                layout = value_layout(
                    layout_text, atoms, metrics, org_labels, inline_orders, matched,
                    presentations=presentations, require_change_name=distinct_changes,
                )
                uncertain_values = uncertain_refs & displays.keys()
                if (not project and not unbound and len(displays) == 2
                        and not change_refs_in_body.intersection(displays)
                        and all(mode in {None, "signed"} for mode in displays.values())):
                    # 已完整核实的同日报表值高低不依赖累计起点。列数兜底不生成比较关系。
                    if layout and uncertain_values and any(
                        atoms[pair[0]]["date"] == atoms[pair[1]]["date"]
                        and covers_order(goal, [atoms[r] for r in pair])
                        for pair in matched for goal in orders
                    ):
                        uncertain_values.clear()
                    if not layout:
                        listed = bound_value_pair(layout_text, atoms, metrics, org_labels)
                        if listed and any(
                            goal.relation in {None, "order"} and not (
                                goal.aggregate or goal.ranking or goal.comparisons
                            ) and covers_order(goal, [atoms[r] for r in listed.refs])
                            for goal in targets
                        ):
                            if listed.corrected_relation:
                                record_issue(statement, "order", relation=listed.corrected_relation)
                            verified = listed.left + "，" + listed.right
                            revision(revision_notes, statement, verified, "保留核实的两个取值")
                            statement, layout = verified, True
                            matched.clear()
                if (single_value_ref and not unbound and not project
                        and (not layout or len(org_names) > 1 or len(source_dates) > 1)
                        and statement.strip() == request.summary.strip()):
                    fact = atoms[single_value_ref]
                    label = single_value_label(
                        layout_text, single_value_ref, fact, metrics[fact["metric_code"]],
                        org_labels, source_dates, bound_layout=layout,
                    )
                    if label and statement.startswith(label[0]):
                        before, verified = label
                        if value_layout(
                            plain_cell(verified) + layout_text[len(before):],
                            atoms, metrics, org_labels, {}, presentations=presentations,
                        ):
                            layout = True
                            display = verified + statement[len(before):]
                            revision(
                                revision_notes, statement, display, "按所引事实核对取值坐标和量名"
                            )
                            statement = display
                # 省略量名的变动不能承接另一项余额。仅展开这个变动所属的正式指标。
                ambiguous_base = any(
                    comparison_fact(ref) and not same_measure(atoms[ref], paragraph_bases)
                    for ref in displays
                )
                project = (
                    project or ambiguous_base or not layout
                    or bool(uncertain_values)
                )
                if not project:
                    block_orders.update(matched)
                if project:
                    last_token = list(REFERENCE_TOKEN.finditer(statement))[-1]
                    tail = AMOUNT_NOTE.sub("", statement[last_token.end() :]).strip(
                        " \t\r\n*_.，,、。；;！？）)"
                    )
                    # 未使用的同批事实不能替单点正文担保，也不能取消本段的修正反馈。
                    if (not layout and (single_value_ref or not protected_claims
                            or bases.intersection(displays)
                            or any(pair <= displays.keys() for pair in value_pairs))
                            or all(mode == "cite" for mode in displays.values())
                            or tail and not re.fullmatch(QUANTITY_UNIT_PATTERN, tail)):
                        if not unbound:
                            record_issue(statement)
            days = {atoms[ref].get("date") for ref in displays}
            last_day = next(iter(days)) if len(days) == 1 else None
            # 连续两句若被核验投影成完全相同的引用与展示方式，只交付一次。
            # 保留自由表述、期间不同、引用不同或切换展示方式的句子。
            modes = dict.fromkeys(
                (m[1], m[2]) for m in REFERENCE_TOKEN.finditer(statement)
                if m[1] in ranked_facts and m[2] != displays[m[1]]
            )
            projection = (displays, modes)
            if project and not unbound and projection == previous_projection:
                continue
            previous_projection = projection if project else None
            if not project:
                if "change" in displays.values():
                    # 只替换紧贴方向词的数值引用，保留独立比率陈述中的业务说明。
                    def bind_direction(match, displays=displays, statement=statement):
                        if (match[2] is None and displays[match[1]] == "change"
                                and CHANGE_WRAPPER.search(statement, 0, match.start())):
                            return "{{" + match[1] + "|change}}"
                        return match[0]

                    statement = REFERENCE_TOKEN.sub(bind_direction, statement)
                rendered.append(statement)
                if last_day != preceding_day:
                    preceding_day = last_day if last_day and last_day in statement else None
                previous_scope = None
                continue
            # 连续的数值陈述可共用已写出的机构和统计日；标题、普通正文或范围切换会中断承接。
            compact = all(atoms[ref]["type"] == "fact" and mode in {None, "signed", "change"}
                          for ref, mode in displays.items())
            scopes = {(atoms[ref].get("org_code"), atoms[ref].get("date")) for ref in displays}
            scope = scopes.pop() if compact and len(scopes) == 1 else None
            projected = fact_projection(
                displays, compact=compact, preceding_day=preceding_day, rank_modes=modes,
                omit_scope=bool(scope and all(scope) and scope == previous_scope),
            )
            preceding_day = last_day
            revision(revision_notes, statement, projected,
                     "手写数值缺少匹配的查询或计算依据"
                     if unbound else "只交付已核实的报表日取值，未确认其他限定"
                     if uncertain_refs & displays.keys() else "按正式比较口径核对方向和幅度")
            rendered.append(projected)
            if compact and not modes and all(
                mode in {None, "signed"} and not comparison_fact(ref)
                for ref, mode in displays.items()
            ):
                projected_values += 1
            previous_scope = scope
        # 仅整段都由已核实的原值产生时，后面的完整高低比较才可以合并这段。
        return "".join(rendered), previous_scope, projected_values == len(rendered)

    reconciliations = {
        ref: atom for ref, atom in atoms.items()
        if ref not in original_refs and atom.get("name") == "reconcile"
    }
    observations_only = bool(
        diagnostic and not (request.sections or filter_sources or value_refs or has_sample)
        and (not request.calculation_refs or set(atoms) - original_refs == reconciliations.keys())
        and any(atoms[ref]["type"] == "fact" or atoms[ref].get("judgment_kind") in direction_kinds
                for ref in chosen)
        and all(ref in reconciliations or atoms[ref]["type"] == "gap"
                or atoms[ref].get("judgment_kind") in direction_kinds
                or atoms[ref]["type"] == "fact" and atoms[ref].get("value") is not None for ref in chosen)
    )
    diagnosis_limit = "仅凭这些指标变化，无法确认具体原因，还需结合同期业务明细核实。"
    diagnosis_refs: set[str] = set()
    def append_diagnosis_note(paragraphs, text, refs):
        paragraphs.append(text)
        body_evidence.append({
            "paragraph": len(paragraphs), "evidence_refs": sorted(refs),
            "chart_refs": [], "displayed_refs": [],
        })

    if value_refs:
        selected = set(value_refs)
        if (request.sections or request.calculation_refs
                or any(source.get("topic_execution") or source["plan"].get("inquiry")
                       or any(step["method"] != "observe" for step in source["plan"]["steps"])
                       for source in (coverage_sources or sources))
                or not (observation_diagnosis or any(spec.kind in {"raw", "ratio"} and spec.ref in selected
                                                     for spec in request.value_formats))
                or any(spec.ref not in selected for spec in request.value_formats)
                or (validate_draft and not selective_recovery
                    and selected != set(prose_refs(request.summary)))
                or (request.fallback and not selected <= set(request.focus_refs))):
            raise ApplicationError(
                "ANALYSIS_REPORT_REFERENCE", "取值清单须对应本次普通查询所选的原值及其他数值。", status_code=422
            )

    # 解读不能签发数字或替代事实覆盖，只核对所引用的原始数据和显式运算。
    comparison_parents: dict[str, str] = {}
    embedded = {ref: calc for ref, calc in embedded.items() if ref in atoms
                and set(calc["input_refs"]) <= atoms.keys()}
    note_atoms = {**atoms, **embedded}
    note_operands: dict[str, list[str]] = {}
    interpretations: dict[int, ModelInterpretation] = {}
    interpretation_issues: dict[int, str] = {}
    comparison_feedback: dict[str, dict[str, list[str]]] = {}
    followup_feedback: dict[str, list[int]] = {}
    calculation_refs: set[str] = set()
    # 只存一次授权可比对。缺项反馈和正文校验沿用同一口径，不按展示单位猜测。
    pair_measures: dict[frozenset[str], Literal["value", "rate"]] = {}
    pairs = pair_measures.keys()
    trend_edges: set[frozenset[str]] = set()
    model_diagnosis = diagnostic and request.interpretations is not None and not request.fallback
    # 纠错中断时没有可采信的原稿。仅用相同作用域内的本轮证据重建明确要求的关系。
    current_observations = compact_observations and scoped_interruption and not empty_inquiry
    # 已定位到其他指标的失败不否决本项，截断与失败范围由 comparison_groups 核实。
    interrupted_order = current_observations and bool(orders)
    # 首段只接收模型已选定的独立对照。跨轮、跨范围、含自由文本或依赖其他计划的
    # 段落留给终稿；对照本身继续走下方同一套原值、关系、单位和归属校验。
    preview_comparisons = bool(
        request.preview and diagnostic and request.attribution_goal == "cause"
        and request.attribution_refs and request.interpretations and not context_refs
        and not (request.calculation_refs or request.lineage_ref or request.planning_gaps)
        and len(source_dates) == len(org_names) == 1
        and set(request.requested_org_codes) == set(org_names)
        and all(source.get("complete") and not source.get("inquiry_scope_role")
                and not source.get("withdrawn_refs") and not source.get("inquiry_issues")
                for source in sources)
        and all(item.comparisons
                and not (item.text or item.investigation or item.review or item.followup_codes)
                and item.purpose == "observation" for item in request.interpretations)
    )
    if ((validate_draft or interrupted_order) and not (
        request.preview and not preview_comparisons or request.sections or has_fact_conflicts
        or empty_inquiry or strict_reference
    )):
        turn_facts = {
            f["ref"] for source in sources
            if source.get("scope_id") == first.get("scope_id")
            and source.get("execution_turn_id") == first.get("execution_turn_id")
            for f in source["evidence_items"]
            if f["type"] == "fact" and f.get("value") is not None
            and f["ref"] not in source.get("withdrawn_refs", [])
        }
        scoped_facts = {ref for ref in turn_facts if magnitude_encoding_confirmed(ref)}
        # 本次签发的比较回执已核对原始输入。正文只选差额时也允许解读直接引用它。
        signed_comparisons = {
            ref for ref in set(atoms) - original_refs
            if atoms[ref]["type"] == "calculation"
            and atoms[ref].get("name") in {"difference", "change_rate"}
            and magnitude_encoding_confirmed(ref)
        }
        # 只在解读校验内展开。保留原始签发回执，避免改变历史复核的证据身份。
        comparisons = signed_comparisons | {
            ref for ref, item in embedded.items() if set(item["input_refs"]) <= scoped_facts
            and magnitude_encoding_confirmed(ref)
        }
        calculation_refs = set(amount_results) | comparisons
        # 恢复焦点还可能含图表或计算依赖。正文交付只认实际出现的引用。
        selected_links = set(draft_refs) if selective_recovery else set(chosen)
        available_links = selected_links & (scoped_facts | calculation_refs)
        # 跨轮输入只供重新核验的本次运算使用，不能授权普通解读直接使用另一轮原值。
        signed_inputs = {
            a["ref"] for s in sources if s.get("inquiry_scope_role") != "reference"
            for a in s["evidence_items"] if a["type"] == "fact" and a["ref"] in selected_links
            and a["ref"] not in s.get("withdrawn_refs", [])
        } if signed_comparisons else set()
        note_operands = {
            ref: note_atoms[ref]["input_refs"] for ref in comparisons - available_links
            if len(note_atoms[ref]["input_refs"]) == 2
            and set(note_atoms[ref]["input_refs"]) <= (
                signed_inputs if ref in signed_comparisons else available_links
            )
        }
        available_links.update(note_operands)
        # 对账项会随正文中的全部输入一并交付。正文定稿后仍须检查结果确实可见。
        available_links.update(
            ref for ref, atom in reconciliations.items()
            if set(atom["input_refs"]) <= available_links
        )
        comparison_parents = comparison_origins(sources, metrics, scoped_facts, available_links)
        attribution_scope = {
            (atoms[r]["org_code"], atoms[r]["date"])
            for r in request.attribution_refs if r in turn_facts
        } if diagnostic else set()
        draft_notes = (request.interpretations or []) if validate_draft else []
        requested_pairs = {
            frozenset(check.input_refs)
            for item in draft_notes for check in item.comparisons
        }
        # 无显式关系的独立说明也可引多项；仅检查它实际引用的坐标能否比较。
        requested_pairs.update(
            frozenset(pair) for note in draft_notes if not note.comparisons
            for pair in combinations(note.evidence_refs, 2)
        )
        for source in comparison_sources:
            # 旧回执未声明目标时才沿用调查计划。辅助趋势不能把两日列数变成逐段比较。
            legacy_trend = {
                code["code"] for step in source["plan"]["steps"]
                if not request.required_observations and step["method"] == "trend"
                for code in source["metric_descriptors"]
                if code.get("binding_ref") in step["metric_refs"]
            }
            points = {
                a["ref"]: a for a in source["evidence_items"]
                if a["type"] == "fact" and a["ref"] not in source.get("withdrawn_refs", [])
            }
            active_series = {
                (a["metric_code"], a["org_code"]) for ref, a in points.items()
                if ref in scoped_facts
            }
            requested_pairs.update(requested_orders(orders, points))
            endpoints = {
                edge
                for edge in requested_pairs
                if len(edge) == 2
                and edge <= scoped_facts
                and any(
                    goal.dates and covers_order(goal, [atoms[r] for r in edge]) for goal in orders
                )
            }
            for pair in comparison_groups(source, requested=requested_pairs, endpoints=endpoints):
                edge = frozenset(pair["input_refs"])
                if edge <= scoped_facts:
                    pair_measures[edge] = "rate" if pair.get("role") == "rate" else "value"
                if pair["kind"] != "adjacent_values" or not edge <= points.keys():
                    continue
                left = points[pair["input_refs"][0]]
                series = left["metric_code"], left["org_code"]
                if series in active_series and series[0] in legacy_trend:
                    trend_edges.add(edge)
        offsets: set[tuple[str, str]] = set()
        if diagnostic and any(check.relation == "offset" for note in draft_notes
                              for check in note.comparisons):
            for ref in set(request.attribution_refs) & available_links:
                proof = report_lineage_evidence(
                    semantics, current, ref, presentations=presentations,
                    reference_sources=[s for s in sources if s["run_ref"] in context_refs],
                    include_same_scope_children=True,
                )
                if proof and set(proof.changes.values()) <= available_links:
                    offsets.update(proof.offsets)
        interpretations, interpretation_issues, comparison_feedback = checked_interpretations(
            draft_notes, note_atoms, metrics, presentations,
            available_links=available_links,
            navigation_refs={r for r in selected_links & (turn_facts - scoped_facts)
                             if known_direction(r)},
            scoped_facts=scoped_facts | {r for inputs in note_operands.values() for r in inputs},
            comparison_parents=comparison_parents, diagnostic=diagnostic,
            calculation_refs=calculation_refs, attribution_scope=attribution_scope,
            pairs=pairs, offsets=offsets, revision_notes=revision_notes,
        )
    # 名次括注由渲染器另行核对，不打断原值相邻性。是否形成关系仍由完整布局判定。
    measures = [
        ref for ref in draft_refs if presentations.get(ref, {}).get("kind") != "ranking"
    ]
    value_pairs = (
        {
            frozenset((left, right))
            for left, right in zip(measures, measures[1:], strict=False)
            if left in atoms
            and right in atoms
            and atoms[left].get("type") == atoms[right].get("type") == "fact"
            and atoms[left]["metric_code"] == atoms[right]["metric_code"]
            and atoms[left].get("org_code") != atoms[right].get("org_code")
        }
        if user_display
        else set()
    )
    # 合并已核验解读中的候选对。表格列顺序与作者在解读中的比较顺序无关。
    # 跨期候选只在有明确关系时用于绑定。列举多个日期不构成一个高低断言。
    layout_pairs = value_pairs | (pairs if user_display else set())
    inline_orders: dict[tuple[str, str], str] = {}
    formal_orders: dict[tuple[str, str], str] = {}
    if layout_pairs:
        for source in comparison_sources:
            for group in comparison_groups(source, requested=layout_pairs):
                left, right = group["input_refs"]
                edge = frozenset((left, right))
                if edge not in layout_pairs or group["relation"] not in ORDER_LABELS:
                    continue
                if left not in atoms or right not in atoms:
                    continue
                # 已核实的正式变动只供带比较声明的解读使用。明确基期仍随完整比较交付。
                if group["kind"] == "organization_changes" and edge in pairs:
                    definition = metrics[group["metric_code"]]
                    if (not definition.get("name")
                            or definition["name"] == definition.get("base_name")
                            or atoms[left].get("base_date") or atoms[right].get("base_date")):
                        continue
                    order_labels = formal_orders
                elif group["kind"] == "organization_values" or (
                    group["kind"] == "adjacent_values" and edge in pairs and not group.get("role")
                ):
                    order_labels = inline_orders
                else:
                    continue
                relation = group["relation"]
                if not displays_support_order(
                    (presentations.get(left) or atoms[left]).get("display", ""),
                    (presentations.get(right) or atoms[right]).get("display", ""),
                    relation,
                ):
                    # 舍入后同值或反向时必须交由带原值的比较短句说明。
                    continue
                order_labels[left, right] = ORDER_LABELS[relation]
                order_labels[right, left] = ORDER_LABELS["gt" if relation == "lt" else "lt"]
    note_orders = inline_orders | formal_orders

    table_focus_refs = {ref for item in interpretations.values() for ref in item.evidence_refs}
    # 仅在已选的同口径取值中保留必答项。不能由调查的深度或解读的有无决定覆盖。
    table_focus_refs.update(
        ref for ref in chosen if ref in atoms and comparison_fact(ref)
        and requested_change(request.required_observations, atoms[ref], metrics)
    )

    drill_facts = None
    comparison_facts: list[dict] = []
    # 模型中断时只对照本轮已核实的分项，不从历史或中断的草稿猜测分析目标。
    partial_drill: list[NarrativeParagraph] = []
    interrupted_drill = (
        current_observations and direct_observation
        and not (request.focus_refs or request.summary or request.planning_gaps)
    )
    if (current and first.get("scope_id") and not (has_fact_conflicts or execution_uncertain)
            and (observations_only and not request.fallback
                 or request.attribution_refs and (
                     observation_diagnosis and not request.fallback or interrupted_drill
                 ))):
        active = {a["ref"] for source in current for a in source["evidence_items"]}
        scoped = {
            a["ref"]: a for source in sources
            if source.get("execution_mode") == "inquiry"
            and source.get("scope_id") == first["scope_id"]
            and source.get("execution_turn_id") == first.get("execution_turn_id")
            for a in source["evidence_items"]
            if a["type"] == "fact" and a.get("value") is not None
        }
        if observations_only:
            comparison_facts = list(scoped.values())
        elif interrupted_drill and set(request.attribution_refs) <= scoped.keys():
            facts = list(scoped.values())
            partial_drill = period_observations(
                facts, metrics, [scoped[ref] for ref in request.attribution_refs], presentations,
                semantics=semantics, drill_facts=facts,
            )
        elif (set(request.attribution_refs) <= active & set(value_refs)
                and set(value_refs) <= scoped.keys()):
            drill_facts = list(scoped.values())

    concise_incomplete = request.concise_incomplete and not empty_inquiry
    # 问答中用同一种事实段承载观察、变化、趋势和调查。模型选取的证据不经报告分节或下钻重排。
    selection_units = []
    if (user_display and validate_draft and not (
            topic_report or request.sections or filter_sources or empty_inquiry
            or strict_reference or ranked_facts or has_fact_conflicts or has_sample
            or bases.intersection(draft_refs) or unconfirmed_refs.intersection(draft_refs)
    )):
        for _, block in report_blocks(request.summary):
            if not block.strip():
                continue
            unit = select_facts(block, atoms, metrics)
            if not unit:
                selection_units.clear()
                break
            selection_units.append(unit)
    # 单独公布的值必须已属于本题范围。其他补查与依赖整批证据的判断等全文核实。
    independent_units = bool(
        selection_units and scoped_answer and not (
            orders or trends or unverified_period or unbound_paragraphs or execution_uncertain
            or request.fallback or request.calculation_refs
        ) and all(requested_change(request.required_observations, atoms[ref], metrics)
                  for unit in selection_units for ref, _ in unit.items)
    )
    model_observations = model_diagnosis and observation_diagnosis
    if not selection_units and (observations_only or drill_facts or model_observations) and not (
        empty_inquiry or selective_recovery or concise_incomplete
    ):
        tokens = request.summary or "".join("{{" + ref + "}}" for ref in chosen)
        displays, _ = reference_displays(tokens)
        for ref in reconciliations:
            displays.pop(ref, None)
        # 正式判断已由相同的可见变动额说明时，不再按判断重复报一遍。
        for ref in list(displays):
            inputs = atoms[ref].get("input_refs")
            if displays[ref] == "finding" and inputs and all(
                parent in displays and displays[parent] == "change" for parent in inputs
            ):
                del displays[ref]
        anchors = [
            atoms[ref] for ref in request.attribution_refs if ref in atoms
        ] or comparison_anchors(current)
        if not anchors and len(reconciliations) == 1:
            anchors = [atoms[next(iter(reconciliations.values()))["input_refs"][0]]]
        items = period_observations(
            [atoms[ref] for ref in displays], metrics, anchors, presentations,
            semantics=semantics, drill_facts=drill_facts,
            comparison_facts=comparison_facts, focus_refs=table_focus_refs,
        ) if not set(displays.values()) & {"direction", "cite", "finding"} else []
        # 即使本次没有可交付的解读，也只交付事实，不切回按措辞生成的归因结论。
        if (
            (observations_only or model_diagnosis)
            and not items
            and displays
            and not request.fallback
            and all(
                atoms[r]["type"] == "gap"
                or (
                    atoms[r]["type"] == "fact"
                    and atoms[r].get("value") is not None
                    and mode not in {"cite", "direction"}
                )
                for r, mode in displays.items()
            )
        ):
            # 跨机构或统计日的补查不影响已可对齐的一组。单独的取值也保留自己的范围。
            batches_by_date: dict[tuple[str, str], list[str]] = {}
            for ref in displays:
                fact = atoms[ref]
                if fact["type"] == "gap":
                    continue
                batches_by_date.setdefault((fact["org_code"], fact["date"]), []).append(ref)
            for refs in batches_by_date.values():
                table = supporting_changes([atoms[r] for r in refs], metrics, presentations)
                if not table:
                    table = fact_projection(
                        {ref: displays[ref] for ref in refs}, compact=True, omit_scope=True
                    )
                items.append({"text": table, "evidence_refs": refs})
            for ref in displays:
                if atoms[ref]["type"] == "gap":
                    items.append({"text": "{{" + ref + "}}", "evidence_refs": [ref]})
        observations_only = observations_only or model_observations or bool(items)

    # 没有可用事实且存在冲突或取数异常时，按原始任务区分已查空和未完成。
    has_compound_filter_table = False
    attributed_graphs = {}
    verified_parents: set[str] = set()

    def append_change_proof(paragraphs, evidence):
        """只有双期原值核对通过才显示占比，图表关闭也可核验分母与符号。"""
        graph = evidence.graph
        refs = list(evidence.changes.values())
        parent = evidence.changes[graph["parent"]["metric_code"]]
        if request.attribution_goal == "breakdown" and evidence.complete_children:
            verified_parents.add(parent)
        if evidence.reconciliation:
            append_diagnosis_note(paragraphs, evidence.reconciliation, refs)
            return
        shares = [node for node in graph["children"] if "contribution_pct" in node]
        if shares and (not selection_units or request.attribution_goal == "contribution"):
            if request.attribution_goal == "contribution":
                verified_parents.add(parent)
            title = graph["parent"]["metric_name"].replace("|", "｜").replace("\n", " ")
            rows = [f'| 分项 | 占{title}{graph["comparison"]}净变动额的比例 |', "|---|---:|"]
            for node in shares:
                name = node["metric_name"].replace("|", "｜").replace("\n", " ")
                rows.append(f'| {name} | {node["contribution_pct"]}% |')
            append_diagnosis_note(paragraphs, "\n".join(rows), refs)
    # 从事实重建的预览每次返回完整正文；只有逐段核验的普通正文允许追加。
    requires_full_summary = True
    # 已绑定的比较可能被另一事实的引用夹带反向陈述。事实通道只负责值，
    # 独立分析另按其依据核实；聚焦和预览不能改变已接受的关系。
    # 被拒绝的解读不能给另一条独立说明追加比较义务。
    bound_claims = requested_relations or bool(trend_edges) or any(
        note.comparisons for note in interpretations.values()
    )
    targets = request.required_observations
    multiple_targets = any(len(goal.org_codes) > 1 or len(goal.dates) > 1 for goal in targets)
    multiple_targets |= (
        len({(goal.metric_code, tuple(goal.org_codes), tuple(goal.dates)) for goal in targets}) > 1
    )
    selected_facts = {
        (atoms[r].get("org_code"), atoms[r].get("date"), atoms[r].get("metric_code"))
        for r in draft_refs if r in atoms and atoms[r]["type"] == "fact"
    }
    participating = set(draft_refs)
    related_pair = user_display and len(selected_facts) == 1 and any(
        participating.intersection(group["input_refs"])
        for source in comparison_sources for group in comparison_groups(source)
    )
    protected_claims = (
        bound_claims
        or unverified_period
        or multiple_targets
        or bool(
            user_display
            and (
                change_refs_in_body
                or ranked_facts.keys() & participating
                or len(selected_facts) > 1
                or related_pair
                or participating.intersection(comparison_parents.values())
            )
        )
    )
    # 当前普通目标和历史追问分别核对。追问只认本轮明确聚焦的原值，不继承上轮目标。
    single_value_ref = None
    # 解读没有选源权。预览、签发、保留有效草稿的恢复按同一正文核对单项取值。
    if (validate_draft and user_display and len(draft_refs) == 1
            and not (requested_relations or trend_edges or multiple_targets or request.sections
                     or strict_reference or change_refs_in_body)):
        ref = draft_refs[0]
        point = atoms.get(ref, {})
        target = targets[0] if len(targets) == 1 else None
        requested = (
            target is not None and not target.ranking and not target.aggregate
            and point.get("metric_code") == target.metric_code
            and target.org_codes == [point.get("org_code")]
            and (not target.dates or str(target.dates[0]) == point.get("date"))
        )
        focused = reuse_view and not targets and request.focus_refs == [ref]
        if ((requested or focused) and point.get("type") == "fact"
                and point.get("value") is not None and point.get("date")
                and point.get("org_code") in org_labels and ref not in ranked_facts
                and ref not in bases and not comparison_fact(ref)):
            single_value_ref = ref
    unsigned_ranking = not (empty_inquiry or verified_empty_scope) and not any(
        atom.get("type") in {"fact", "calculation"} for atom in atoms.values()
    ) and any(step["method"] == "ranking" for source in current for step in source["plan"]["steps"])
    if unsigned_ranking and not (request.preview and request.availability_requests):
        if list(report_table_rows(request.summary)):
            raise ApplicationError(
                "ANALYSIS_REPORT_NUMBER", "没有可核实名次或数值，不可生成结果表。", status_code=422
            )
        summary = "当前没有可用数据支持排名，尚不能确认缺数原因。"
        revision(revision_notes, request.summary, summary, "排名未取得可复核事实")
        body_evidence.append({"paragraph": 1, "evidence_refs": []})
        sections = []
        delivery_recovery_incomplete = True
    elif selective_recovery and strict_reference and not empty_inquiry:
        summary = "当前数据无法满足同日比较条件，暂不形成比较结论；已核实结果保留在下方数据明细中。"
        sections = []
        body_evidence = [{"paragraph": 1, "evidence_refs": []}]
        delivery_recovery_incomplete = True
    elif concise_incomplete and not filter_sources and not compact_observations:
        summary, sections = "", []
    elif partial_drill:
        paragraphs: list[str] = []
        append_factual_paragraphs(paragraphs, partial_drill)
        summary, sections = "\n\n".join(paragraphs), []
    elif selection_units:
        paragraphs = []
        for unit in selection_units:
            append_factual_paragraphs(paragraphs, [{
                "text": selected_paragraph(unit), "evidence_refs": [ref for ref, _ in unit.items],
            }])
            # 比较已完整展示整组取值时才合并。保留独立分段和可单独预览的值，
            # 同段选择多组对比时，是否重复由下方实际交付的操作数决定。
            if (orders and all(mode == "signed" for _, mode in unit.items)
                    or diagnostic and len(unit.items) > 1
                    and not all(requested_change(request.required_observations, atoms[ref], metrics)
                                for ref, _ in unit.items)
                    and all(mode in {"signed", "change"} for _, mode in unit.items)):
                value_selections.append(body_evidence[-1])
        if diagnostic:
            diagnosis_refs.update(summary_refs)
        requires_full_summary = not independent_units
        summary, sections = "\n\n".join(paragraphs), []
    elif filter_sources and not empty_inquiry:
        paragraphs = projected_opening("指标筛选")
        sections = []
        filter_views = []
        included_filter_coordinates: set[tuple[str, str, str]] = set()
        ranking_filter_refs: set[str] = set()
        for source in filter_sources:
            detail, rows = filter_narrative(source, presentations, count_only=count_only)
            filter_views.append({**source, "rows": rows})
            scope_steps = ranking_filter_steps(source)
            ranking_filter_refs.update(a["ref"] for a in source["evidence_items"]
                                       if scope_steps.intersection(a.get("step_ids", [])))
            included_filter_coordinates.update(
                (row["metric_code"], row["org_code"], row["stat_date"]) for row in rows
            )
            for item in detail:
                # 超时摘要保留筛选结论和依据，逐行名单由同一批明细呈现。
                if (compact_fallback or concise_incomplete) and any(report_table_rows(item["text"])):
                    continue
                paragraphs.append(item["text"])
                summary_refs.update(item["evidence_refs"])
                visible_refs.update(item["evidence_refs"])
                paragraph_evidence: BodyEvidence = {
                    "paragraph": len(paragraphs), "evidence_refs": item["evidence_refs"],
                }
                if "chart_refs" in item:
                    paragraph_evidence["chart_refs"] = item["chart_refs"]
                    has_compound_filter_table = True
                body_evidence.append(paragraph_evidence)
        # 子问共享事实时分别交付其计算和判断；名单之外的数值只按独立取数范围展示。
        selected = set(atoms) - original_refs
        draft_refs = set(request.focus_refs) | set(prose_refs(request.summary))
        for section in request.sections:
            draft_refs.update(section.evidence_refs)
            draft_refs.update(prose_refs(section.text))
        # 同一筛选回执也能回答取值子问。只重建草稿显式展示的值，引用佐证不扩展取值范围。
        for text in [] if count_only else [request.summary, *(s.text for s in request.sections)]:
            for ref in re.findall(r"\{\{([^{}|]+)\}\}", text):
                atom = atoms[ref]
                # 比较集合和阈值核验都包含未入选者；另有取值子问时由独立步骤交付。
                if atom["type"] == "fact" and ref not in ranking_filter_refs and (
                    atom["metric_code"], atom["org_code"], atom["date"]
                ) not in included_filter_coordinates:
                    selected.add(ref)
        for source in sources:
            if source["run_ref"] in context_refs:
                selected.update(
                    a["ref"] for a in source["evidence_items"] if a["ref"] in draft_refs
                )
                continue
            step_refs, judgments, gaps_for_steps = companion_refs(source)
            selected.update(step_refs)
            companion_gaps.extend(gaps_for_steps)
            for ref in sorted(judgments):
                if ref in unconfirmed_refs:
                    continue
                used: set[str] = set()
                paragraphs.append(render("{{" + ref + "}}", used_refs=used))
                summary_refs.update(used)
                body_evidence.append({"paragraph": len(paragraphs), "evidence_refs": sorted(used)})
        if selected:
            views = focused_sources(sources, list(selected))
            filter_views.extend(views)
            for view in views:
                # 排名只允许上面已签发的判断。部分取值在这里以事实展示，不能重算排名。
                view["plan"] = {**view["plan"], "steps": [
                    step for step in view["plan"]["steps"] if step["method"] != "ranking"
                ]}
            if not concise_incomplete:
                supplemental = fact_narrative(views)["paragraphs"]
                if supplemental:
                    supplemental[0]["text"] = "补充取值\n" + supplemental[0]["text"]
                append_factual_paragraphs(paragraphs, supplemental)
        summary = "\n\n".join(paragraphs)
    elif observations_only and not (empty_inquiry or selective_recovery or concise_incomplete):
        # 已签发的方向判断只说明相对某一基期的变化。其他类型的归因或计算保留原有交付。
        paragraphs = projected_opening("指标变动")
        diagnosis_refs = expanded_report_refs(atoms, chosen)
        if items:
            displayed_scope = None
            for item in items:
                if (len(org_names) > 1 or len(source_dates) > 1) and item["evidence_refs"]:
                    selected_fact = atoms[item["evidence_refs"][0]]
                    code, day = selected_fact.get("org_code"), selected_fact.get("date")
                    if code and day and displayed_scope != (code, day):
                        org = _organization_labels(org_names)[code]
                        append_diagnosis_note(paragraphs, f"{org}（{day}）", [])
                        displayed_scope = (code, day)
                append_factual_paragraphs(paragraphs, [item])
        else:
            items = [{
                "text": fact_projection(
                    displays, compact=True, omit_scope=len(org_names) == len(source_dates) == 1
                ),
                "evidence_refs": chosen,
            }]
            append_factual_paragraphs(paragraphs, items)
        revision(
            revision_notes, tokens, " ".join(paragraphs),
            "按统计日和比较基期核实变动，未签发经营成因",
        )
        summary, sections = "\n\n".join(paragraphs), []
    elif (
        value_refs
        and not (empty_inquiry or selective_recovery or concise_incomplete)
        and (
            observation_diagnosis
            or any(
                presentations.get(ref, {}).get("kind") == "raw"
                or presentations.get(ref, {}).get("encoding_unconfirmed")
                for ref in value_refs
            )
        )
    ):
        paragraphs = projected_opening("指标变动" if observation_diagnosis else "指标取值")
        # 从本轮签发事实恢复追问选中的总项；每个统计日和基期各自匹配直接分项。
        covered_changes: set[str] = set()
        if observation_diagnosis and request.attribution_refs and not (
            (request.fallback and not selective_recovery) or request.preview
        ):
            inquiries = [s for s in current if s.get("execution_mode") == "inquiry"]
            history = [s for s in sources if s["run_ref"] in context_refs and s.get("execution_mode") == "inquiry"]
            lineages = {
                ref: report_lineage_evidence(semantics, inquiries, ref, reference_sources=history,
                                             presentations=presentations, include_same_scope_children=True)
                for ref in dict.fromkeys(request.attribution_refs)
            }
            for ref, evidence in lineages.items():
                if evidence:
                    attributed_graphs[ref] = evidence.graph
                    covered_changes.update(evidence.changes.values())
                    # 兼容旧版下钻请求，只展示已核实的同级事实和精确对账结果。
                    graph = evidence.graph
                    nodes = [graph["parent"], *graph["children"]]
                    lines = ["| 指标 | " + graph["comparison"] + "变动 |", "|---|---:|"]
                    for node in nodes:
                        name = node["metric_name"].replace("|", "｜").replace("\n", " ")
                        change_ref = evidence.changes[node["metric_code"]]
                        lines.append("| " + name + " | {{" + change_ref + "|change}} |")
                    refs = list(evidence.changes.values())
                    if len(org_names) > 1 or len(source_dates) > 1:
                        scope = f'{graph["org_name"]}（{graph["date"]}）'
                        append_diagnosis_note(paragraphs, scope, [])
                    append_factual_paragraphs(paragraphs, [{
                        "text": "\n".join(lines), "evidence_refs": refs,
                    }])
                    body_evidence[-1]["attribution_parent_ref"] = ref
                    append_change_proof(paragraphs, evidence)
                elif any(a["ref"] == ref and a["type"] == "fact" and a.get("value") is not None
                         for s in inquiries for a in s["evidence_items"]) and comparison_fact(ref):
                    metric = metrics[atoms[ref]["metric_code"]]
                    name = metric.get("base_name") or metric["name"]
                    text = (atoms[ref]["org_name"] + "的" + name + metric["value_basis"] + "{{" + ref
                            + "|change}}。当前可用数据不足以按直接下级拆解这项变化。")
                    append_factual_paragraphs(paragraphs, [{"text": text, "evidence_refs": [ref]}])
                    covered_changes.add(ref)
        remaining_values = [ref for ref in value_refs if ref not in covered_changes]
        displays, _ = reference_displays(request.summary)
        directions = {ref for ref, mode in displays.items() if mode == "direction"}
        described: set[str] = set()
        # 原值与未知比例只作取值展示；同一正式金额的已知比较仍能说明变动方向。
        amount_groups: dict[tuple[str, str, str], list[str]] = {}
        selected_differences: set[str] = set()
        for ref in remaining_values:
            atom = atoms.get(ref, {})
            if atom.get("type") != "fact" or atom.get("value") is None:
                raise ApplicationError(
                    "ANALYSIS_REPORT_REFERENCE", "取值展示须引用已核验的来源事实。", status_code=422
                )
            if ref in directions or presentations.get(ref, {}).get("kind") != "money":
                continue
            metric = metrics[atom["metric_code"]]
            if (observation_diagnosis and (period := comparison_fact(ref))
                    and period[1] == "difference" and metric.get("value_basis") == PERIODS[period[0]]
                    and metric.get("source_metric_code") and metric.get("base_name")):
                selected_differences.add(ref)
            base = metric["code"] if is_raw_amount_base(metric) else (
                raw_amount_difference_base(metric, metrics.values()) if is_temporal_comparison(atom) else None
            )
            if base:
                amount_groups.setdefault((atom["org_code"], atom["date"], base), []).append(ref)

        # 不能拆解的部分也只报一次，不把每项补查单独写成带日期和机构的段落。
        if (
            selected_differences
            and not (has_fact_conflicts or execution_uncertain or request.fallback)
            and len({(s.get("scope_id"), s.get("execution_turn_id")) for s in sources}) == 1
        ):
            change_refs = [ref for ref in remaining_values if ref in selected_differences]
            table = supporting_changes([atoms[ref] for ref in change_refs], metrics, presentations)
            if table:
                if len(org_names) > 1 or len(source_dates) > 1:
                    point = atoms[change_refs[0]]
                    append_diagnosis_note(paragraphs, f'{point["org_name"]}（{point["date"]}）', [])
                append_factual_paragraphs(paragraphs, [{"text": table, "evidence_refs": change_refs}])
                remaining_values = [r for r in remaining_values if r not in selected_differences]

        # 以首先选中的金额为对照，只关联相同机构、日期、基期的差额。
        first_group = next(iter(amount_groups), None)
        primary_changes = {
            (atom["org_code"], atom["date"], metrics[atom["metric_code"]]["value_basis"]):
                (ref, Decimal(str(atom["value"])).compare(0))
            for ref in amount_groups[first_group]
            if (atom := atoms[ref])["metric_code"] != first_group[2]
        } if first_group is not None else {}
        if observation_diagnosis:
            # 流式草稿只能向后追加。按引用顺序写相邻事实，避免后到的科目或比较改写开头。
            keys = {ref: key for key, group in amount_groups.items() for ref in group}
            batches = [(key, list(group)) for key, group in groupby(remaining_values, key=keys.get)]
        else:
            batches = [(key, group) for key, group in amount_groups.items()
                       if any(atoms[ref]["metric_code"] != key[2] for ref in group)]
            grouped = {ref for _, group in batches for ref in group}
            batches.append((None, [ref for ref in value_refs if ref not in grouped]))

        for key, group in batches:
            if key is not None:
                org, day, base = key
                refs = group if observation_diagnosis else sorted(group, key=lambda ref: atoms[ref]["metric_code"] != base)
                atom = atoms[refs[0]]
                name = metrics[atom["metric_code"]].get("base_name") or metrics[atom["metric_code"]]["name"]
                parts: list[str] = []
                for ref in refs:
                    fact = atoms[ref]
                    if fact["metric_code"] == base:
                        parts.append(("当期值为" if parts else "为") + "{{" + ref + "|signed}}")
                        continue
                    basis = metrics[fact["metric_code"]]["value_basis"]
                    coordinate = (org, day, basis)
                    direction = Decimal(str(fact["value"])).compare(0)
                    if (not observation_diagnosis and key != first_group
                            and (primary := primary_changes.get(coordinate))
                            and primary[1] == direction):
                        basis += "也{{" + primary[0] + "|cite}}"
                    parts.append(basis + "{{" + ref + "|change}}")
                separator = "。" if observation_diagnosis else "，"
                text = f"截至{day}，{atom['org_name']}的{name}" + separator.join(parts) + "。"
                append_factual_paragraphs(paragraphs, [{"text": text, "evidence_refs": group}])
                continue
            for ref in group:
                atom = atoms[ref]
                if ref in directions:
                    text = fact_projection({ref: "direction"})
                    append_factual_paragraphs(paragraphs, [{"text": text, "evidence_refs": [ref]}])
                    continue
                metric = metrics[atom["metric_code"]]
                presentation = presentations.get(ref, {})
                raw = presentation.get("kind") == "raw"
                label = "原值为" if raw else "为"
                text = f"{atom['date']}，{atom['org_name']}的{metric['name']}{label}" + "{{" + ref + "|signed}}。"
                if ref in selected_differences:
                    text = f"{atom['date']}，{atom['org_name']}的{metric['name']}" + "{{" + ref + "|change}}。"
                hint = metric.get("analysis_hint") or {}
                if (presentation.get("unit") == "比值" and hint.get("comparison_role") == "difference"
                        and analysis_comparison(atom, metric)):
                    value = Decimal(str(atom["value"]))
                    direction_label = "下降" if value < 0 else "上升" if value > 0 else "持平"
                    text = f"{atom['date']}，{atom['org_name']}的{metric['name']}{direction_label}（" + "{{" + ref + "|signed}}）。"
                append_factual_paragraphs(paragraphs, [{"text": text, "evidence_refs": [ref]}])
                if (raw or presentation.get("encoding_unconfirmed")) and metric["code"] not in described:
                    # 定义与业务说明随签发的目录返回，同一指标跨期、跨机构时只说明一次。
                    notes = dict.fromkeys(" ".join(note.split()).rstrip("。") for note in (
                        metric.get("description"), metric.get("explanation")
                    ) if note and note.strip())
                    if notes:
                        paragraphs[-1] += "指标口径：" + "。".join(notes) + "。"
                    described.add(metric["code"])
        if observation_diagnosis:
            diagnosis_refs = set(covered_changes or value_refs)
        summary, sections = "\n\n".join(paragraphs), []
    elif (
        (compact_observations or strict_reference)
        and not empty_inquiry
        and not selective_recovery
    ):
        # 共同统计日未确认时列出各自最新值，只有简短收尾限制摘要条数。
        groups: dict[tuple[str, str], list[str]] = {}
        preferred_refs = {
            ref for edge in pair_measures
            if any(covers_order(goal, [atoms[r] for r in edge]) for goal in orders)
            for ref in edge
        } if interrupted_order else set()
        observations = _latest_observations(
            current or sources, metrics, unconfirmed_refs, presentations,
            targets if concise_observations and not strict_reference else [],
            preferred_refs, eligible_refs,
        )
        labels = _organization_labels({
            code: name for source in current or sources
            for code, name in zip(source["org_codes"], source["org_names"], strict=True)
        })
        # 明确目标已按必答坐标筛选。只有未指定交付范围的旧摘要才抽取少量示例。
        if not strict_reference and not (concise_observations and targets):
            observations = observations[:3]
        for atom in observations:
            ref = atom["ref"]
            metric = metrics[atom["metric_code"]]
            period = comparison_fact(ref) if magnitude_encoding_confirmed(ref) else None
            label = comparison_label(metric) + PERIODS[period[0]] if period else metric["name"]
            suffix = "|change" if period and period[1] == "difference" else "|signed"
            if suffix == "|signed":
                label += "增幅为" if period else "为"
            groups.setdefault((atom["date"], atom["org_code"]), []).append(
                label + "{{" + ref + suffix + "}}"
            )
        paragraphs = []
        if strict_reference:
            paragraphs.append("以下为各机构和指标的最新可用值，按各自统计日列示，仅供参考。")
            body_evidence.append({"paragraph": 1, "evidence_refs": [], "chart_refs": []})
        if observations:
            text = "。".join(
                f"截至{day}，{labels[code]}的" + "、".join(parts)
                for (day, code), parts in groups.items()
            )
            append_factual_paragraphs(
                paragraphs,
                [{"text": text + "。", "evidence_refs": [a["ref"] for a in observations]}],
            )
        else:
            paragraphs.append("本轮暂无可在正文确认的指标值。")
        # 聚焦后的明细可能只剩一天；按本轮完整取数判断是否足以说明趋势。
        if observations and _single_trend_point(current_queries):
            paragraphs.append(
                "本次仅取得一个有效时点，无法判断变化趋势。"
                if len({atom["date"] for atom in observations}) == 1
                else "各机构的每项指标仅取得一个有效时点，无法判断变化趋势。"
            )
        if sum(len(source["rows"]) for source in sources) > len(observations):
            paragraphs.append("其他已取得的结果可展开数据明细查看。")
        summary, sections = "\n\n".join(paragraphs), []
    elif (request.fallback and not selective_recovery) or empty_inquiry:
        if empty_inquiry:
            summary = empty_inquiry_narrative(service, actor, sources, verified_coverages)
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
        # 口径补述可能复用前段唯一的观测，预览和终稿必须看同一份已展示依据。
        requires_full_summary = (
            bound_claims or unverified_period or bool(amount_results.keys() & set(draft_refs))
        )
        if not request.summary and not (selective_recovery and request.sections):
            raise ApplicationError(
                "ANALYSIS_REPORT_SUMMARY", "请根据目标与事实提交核心判断。", status_code=422
            )
        failures = []
        unscaled_draft_refs = [] if selective_recovery else [
            ref for ref in sorted(expanded_report_refs(atoms, draft_refs))
            if (comparison := comparison_fact(ref)) and comparison[1] == "difference"
            and not magnitude_encoding_confirmed(ref)
        ]
        dropped_claims = 0

        def verified_table(text):
            """仅替换没有已知坐标的表注，保留逐格核验的原表、签发名次和数值列。"""
            labels = issued_orgs | prose_labels | source_dates | _COORDINATE_COLUMNS
            labels |= _VALUE_COLUMNS | {"单位", "排名（后序）", "排名（前序）"}
            replacements = {}
            columns: dict[tuple[int, int], list[dict]] = {}
            statistics: dict[tuple[int, int], set[str | None]] = {}
            unknown_columns = set()
            for header, row in report_table_rows(text):
                headings = [_column_name(plain_cell(column[0])) for column in header]
                facts = [
                    (heading, fact) for heading, (value, _, _) in zip(headings, row, strict=True)
                    for fact in visible_facts(value)
                ]
                for i, (cell, start, end) in enumerate([*header, *row]):
                    label = plain_cell(REFERENCE_TOKEN.sub("", cell))
                    if i < len(header):
                        label = headings[i]
                        value = row[i][0]
                        tokens = [
                            t for t in REFERENCE_TOKEN.finditer(value)
                            if t[2] != "cite" or citation_has_value(value, t)
                        ]
                        for token in tokens:
                            ref, mode = token[1], token[2]
                            statistic = None
                            if ref in ranked_facts:
                                if mode is None:
                                    axis = "前序" if atoms[ref]["position"] == "top" else "后序"
                                    statistic = f"排名（{axis}）"
                                else:
                                    statistic = _RANK_STATISTICS.get(mode)
                            statistics.setdefault((start, end), set()).add(statistic)
                        # 有明确比较角色的列自带含义，不与同日的本期值竞争坐标。
                        if any(comparison_column(label)):
                            continue
                        columns.setdefault((start, end), []).extend(
                            ranked_facts.get(t[1], atoms[t[1]]) for t in tokens
                        )
                        if label in _COORDINATE_COLUMNS and _COLUMN_UNIT.search(plain_cell(cell)):
                            replacements[start, end] = label
                    elif headings[i - len(header)] in _METRIC_COLUMNS:
                        # 基础名与比较期可以分列。未列期间时需恢复正式变动指标自己的名称。
                        codes = set()
                        named = label in prose_labels
                        for column, atom in facts:
                            code = atom["metric_code"]
                            if comparison := comparison_fact(atom["ref"]):
                                if comparison_column(column)[0] == comparison[0]:
                                    code = published_base_code(code, metrics[code]) or code
                                elif label != atom["metric_name"]:
                                    named = False
                            codes.add(code)
                        if named and len(codes) <= 1:
                            continue
                        # 行名未签发时只能从可见值恢复唯一正式指标，同名异码不能合并。
                        if len(codes) != 1:
                            raise ApplicationError(
                                "ANALYSIS_REPORT_REFERENCE", "请为本行标明对应的正式指标。",
                                status_code=422,
                            )
                        identity = codes.pop()
                        if identity not in metrics:
                            raise ApplicationError(
                                "ANALYSIS_REPORT_REFERENCE", "请注明本行已核实的基础指标。",
                                status_code=422,
                            )
                        name = metrics[identity]["name"]
                        if any(c in name for c in "|{}\\\n\r"):
                            raise ApplicationError(
                                "ANALYSIS_REPORT_FORMAT", "指标名称含表格标记，请分段展示。",
                                status_code=422,
                            )
                        replacements[start, end] = name
                        continue
                    if (
                        not label
                        or label in labels
                        or _table_date(label)
                        or any(comparison_column(label))
                        or i >= len(header) and (label.isdecimal() or parse_quantity(label))
                    ):
                        continue
                    # 完整表格校验已排除错误归属和手写数量。未绑定的自由文字不参与交付。
                    if i < len(header):
                        if row[i][0] in issued_orgs:
                            replacements[start, end] = "机构"
                        else:
                            unknown_columns.add((start, end))
                            replacements[start, end] = "数据"
                    else:
                        if label and label not in {"—", "-", "–"}:
                            record_issue(cell)
                        values = []
                        for token in REFERENCE_TOKEN.finditer(cell):
                            if token[2] == "cite" and citation_has_value(cell, token):
                                # 删去未绑定的表注时保留该格的真实数值，变动按原值表达符号。
                                mode = "|signed" if comparison_fact(token[1]) else ""
                                values.append("{{" + token[1] + mode + "}}")
                            else:
                                values.append(token[0])
                        replacements[start, end] = " ".join(values)
            # 名次、均值、家数共用同一签发引用。列头必须与整列实际选择的统计量相符。
            for pos, measures in statistics.items():
                if measures == {None}:
                    continue
                if len(measures) != 1:
                    raise ApplicationError(
                        "ANALYSIS_REPORT_REFERENCE", "请将不同的排名统计量分列。", status_code=422,
                    )
                caption = next(iter(measures))
                original = plain_cell(text[slice(*pos)])
                label = _column_name(original)
                replacements.pop(pos, None)
                if caption and label != caption:
                    # 横表中的正式机构、日期或指标是另一维坐标，原稿须先通过逐格绑定。
                    if label in issued_orgs | prose_labels or _table_date(label):
                        caption = label + " · " + caption
                    unit = _COLUMN_UNIT.search(original)
                    replacements[pos] = caption + (unit[0] if unit else "")
                unknown_columns.discard(pos)
                columns.pop(pos, None)
            # 必须由整列事实唯一确定坐标，不能把计算与其基期归到同一列。
            values_by_column = {pos: items for pos, items in columns.items() if items}
            for position in unknown_columns:
                if len({item["type"] for item in columns[position]}) > 1:
                    raise ApplicationError(
                        "ANALYSIS_REPORT_REFERENCE", "请将计算与取值分列并标明期间。",
                        status_code=422,
                    )
            pending = unknown_columns.intersection(values_by_column)
            if pending and len(values_by_column) > 1:
                for axis in ("date", "org_name", "metric_name"):
                    coordinates = {
                        pos: {a.get(axis) for a in items}
                        for pos, items in values_by_column.items()
                    }
                    names = {
                        pos: str(next(iter(labels))) for pos, labels in coordinates.items()
                        if len(labels) == 1 and all(labels)
                    }
                    if not pending <= names.keys() or len(set(names.values())) < 2:
                        continue
                    if len(set(names.values())) != len(names) or any(
                        any(c in name for c in "|{}\\\n\r") for name in names.values()
                    ):
                        continue
                    replacements.update({pos: names[pos] for pos in pending})
                    break
                else:
                    raise ApplicationError(
                        "ANALYSIS_REPORT_REFERENCE", "请为各列注明可区分的机构、指标或统计日。",
                        status_code=422,
                    )
            if replacements:
                original = text
                for (start, end), value in sorted(replacements.items(), reverse=True):
                    text = text[:start] + value + text[end:]
                revision(revision_notes, original, text, "只保留已核实的表格坐标和数值")
            return text

        def validate_render(
            text, references=None, location="主要判断", used_refs=None, *,
            recover_table=False, change_target=None, displayed=None,
        ):
            try:
                claim_unscaled_refs = unscaled_draft_refs
                if selective_recovery:
                    claim_refs = expanded_report_refs(
                        atoms, [*prose_refs(text), *(references or [])]
                    )
                    claim_unscaled_refs = [
                        ref for ref in sorted(claim_refs)
                        if (comparison := comparison_fact(ref)) and comparison[1] == "difference"
                        and not magnitude_encoding_confirmed(ref)
                    ]
                if claim_unscaled_refs:
                    # 数字须由本段引用的已知展示值支持，不能借用其他段落的方向判断赋予它单位。
                    for match in re.finditer(QUANTITY_PATTERN, text):
                        literal = match[0]
                        quantity = parse_quantity(literal)
                        if not quantity or quantity.unit not in {"%", "个百分点"}:
                            continue
                        if any(
                            atoms[ref]["type"] in {"fact", "calculation"} and magnitude_encoding_confirmed(ref)
                            and matches_fact_quantity(literal, atoms[ref], presentations.get(ref) or atoms[ref])
                            for ref in [*prose_refs(text), *(references or [])]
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
                if (user_display or protected_claims) and list(report_table_rows(text)):
                    final_table = verified_table(text)
                    if final_table != text:
                        # 原单元格仍须过权限、单位和数值校验。只有最终可见的表格登记交付。
                        render(text, references, location)
                        text = final_table
                return render(text, references, location, used_refs,
                              change_target=change_target, displayed=displayed)
            except ApplicationError as error:
                if recover_table and error.details == {"reason": "unbound_table"}:
                    rows = list(report_table_rows(text))
                    if rows and len(rows) + 2 == len(text.strip().splitlines()):
                        omitted_tables.append(error)
                        return "" if scoped_answer else table_notice
                failures.append(ApplicationError(
                    error.code, f"{location}：{error.message}",
                    status_code=error.status_code, details=error.details,
                ))
                return ""

        def recover_selected_changes(text: str, retained: set[str]):
            # 只重验本段明确选中的本轮必答变化，不沿用错误的标签、方向或由它推出的关系。
            if (not scoped_answer or diagnostic or context_refs or request.preview
                    or strict_reference or has_fact_conflicts or execution_uncertain
                    or any(report_table_rows(text))):
                return None
            # 只取坐标核验后仍在原段中的引用，不能因相邻语句的数字错误复活已拒绝的事实。
            tokens = " ".join(m[0] for m in REFERENCE_TOKEN.finditer(text) if m[1] in retained)
            unit = select_facts(tokens, atoms, metrics)
            if not unit or not all(
                mode in {"change", "signed"} and ref not in bases and ref not in unconfirmed_refs
                and comparison_fact(ref) and ref not in invalid_binding_refs
                and requested_change(request.required_observations, atoms[ref], metrics)
                for ref, mode in unit.items
            ):
                return None
            return selected_paragraph(unit)

        recover_table = not request.preview and all(
            source.get("execution_mode") == "inquiry" for source in sources
        )
        paragraphs = []
        draft_summary = request.summary
        if (selective_recovery or user_display or protected_claims) and topic_report:
            # 标题可与首段只有一个换行，恢复时统一使用已核实指标或中性标题。
            paragraphs = projected_opening("指标")
            _, newline, content = draft_summary.lstrip().partition("\n")
            # 空行是段号边界。正文单独成段时保留原编号供局部反馈。
            separate = content.lstrip(" \t").startswith(("\r", "\n"))
            draft_summary = newline + content if separate else content
        previous_scope = None
        preceding_values: set[str] = set()
        for number, paragraph in summary_blocks(draft_summary):
            if not paragraph.strip():
                continue
            # 上游撤销计算时可能已删掉整个块，后续反馈仍须指向模型提交的原段落。
            paragraph_number = (
                original_numbers.get(number, number) if request.summary == filtered_summary
                else number
            )
            failure_count = len(failures)
            paragraph_refs: set[str] = set()
            paragraph_display: dict[str, bool] = {}
            block_orders.clear()
            location = f"正文第{paragraph_number}段"
            checked_refs: set[str] = set()
            values_only = False
            try:
                # 只给紧邻的已展示事实附加当前目录中的完整口径，不接受运行快照自证。
                prior, preceding_values = preceding_values, set()
                limit = catalog_note(paragraph, prior)
                if limit:
                    shaped, matched = limit
                    shaped += "".join("{{" + ref + "|cite}}" for ref in matched)
                    next_scope = None
                else:
                    if selective_recovery:
                        if not prose_refs(paragraph):
                            raise ApplicationError(
                                "ANALYSIS_REPORT_REFERENCE",
                                "该段结论未关联本轮已核实事实。",
                                status_code=422,
                            )
                        validate_references(paragraph)
                    shaped, next_scope, values_only = draft_text(
                        paragraph, previous_scope,
                        checked_refs=checked_refs if selective_recovery else None,
                    )
                rendered = validate_render(
                    shaped, location=location, used_refs=paragraph_refs,
                    displayed=paragraph_display, recover_table=recover_table,
                    change_target=(None, len(paragraphs)),
                )
            except ApplicationError as error:
                failures.append(ApplicationError(
                    error.code, f"{location}：{error.message}",
                    status_code=error.status_code, details=error.details,
                ))
                rendered, next_scope = "", None
            if selective_recovery and len(failures) > failure_count:
                dropped_claims += 1
                previous_scope = next_scope = None
                replacement = (
                    recover_selected_changes(paragraph, checked_refs)
                    if failures[-1].code == "ANALYSIS_REPORT_NUMBER" else None
                )
                if not replacement:
                    revision(revision_notes, location, "", "该项引用或数量未通过核验")
                    continue
                block_orders.clear()
                paragraph_display.clear()
                paragraph_refs.clear()
                rendered = validate_render(
                    replacement, location=location, used_refs=paragraph_refs,
                    displayed=paragraph_display, change_target=(None, len(paragraphs)),
                )
                revision(revision_notes, location, rendered, (
                    "重新核验所选变化，不沿用原判断" if rendered else "该项引用或数量未通过核验"
                ))
            if rendered:
                record_orders(set(paragraph_display))
                preceding_values = (set(limit[1]) if limit else {
                    ref for ref, numeric in paragraph_display.items()
                    if numeric and atoms[ref]["type"] == "fact"
                })
                paragraphs.append(rendered)
                summary_refs.update(paragraph_refs)
                delivered_row = body_record(len(paragraphs), paragraph_refs, paragraph_display)
                body_evidence.append(delivered_row)
                if (scoped_answer and not diagnostic and values_only and not limit
                        and len(failures) == failure_count and paragraph_refs
                        and all(paragraph_display.values())
                        and (orders or not REFERENCE_TOKEN.sub("", paragraph).strip())
                        and all(m[2] in {None, "signed"} and atoms[m[1]]["type"] == "fact"
                                for m in REFERENCE_TOKEN.finditer(paragraph))):
                    value_selections.append(delivered_row)
            previous_scope = next_scope
        requires_full_summary |= bool(
            previous_scope or any(comparison_fact(ref) for ref in summary_refs)
        )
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
        for section_number, section in enumerate(request.sections, 1):
            amount_context = set()
            failure_count = len(failures)
            section_refs: set[str] = set()
            block_orders.clear()
            prior_refs = visible_refs.copy()
            prior_numbers = visible_numbers.copy()
            section_location = f"章节第{section_number}项"
            try:
                if selective_recovery:
                    validate_references(section.title)
                    validate_references(section.text, section.evidence_refs)
                title = (
                    "数据依据"
                    if protected_claims
                    else validate_render(section.title, location=f"{section_location}标题")
                )
                rendered_parts = []
                for _, part in report_blocks(section.text):
                    rendered_part = validate_render(
                        draft_text(part)[0], section.evidence_refs, location=section_location,
                        used_refs=section_refs, change_target=(len(sections), 0),
                    )
                    if rendered_part:
                        rendered_parts.append(rendered_part)
                text = "\n\n".join(rendered_parts)
            except ApplicationError as error:
                failures.append(ApplicationError(
                    error.code, f"{section_location}：{error.message}",
                    status_code=error.status_code, details=error.details,
                ))
                title, text = "", ""
            if selective_recovery and len(failures) > failure_count:
                visible_refs.intersection_update(prior_refs)
                visible_numbers.intersection_update(prior_numbers)
                change_anchors.pop((len(sections), 0), None)
                dropped_claims += 1
                revision(revision_notes, section_location, "", "该节引用或数量未通过核验")
                continue
            if title and text:
                record_orders(section_refs)
                sections.append({
                    "title": title,
                    "text": text,
                    "evidence_refs": sorted(section_refs),
                })
        # 非恢复请求须至少还有一项独立的已核实展示值。不能用另一处冲突、隐式依据
        # 或重复的同一引用，把整份未通过量纲核验的草稿签发为正常答复。
        if repaired_units and not selective_recovery and not (visible_numbers - repaired_units):
            failures.append(ApplicationError(
                "ANALYSIS_REPORT_FORMAT", "引用已包含正式单位，请移除与其冲突的量词。",
                status_code=422,
            ))
        if failures and not selective_recovery:
            # 一次指出各段问题，避免模型逐段试错耗尽有界纠错预算。
            raise ApplicationError(
                failures[0].code,
                "请同时修正以下文案问题：\n"
                + "\n".join(dict.fromkeys(error.message for error in failures)),
                status_code=422,
            )
        if omitted_values and not (summary_refs or sections) and not selective_recovery:
            if omitted_coordinates:
                raise omitted_coordinates[0]
            raise ApplicationError(
                "ANALYSIS_REPORT_NUMBER", "正文量值缺少可核实的来源，请引用取数或计算结果。",
                status_code=422,
            )
        if selective_recovery and dropped_claims:
            delivery_recovery_incomplete = not scoped_answer or not (summary_refs or sections)
            if not (summary or sections):
                summary = "尚未取得能直接回答本次问题的依据。"
                body_evidence = [{"paragraph": 1, "evidence_refs": []}]
    if (request.attribution_refs and validate_draft and diagnostic and not request.preview
            and not (empty_inquiry or strict_reference
                     or execution_uncertain or has_fact_conflicts)):
        # 逐项核验直接展示的变化。原值只用于同批对账，不用样本输入或隐藏引用签发贡献。
        references = [s for s in sources if s["run_ref"] in context_refs]
        if selective_recovery or not observations_only:
            references.extend(current_queries)
        paragraphs = summary.split("\n\n") if summary else []
        for ref in dict.fromkeys(request.attribution_refs):
            if ref not in visible_numbers or ref in attributed_graphs:
                continue
            proof = report_lineage_evidence(
                semantics, current, ref, reference_sources=references,
                presentations=presentations, include_same_scope_children=bool(drill_facts),
            )
            if proof and set(proof.changes.values()) <= summary_refs & visible_numbers:
                append_change_proof(paragraphs, proof)
                attributed_graphs[ref] = proof.graph
        summary = "\n\n".join(paragraphs)
    if reconciliations and not (request.fallback or request.preview):
        # 后端已经重新核验计算身份、三项原值和同一口径。正文缺少结果时才补差额。
        paragraphs = summary.split("\n\n") if summary else []
        delivered = summary_refs.union(*(section["evidence_refs"] for section in sections))
        for ref, atom in reconciliations.items():
            if ref not in delivered and (ref in chosen or set(atom["input_refs"]) <= delivered):
                item = calculation_paragraph(atom, atoms, {}, org_names[atom["org_code"]])
                append_factual_paragraphs(paragraphs, [item])
                revision(
                    revision_notes, request.summary, paragraphs[-1], "补充已按原值核验的对账差额"
                )
        summary = "\n\n".join(paragraphs)
    period_notice = ""
    if uncertain_refs & summary_refs:
        uncertain_labels = sorted(
            {metrics[atoms[r]["metric_code"]]["name"] for r in uncertain_refs & summary_refs}
        )
        period_limit = "、".join(uncertain_labels) + "仅核实报表日取值，未确认累计起点。"
        # 报表日原值及同日高低均不依赖累计起点。是否缺少高低结论另按最终可见关系核对。
        reported = uncertain_refs & summary_refs
        dated_values = {atoms[r].get("date") for r in reported}
        point_targets = all(
            any(
                not goal.aggregate and not goal.comparisons
                and (not goal.ranking or any(
                    rank["ref"] in visible_numbers for rank in rankings_by_fact.get(ref, [])
                ))
                and goal.relation in {None, "order"} and len(goal.dates) <= 1
                and goal.metric_code == atoms[ref].get("metric_code")
                and atoms[ref].get("org_code") in goal.org_codes
                and (not goal.dates or str(goal.dates[0]) == atoms[ref].get("date"))
                for goal in targets
            )
            for ref in reported
        )
        focused_values = reuse_view and not targets and reported == set(request.focus_refs)
        if (not diagnostic and not strict_reference and len(dated_values) == 1
                and reported <= visible_numbers and (point_targets or focused_values)):
            period_notice = period_limit
        else:
            companion_gaps.append(period_limit)

    def direct_order(check) -> bool:
        return (check.measure != "magnitude" and check.relation in ORDER_LABELS
                and tuple(check.input_refs) in note_orders)

    def order_pairs(checks):
        return {frozenset(c.input_refs) for c in checks if direct_order(c)}

    def authored_values(
        text: str, tokens, declared: set[frozenset[str]], *, followed: bool,
    ) -> tuple[str, set[frozenset[str]], bool] | None:
        """返回实际展示的关系及原稿是否与它冲突。可保留的两端与纠错分开处理。"""
        modes = {None, "signed"} if declared else {None, "signed", "change"}
        cited = {m[1] for m in tokens}
        if not cited or not all(m[1] in atoms and m[2] in modes for m in tokens):
            return None
        try:
            check_coordinates(text, atoms, metrics, issued_orgs, prose_labels, catalog_names)
            checked = render(text, layout_only=True)
        except ApplicationError as error:
            if error.code not in {
                "ANALYSIS_REPORT_FORMAT", "ANALYSIS_REPORT_NUMBER", "ANALYSIS_REPORT_REFERENCE",
            }:
                raise
            return None
        # 两项各自有完整坐标才会进入这里。中间附言不证明任一关系，不交给下一项作前提。
        # 先由 render 核对紧邻单位及数值，未绑定的衔接内容按独立改写记录，不作为漏答。
        if followed:
            endpoints = list(REFERENCE_TOKEN.finditer(checked))
            if len(endpoints) != 2:
                return None
            end = endpoints[-1].end()
            bridge = checked[end:]
            if value_tail(bridge):
                revision(revision_notes, bridge, "", "两项比较之间的附言没有独立依据")
                closing = bridge[:len(bridge) - len(bridge.lstrip("*_"))]
                text = checked = checked[:end] + closing + "。"
        matched: set[tuple[str, str]] = set()
        if value_layout(checked, atoms, metrics, org_labels, note_orders, matched,
                        require_change_name=bool(declared)):
            shown = {frozenset(pair) for pair in matched}
            if not declared or (
                shown <= declared and cited == {ref for pair in shown for ref in pair}
            ):
                return text, shown, False
        if not declared:
            return None
        projected = bound_value_pair(checked, atoms, metrics, org_labels)
        if (not projected or frozenset(projected.refs) not in declared
                or projected.refs not in note_orders):
            return None
        return (projected.left + note_orders[projected.refs] + projected.right,
                {frozenset(projected.refs)}, bool(projected.corrected_relation))

    # 关系先独立交付，最后只合并被这些关系完整展示的纯选值段。补正不能覆盖其他判断。
    comparative_rows: list[BodyEvidence] = []
    delivered_interpretations: set[int] = set()
    # 未执行的设想没有结果身份。独立于核实正文、事实证据、复制和再次问数。
    investigations: dict[int, dict] = {}
    if interpretations and not concise_incomplete:
        # 解读本身不签发值。只有已核验短句中直接呈现的操作数才能计入数值覆盖。
        paragraphs = summary.split("\n\n") if summary else []
        # 已核实的结论可以先于证据表。待查事项在原值后，不抢占已展示的首段。
        opening_size = int(bool(paragraphs and paragraphs[0].startswith("# ")))
        # 独立段可能已通过 SSE 发布，后续解读只能追加，不能改动已发布的起点。
        position = len(paragraphs) if selection_units else opening_size
        insertion_start = position
        insight_marks: dict[tuple[int | None, int], list[tuple[str, str, str]]] = {}
        # 完整解读优先于从问题段恢复的关系。纠错始终沿用原段号。
        seen_comparisons: set[tuple] = {
            (frozenset(item["ref"] for item in row), "order")
            for row in delivered_orders
        }
        seen_plans: set[str] = set()
        # 文本与各自的事实依据逐项核对后再去重，避免同一关系的前一项掩盖后一项的错误。
        authored: dict[int, tuple[str, set[frozenset[str]]]] = {}
        for index, draft_note in interpretations.items():
            if not draft_note.text:
                continue
            proposed = bool(draft_note.investigation or draft_note.followup_codes)
            if not proposed and not draft_note.comparisons:
                continue
            draft_tokens = list(REFERENCE_TOKEN.finditer(draft_note.text))
            if proposed and not draft_tokens:
                interpretation_issues.setdefault(index, "unverified")
                continue
            declared = order_pairs(draft_note.comparisons)
            fragments = comparison_parts(draft_note.text, draft_tokens, declared, org_labels)
            accepted = []
            shown_pairs: set[frozenset[str]] = set()
            rejected_positions: dict[str, list[str]] = {}
            links = set(draft_note.evidence_refs)
            for part, fragment in enumerate(fragments, 1):
                current_tokens = (draft_tokens if len(fragments) == 1
                                  else list(REFERENCE_TOKEN.finditer(fragment)))
                cited = {t[1] for t in current_tokens}
                if proposed:
                    supported = (
                        len(current_tokens) == 1 and cited == links and cited <= visible_numbers
                    )
                else:
                    cited_days = {note_atoms[r]["date"] for r in (cited or links) & links
                                  if note_atoms[r].get("date")}
                    supported = cited <= links and numeric_text_supported(
                        fragment.strip(), cited_days
                    )
                    if supported and not (declared and cited):
                        # 附带文字不能随结构关系获得证明，反馈作者改用可绑定的操作数。
                        if selection_units and fragment.strip():
                            interpretation_issues.setdefault(index, "expression")
                        continue
                checked_text = (
                    authored_values(
                        fragment, current_tokens, declared, followed=part < len(fragments)
                    ) if supported else None
                )
                if checked_text:
                    accepted.append(checked_text[0])
                    shown_pairs.update(checked_text[1])
                    if not checked_text[2]:
                        continue
                if proposed:
                    interpretation_issues.setdefault(index, "attachment")
                    revision(revision_notes, draft_note.text, "", "待查问题不证明附带的事实陈述")
                else:
                    interpretation_issues.setdefault(index, "expression")
                    rejected_positions.update({
                        str(pos): [check.relation]
                        for pos, check in enumerate(draft_note.comparisons, 1)
                        if not cited or set(check.input_refs) <= cited and (
                            not declared or direct_order(check)
                        )
                    })
            # 错引另一对的一个端点不能把错误归给那条已核实的关系。
            if (len(fragments) > len(accepted) and not rejected_positions
                    and len(declared - shown_pairs) == 1):
                rejected_positions = {
                    str(pos): [check.relation]
                    for pos, check in enumerate(draft_note.comparisons, 1)
                    if direct_order(check) and frozenset(check.input_refs) not in shown_pairs
                }
            if rejected_positions:
                comparison_feedback[str(index)] = rejected_positions
            if accepted:
                written = "".join(accepted)
                if len(accepted) < len(fragments):
                    written = written.rstrip(" ，,、。；;\n") + "。"
                authored[index] = written, shown_pairs

        # 相同的调查方案先选能保留独立事实的版本。问题与查法按输入次序单独呈现。
        def priority(i: int) -> int:
            item = interpretations[i]
            if i in interpretation_issues:
                return 2
            return int(bool(item.investigation or item.followup_codes) and i not in authored)

        for index in sorted(interpretations, key=priority):
            insight = interpretations[index]
            text = insight.text.strip()
            block_orders.clear()
            required = {
                parent for ref in insight.evidence_refs
                for parent in note_operands.get(ref, [comparison_parents.get(ref, ref)])
            }
            # 任意段落的 cite 或计算血缘不能替代两项原值的实际交付。
            operands = {
                ref for key in insight.evidence_refs for ref in note_operands.get(key, [])
            }
            if not required <= summary_refs or not operands <= visible_numbers:
                interpretation_issues[index] = "reference"
                revision(revision_notes, text, "", "解读所依赖的事实未在正文中交付")
                continue
            note_tokens = list(REFERENCE_TOKEN.finditer(text))
            note_values = dict.fromkeys((match[1] for match in note_tokens), "signed")
            authored_text, written_pairs = authored.get(index, ("", set()))
            if insight.comparisons and (insight.review or insight.purpose != "observation"):
                interpretation_issues[index] = "review"
                revision(revision_notes, text, "", "比较结论与待核实的事项须分开引用")
                continue
            explanation = None
            if (insight.catalog_candidate(note_tokens, note_atoms)
                    and required == set(insight.evidence_refs) <= visible_numbers):
                # 解读和正文共用当前目录与引用归属。只交付逐条完整命中的说明，
                # 同段的附加断言仍按原解读序号反馈，不给该项增加取值或判断。
                blocks = []
                for _, part in summary_blocks(text):
                    # 显式尾标只认领相邻说明。保留前面的无效引用供局部反馈，
                    # 不剥掉说明自己的错标，也不向无标注的后文转移归属。
                    annotations = list(REFERENCE_TOKEN.finditer(part))
                    if (len(annotations) > 1 and annotations[-1][2] == "cite"
                            and not part[annotations[-1].end():].strip()):
                        offset = annotations[-2].end()
                        blocks.append(part[:offset])
                        part = part[offset:]
                    blocks.append(part)
                confirmed = []
                note_links: set[str] = set()
                for part in blocks:
                    item = catalog_note(part, required)
                    if not item:
                        continue
                    label, owners = item
                    if set(owners) != required:
                        # 一项解读中涉及多个指标时，只允许各自的显式标注。
                        # 把对应的正式对象跟口径放在一起，避免读者误认为整段共用。
                        if len(owners) != 1 or not part.rstrip().endswith(
                            "{{" + owners[0] + "|cite}}"
                        ):
                            continue
                        owner = atoms[owners[0]]
                        name = metrics[owner["metric_code"]]["name"]
                        label = " ".join((
                            org_labels[owner["org_code"]], owner["date"], name, label,
                        ))
                    confirmed.append(label)
                    note_links.update(owners)
                if confirmed:
                    explanation = "\n".join(dict.fromkeys(confirmed))
                    if len(confirmed) != len(blocks):
                        interpretation_issues.setdefault(index, "unverified")
                        revision(revision_notes, text, explanation, "仅保留当前目录核实的说明")
                    if note_links != required:
                        insight = insight.model_copy(update={
                            "evidence_refs": [r for r in insight.evidence_refs if r in note_links]
                        })
                        interpretations[index] = insight
            if insight.investigation or insight.followup_codes:
                followup_fact = atoms[insight.evidence_refs[0]]
                anchor = followup_fact["ref"]
                # 正文给出的正式升降可以引导同基期调查，不证明变动幅度。
                if followup_fact["type"] != "fact" or not (
                    anchor in visible_numbers or anchor in visible_refs and known_direction(anchor)
                ):
                    interpretation_issues[index] = (
                        "followup" if insight.followup_codes else "reference"
                    )
                    continue
                scope = org_labels[followup_fact["org_code"]] + " " + followup_fact["date"]
                scope += "，" + followup_fact["metric_name"]
                plan = insight.investigation
                if plan:
                    known = {
                        item["metric_code"]
                        for source in comparison_sources for item in source["evidence_items"]
                        if item["type"] == "fact" and item.get("value") is not None
                        and item.get("org_code") == followup_fact["org_code"]
                        and item.get("date") == followup_fact["date"]
                    } if plan.sign else set()
                    basis = comparison_fact(anchor)
                    fields, proposal, issues = plan.resolve_plan(
                        semantics.resolve, known, basis[0] if basis else None,
                    )
                    # 旧版假设和新版核查价值只共同依赖有效提案及其锚点。一组文字的
                    # 格式错误不影响另一组，目录失效或其他关联错误仍不能为附言背书。
                    independent = index not in interpretation_issues and set(issues) <= {
                        "condition", "rationale", "decision",
                    }
                    if issues or not (proposal or fields):
                        if interpretation_issues.get(index) == "attachment":
                            issues.append("text")
                        interpretation_issues[index] = (
                            "investigation." + "+".join(issues) if issues else "investigation"
                        )
                    if proposal:
                        investigations[index] = {
                            "status": "unverified", "purpose": insight.purpose, "scope": scope,
                            "evidence_refs": [anchor], "question": plan.question,
                            "approach": plan.approach,
                        }
                        if independent and plan.decision and "decision" not in issues:
                            investigations[index]["decision"] = plan.decision
                        if (independent and plan.condition and plan.rationale
                                and not {"condition", "rationale"}.intersection(issues)):
                            investigations[index].update(
                                condition=plan.condition, rationale=plan.rationale,
                            )
                    if not fields:
                        continue
                    label = "待验证" if insight.purpose == "hypothesis" else "拟调查"
                    text = f"{label}（{scope}）\n" + "\n".join("- " + row for row in fields)
                else:
                    origin_run = next(
                        s for s in sources if followup_fact in s["evidence_items"]
                    )
                    metric = next(m for m in origin_run["metric_descriptors"]
                                  if m["code"] == followup_fact["metric_code"])
                    candidates = semantics.current_followups(
                        [semantics.resolve(metric["binding_ref"])],
                        origin_run.get("followup_metrics", []),
                    )
                    available = {item["code"]: item["name"] for item in candidates}
                    # 失效的候选不改变其他选项的依据。按原输入位置反馈，不回显失效对象。
                    names = [
                        available[code] for code in insight.followup_codes if code in available
                    ]
                    if len(names) != len(insight.followup_codes):
                        interpretation_issues[index] = "followup"
                        followup_feedback[str(index)] = [
                            pos for pos, code in enumerate(insight.followup_codes, 1)
                            if code not in available
                        ]
                        if not names:
                            continue
                        insight = insight.model_copy(update={"followup_codes": [
                            c for c in insight.followup_codes if c in available
                        ]})
                    text = f"待核查（{scope}）\n" + "\n".join("- " + name for name in names)
                # 这里只合并已核实的相同目录项。用户展开的不同设想各自保留。
                proposal_key = insight.model_dump_json(exclude={
                    "text": True, "investigation": {"question", "approach"},
                })
                if proposal_key in seen_plans:
                    continue
                seen_plans.add(proposal_key)
                if authored_text:
                    context = render(authored_text)
                    if context not in paragraphs:
                        text = context + "\n" + text
            elif insight.comparisons:
                # 原值已经核验。反序写出的同一高低关系不重复展示，同号与高低各自保留。
                unique = []
                for check in insight.comparisons:
                    # 同一正式差额的有符号原值可由 value 或 change 引用，绝对值和同号另计。
                    axis: str = check.relation
                    if axis in {"lt", "gt", "eq"}:
                        axis = "magnitude" if check.measure == "magnitude" else "order"
                    identity = (frozenset(check.input_refs), axis)
                    if identity not in seen_comparisons:
                        seen_comparisons.add(identity)
                        unique.append(check)
                if not unique:
                    continue
                text = authored_text
                if len(unique) != len(insight.comparisons):
                    # 去重的是其他轴时，已经核实的高低原文仍能独立交付。
                    if not written_pairs <= order_pairs(unique):
                        text = ""
                    refs = list(dict.fromkeys(ref for check in unique for ref in check.input_refs))
                    insight = insight.model_copy(
                        update={"comparisons": unique, "evidence_refs": refs}
                    )
                    interpretations[index] = insight
            elif explanation:
                text = explanation
            elif (
                operands and insight.purpose == "observation" and not insight.review
                and note_values and set(insight.evidence_refs) - note_values.keys() <= operands
                and all(m[1] in note_operands and m[2] in {None, "signed"} for m in note_tokens)
            ):
                # 解读单独展示已签发计算时，沿用计算服务复核的原值、对象和减数顺序。
                # 不能因模型使用不同的量名，就把精确差额从两项舍入值之间删掉。
                text = "".join(
                    calculation_paragraph(
                        note_atoms[ref], atoms, metrics.get(atoms[ref].get("metric_code"), {}),
                        org_names[atoms[ref]["org_code"]],
                    )["text"] for ref in note_values
                )
                revision(revision_notes, insight.text, text, "按两项已展示原值交付签发的计算")
            else:
                display = insight.formal_display(comparison_parents)
                independent = display and (
                    requested_change(targets, atoms[display[0]], metrics)
                    or reuse_view and not targets
                    and comparison_parents[display[0]] in request.focus_refs
                )
                missing_scope: set[str] = set()
                if not (
                    insight.purpose == "observation" and note_tokens
                    and index not in interpretation_issues
                    and value_layout(
                        text, atoms, metrics, org_labels, inline_orders, block_orders,
                        missing_scope=missing_scope if independent else None,
                    )
                ):
                    interpretation_issues.setdefault(index, "unverified")
                    if not independent:
                        revision(revision_notes, text, "", "该项解读没有可独立核验的依据")
                        continue
                if display and independent:
                    ref, mode = display
                    if comparison_parents[ref] not in visible_numbers:
                        interpretation_issues[index] = "reference"
                        continue
                    # 原稿与独立取值分开核对。格式不完整不取消主项已签发的正式变化。
                    if missing_scope or index in interpretation_issues:
                        try:
                            check_coordinates(
                                text, atoms, metrics, issued_orgs, prose_labels, catalog_names
                            )
                            render(text, layout_only=True)
                        except ApplicationError as error:
                            if error.code not in {
                                "ANALYSIS_REPORT_FORMAT", "ANALYSIS_REPORT_NUMBER",
                                "ANALYSIS_REPORT_REFERENCE",
                            }:
                                raise
                            interpretation_issues[index] = (
                                "change.coordinate" if error.code == "ANALYSIS_REPORT_REFERENCE"
                                else "change.value"
                            )
                        verified = fact_projection({ref: mode})
                        revision(revision_notes, text, verified, "按主项坐标独立交付正式变化值")
                        text = verified
            # 仅展开明确的数值引用。解读的标记与证据表的段号在插入完成后统一定位。
            if not (insight.followup_codes or insight.investigation) and (
                REFERENCE_TOKEN.search(text)
            ):
                try:
                    check_coordinates(
                        text, atoms, metrics, issued_orgs, prose_labels, catalog_names
                    )
                    value_refs_in_note = {
                        m[1] for m in REFERENCE_TOKEN.finditer(text)
                        if m[2] in {None, "signed", "change"}
                        and atoms[m[1]]["type"] in {"fact", "calculation"}
                        and atoms[m[1]].get("value") is not None
                    }
                    text = render(text, change_target=(None, -index))
                    comparison_values.update(value_refs_in_note)
                    comparison_directions.update(m[1] for m in note_tokens if m[2] == "direction")
                except ApplicationError:
                    interpretation_issues[index] = "number"
                    revision(revision_notes, text, "", "解读引用的数值或坐标不符")
                    continue
                finally:
                    marks = change_anchors.pop((None, -index), None)
                # 普通解读也可明确展示一对原值的高低。先核对原稿，只合并没有其他事实的同一对。
                if len(block_orders) == 1 and len(note_tokens) == 2:
                    inline_pair = frozenset(next(iter(block_orders)))
                    if inline_pair == set(insight.evidence_refs) == value_refs_in_note:
                        if (inline_pair, "order") in seen_comparisons:
                            continue
                        seen_comparisons.add((inline_pair, "order"))
                if marks:
                    insight_marks[None, position] = marks
            # 作者的有符号高低句只认领对应关系，不能替代同号、绝对值等独立结论。
            sentences: list[str] = []
            # 同一段只交代一次共同机构和日期。跨对象、跨日、运算和作者原文保持独立。
            scopes = {
                (note_atoms[ref]["org_code"], note_atoms[ref]["date"])
                if note_atoms[ref]["type"] == "fact" else None
                for check in insight.comparisons for ref in check.input_refs
            }
            common_scope = (diagnostic and not authored_text
                            and len(scopes) == 1 and None not in scopes)
            for check in insight.comparisons:
                if text and direct_order(check) and frozenset(check.input_refs) in written_pairs:
                    if text not in sentences:
                        sentences.append(text)
                else:
                    sentences.append(
                        comparison_sentence(check, note_atoms, metrics, presentations, org_labels,
                                            shared_scope=common_scope, continued=bool(sentences))
                    )
                if (check.measure != "magnitude"
                        or check.directional_magnitude(note_atoms, metrics, presentations)):
                    comparison_values.update(check.input_refs)
                if (
                    check.measure in {"value", "change", "rate"}
                    and check.relation in {"lt", "gt", "eq"}
                    and frozenset(check.input_refs) in pairs
                ):
                    delivered_orders.append([atoms[ref] for ref in check.input_refs])
            if sentences:
                text = "".join(sentences)
                if insight.text and insight.text != authored_text:
                    revision(revision_notes, insight.text, text, "按核实的操作数与原值关系展示比较")
            # 每项解读对应一个段落身份，内部分行不得挤占下一项的证据序号。
            next_step = bool(insight.investigation or insight.followup_codes or explanation)
            note_position = len(paragraphs) if next_step else position
            paragraphs.insert(
                note_position, "\n".join(line for line in text.splitlines() if line.strip())
            )
            # 独立解读可直接展开该对原值；正文仅有 cite 时也只认领解读真正展示的双方。
            for left, right in block_orders:
                if not insight.comparisons and {left, right} <= set(insight.evidence_refs):
                    comparison_values.update((left, right))
                    delivered_orders.append([atoms[left], atoms[right]])
            # 只记录实际展示的变化项。额外声明的依据不能凭借另一项取值进入明细。
            if insight.comparisons:
                used_changes = {r for check in insight.comparisons for r in check.input_refs}
            else:
                used_changes = set(note_values)
            used_evidence = [
                ref for ref in insight.evidence_refs
                if (ref not in comparison_parents and ref not in note_operands)
                or ref in used_changes
            ]
            if used_evidence != insight.evidence_refs:
                insight = insight.model_copy(update={"evidence_refs": used_evidence})
                interpretations[index] = insight
            delivered_interpretations.add(index)
            note_record: BodyEvidence = {
                "paragraph": note_position + 1, "evidence_refs": insight.evidence_refs,
                "interpretation_index": index, "chart_refs": [],
            }
            if insight.purpose != "observation" or explanation:
                note_record["displayed_refs"] = []
            if (insight.comparisons and set(insight.evidence_refs) == used_changes
                    and all(c.measure != "magnitude" or c.directional_magnitude(
                        note_atoms, metrics, presentations
                    ) for c in insight.comparisons)):
                comparative_rows.append(note_record)
            body_evidence.insert(note_position, note_record)
            if not next_step:
                position += 1
        for index, record in enumerate(body_evidence, 1):
            record["paragraph"] = index
        # 增减标记使用渲染前的零基段号，解读插入后与证据表一起平移。
        inserted = position - insertion_start
        change_anchors = {
            (section, row + inserted if section is None and row >= insertion_start else row): marks
            for (section, row), marks in change_anchors.items()
        }
        change_anchors.update(insight_marks)
        summary = "\n\n".join(paragraphs)
    if note_changes:
        # 被拒的解读不能把它独有的引用留在明细、图表或历史展示中。
        delivered = note_changes.intersection(
            ref for index in delivered_interpretations
            for ref in interpretations[index].evidence_refs
        )
        if delivered != note_changes:
            retained = [*request.focus_refs, *sorted(delivered)]
            sources = focused_sources(sources, retained)
            current = [s for s in sources if s["run_ref"] not in context_refs]
            first = (current or sources)[0]
            if reuse_view:
                coverage_sources = sources
            atoms = {a["ref"]: a for s in sources for a in s["evidence_items"]}
            presentations = {ref: value for ref, value in presentations.items() if ref in atoms}
            metrics = {m["code"]: m for s in sources for m in s["metric_descriptors"]}
    # 主模型的修正机会已用完，或正在保留可独立核验的草稿。仅当必答关系
    # 有唯一一对已展示的可比原值时，按补正所用的同一份证据独立交付。
    if orders and pair_measures and (interrupted_order or request.preserve_valid_conclusions):
        # 列值可按坐标去重，比较必须各自使用原签发的两端。数值、单位和版本
        # 已由 validated_report_atoms 核对，不能替换隐藏端、基期或不同口径的值。
        def point_identity(ref):
            point = atoms[ref]
            return (point["metric_code"], point["org_code"], point["date"],
                    point["metric_name"], point["org_name"],
                    analysis_comparison(point, metrics[point["metric_code"]]))

        displayed_facts = (visible_numbers & summary_refs & scoped_facts & atoms.keys()) - bases
        shown_points = {point_identity(r): r for r in sorted(displayed_facts)}
        visible_points = {r: atoms[r] for r in shown_points.values()}
        proofs: dict[frozenset[str], frozenset[str]] = {}
        for edge in pair_measures:
            if not edge <= atoms.keys() or eligible_refs is not None and not edge <= eligible_refs:
                continue
            identities = [point_identity(r) for r in edge]
            if all(key in shown_points for key in identities):
                proofs.setdefault(frozenset(shown_points[key] for key in identities), edge)
        for goal in orders:
            if any(covers_order(goal, pair) for pair in delivered_orders):
                continue
            candidates = requested_orders([goal], visible_points)
            if len(candidates) != 1:
                continue
            displayed_pair = next(iter(candidates))
            if displayed_pair not in proofs:
                continue
            edge = proofs[displayed_pair]
            left, right = sorted((atoms[ref] for ref in edge),
                                 key=lambda point: (point["date"], point["org_code"]))
            claim = order_claim(left, right, pair_measures[edge])
            check = NumericComparison.model_validate({"measure": "value", **claim})
            if check.relation not in check.relations(atoms, metrics, presentations, pairs):
                continue
            sentence = comparison_sentence(check, atoms, metrics, presentations, org_labels)
            comparison_values.update(edge)
            summary += "\n\n" + sentence
            body_evidence.append({
                "paragraph": len(summary.split("\n\n")), "evidence_refs": list(check.input_refs),
                "chart_refs": [],
            })
            comparative_rows.append(body_evidence[-1])
            delivered_orders.append([left, right])
            revision(revision_notes, "", sentence, "按已展示的两项原值核实必答比较")
    if value_selections and comparative_rows:
        selected = {r for row in value_selections for r in row["evidence_refs"]}
        replacements = [
            row for row in comparative_rows if selected.issuperset(row["evidence_refs"])
        ]
        compared_refs = {r for row in replacements for r in row["evidence_refs"]}
        replaced = {row["paragraph"] for row in value_selections
                    if set(row["evidence_refs"]) <= compared_refs}
        if replaced:
            # 只合并尚未单独发布、比较句已经完整展示的取值段。保留其余段落的增减标记。
            remaining = {n - 1: pos for pos, n in enumerate(
                i for i in range(1, len(body_evidence) + 1) if i not in replaced
            )}
            change_anchors = {
                (section, remaining[row] if section is None else row): marks
                for (section, row), marks in change_anchors.items()
                if section is not None or row in remaining
            }
            for row in replacements:
                row.pop("interpretation_index", None)
                row.pop("chart_refs", None)
            summary = "\n\n".join(
                p for i, p in enumerate(summary.split("\n\n"), 1) if i not in replaced
            )
            body_evidence = [row for row in body_evidence if row["paragraph"] not in replaced]
            for number, row in enumerate(body_evidence, 1):
                row["paragraph"] = number
    # 复述原值或方向不解释变化。已交付的直接分项和对账贡献只覆盖对应目标。
    completed_investigation = bool(
        request.attribution_refs and set(request.attribution_refs) <= verified_parents
    )
    if (diagnostic and not (request.preview or empty_inquiry or strict_reference)
            and (diagnosis_refs or summary_refs or concise_incomplete and request.attribution_goal)
            and not completed_investigation):
        if request.attribution_goal == "contribution":
            diagnosis_limit = "现有依据不足以核实全部所问分项的贡献占比。"
        elif request.attribution_goal == "breakdown":
            diagnosis_limit = "所问变化的直接分项尚未全部核实。"
        delivery_recovery_incomplete = True
        paragraphs = summary.split("\n\n") if summary else []
        append_diagnosis_note(paragraphs, diagnosis_limit, diagnosis_refs or summary_refs)
        summary = "\n\n".join(paragraphs)
    if concise_incomplete:
        paragraphs = summary.split("\n\n") if summary else []
        # 明细保存输入观测值，所选计算须连同其比较对象与期间单独交付。
        if not strict_reference:
            for ref in dict.fromkeys(request.focus_refs):
                atom = atoms.get(ref)
                if atom and atom["type"] == "calculation" and ref not in unconfirmed_refs:
                    item = calculation_paragraph(
                        atom, atoms, metrics.get(atom.get("metric_code"), {}), org_names.get(atom.get("org_code"), ""),
                    )
                    append_factual_paragraphs(paragraphs, [item])
        if request.fallback_summary:
            note = "模型响应超时，后续分析暂未完成。"
            if not paragraphs:
                note += "已核实结果保留在下方数据明细中。"
        elif execution_uncertain or query_execution["status"] in {
            "failed", "partial", "not_executed",
        }:
            note = "本轮查询未能全部完成，未完成范围见下方说明。"
        elif paragraphs:
            note = "后续分析暂未完成。"
        else:
            note = "本轮未能形成经过事实核验的分析结论，已取得的结果保留在下方数据明细中。"
        paragraphs.append(note)
        body_evidence.append({"paragraph": len(paragraphs), "evidence_refs": []})
        summary = "\n\n".join(paragraphs)
        delivery_recovery_incomplete = True
    dates = sorted({day for source in sources for day in source["actual_dates"]})
    # 文案先通过原事实校验，再精简共同时点；不同截至日不能相互替代。
    if not strict_reference:
        summary = shared_date_text(summary, dates)
    if request.preview:
        if (preview_comparisons and comparative_rows and selection_units
                and not interpretation_issues
                and not unbound_paragraphs and set(request.attribution_refs) <= visible_numbers
                and len(comparative_rows) == len(request.interpretations or [])):
            # 只交付经核实的比较段，不提前公开后续草稿、诊断表、图表或调查设想。
            paragraphs = summary.split("\n\n")
            return {
                "kind": "analysis_report_preview", "status": "succeeded",
                "preview_text": "\n\n".join(
paragraphs[row["paragraph"] - 1] for row in comparative_rows
                ),
                "body_evidence": [
{**row, "paragraph": i} for i, row in enumerate(comparative_rows, 1)
                ],
            }
        # 单段不能证明后续没有引用另一机构或日期，跨坐标和依赖分析等待全文。
        requires_full_summary |= not independent_units and (
            bool(unbound_paragraphs) or len(org_names) > 1 or len(source_dates) > 1
            or bool(orders or change_refs_in_body)
            or len({a["metric_code"] for a in atoms.values() if a["type"] == "fact"
                    and a.get("value") is not None and a.get("metric_code")}) > 1 and user_display
        )
        # 流式前缀共用来源、引用和结构化展示校验；全题覆盖与正式展示等正文完成后再处理。
        return {
            "kind": "analysis_report_preview",
            "status": "succeeded",
            "preview_text": summary,
            **({"requires_full_summary": True} if requires_full_summary else {}),
            "body_evidence": body_evidence,
            **({"value_presentations": presentations} if presentations else {}),
        }
    # 展示引用在展开计算依赖之前确定。依赖只用于复核，不能补足遗漏的必答项。
    body_refs = summary_refs.union(*(section["evidence_refs"] for section in sections))
    # 原始子问题不会因最后一次补查缩小而消失；报告必须实际引用各子问题的证据。
    for rendered_section in sections:
        rendered_section["evidence_refs"] = sorted(
            expanded_report_refs(atoms, rendered_section["evidence_refs"])
        )
    # 事实展示可聚焦，原计划和已执行范围仍从完整来源计算，避免把未展示当成未查询。
    coverage_current = [
        source for source in coverage_sources if source["run_ref"] not in context_refs
    ]
    requirement_coverage = []
    unanswered_objects: list[str] = []
    if user_display or request.required_observations:
        body_refs.intersection_update(visible_refs)
    # 只登记比较短句直接展示的操作数，不用其计算依赖或隐含原值替代交付。
    body_refs.update(comparison_values, comparison_directions)
    visible_refs.update(comparison_directions)
    visible_numbers.update(comparison_values)
    # 多对象说明可独立引用已签发的事实。说明不替代数值关系，也不随另一项错误一起失效。
    covered_edges = {
        frozenset(check.input_refs) for index in delivered_interpretations
        for check in interpretations[index].comparisons
        if check.measure != "magnitude" and check.relation in {"lt", "gt", "eq"}
    }
    # 与结构化解读使用同一时间轴。仅保留通过原值、展示值及双方日期核验的行内关系。
    covered_edges.update(frozenset(point["ref"] for point in row) for row in delivered_orders)
    covered_edges.update(
        frozenset(note_atoms[r]["input_refs"]) for r in body_refs & calculation_refs
        if atoms[r].get("name") in {"difference", "change_rate"}
    )
    missing_edges = trend_edges - covered_edges
    unavailable_trends = missing_trend_edges(
        trends, current_queries or comparison_sources, atoms, covered_edges
    )
    if unavailable_trends or missing_edges:
        unanswered_objects.append("部分时点缺少可核实的相邻比较，尚不能判断完整走势。")
    missing_orders = [
        goal for goal in orders if not any(covers_order(goal, pair) for pair in delivered_orders)
    ]
    if missing_orders:
        unanswered_objects.append("尚未核实指定机构或时点孰高，不能据此判断高低或相等。")
    missing_inputs = {ref for edge in missing_edges for ref in edge}
    # 不同运行可能使用相同的 q1 表达不同子问；按原始问题去重。
    origins = coverage_current or coverage_sources
    requirements: dict[str, dict] = {}
    for source in origins if filter_sources else origins[:1]:
        for item in source["plan"]["requirements"]:
            requirements.setdefault(item["question"], item)
    missing = missing_observations(
        request.required_observations, body_refs, metrics, org_names, origins, ranked_facts,
        direction_only=visible_refs - visible_numbers,
    )
    if missing:
        missing_labels = sorted(set().union(*missing.values()))
        unanswered_objects.append("正文尚未覆盖" + "、".join(missing_labels) + "。")
    for requirement in requirements.values():
        # 各批次的q1可以指不同问题；只按完整问题关联后续取证，不凭编号并入。
        codes, related_atoms, requirement_orgs = set(), set(), set()
        for source in origins:
            ids = {
                item["id"]
                for item in source["plan"]["requirements"]
                if item["question"] == requirement["question"]
            }
            if ids:
                requirement_orgs.update(source["org_codes"])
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
            and not request.fallback
        ):
            raise ApplicationError(
                "ANALYSIS_REPORT_PROSE_COVERAGE",
                f"报告遗漏原始子问题：{requirement['question']}。请在正文开篇或展开段落中回应，并引用实际证据；不要求每个子问题单独成章。",
                status_code=422,
            )
        delivered = related_atoms.intersection(body_refs)
        missing_series = any(code in codes and org in requirement_orgs
                             for code, org, _, _ in unavailable_trends)
        unanswered_order = any(
            goal.metric_code in codes and requirement_orgs.intersection(goal.org_codes)
            for goal in missing_orders
        )
        answered = bool(delivered) and not (unanswered_order or missing_series)
        if missing and (
            len(requirements) == 1 or codes.intersection(missing) or missing.keys() - metrics.keys()
        ):
            answered = False
        if (answered and user_display and not (filter_sources or reuse_view)
                and not request.required_observations and len(requirements) == 1):
            # 旧端只有已确认的机构范围，不能根据原问中的名称子串擅自新增指标。
            requested = requirement_orgs.intersection(org_names, request.requested_org_codes)
            displayed = {atoms[ref].get("org_code") for ref in delivered if ref in atoms}
            if absent := requested - displayed:
                answered = False
                missing_labels = sorted(org_names[org] for org in absent)
                unanswered_objects.append("正文尚未覆盖" + "、".join(missing_labels) + "。")
        explanation_ids = [
            index for index in sorted(delivered_interpretations)
            if interpretations[index].purpose == "observation"
            and related_atoms.intersection(interpretations[index].evidence_refs)
            and not missing_inputs.intersection(interpretations[index].evidence_refs)
        ]
        # 已经绑定调查主项时，其他步骤独立回答的取值子问不承担解释义务。
        requested_parents = related_atoms.intersection(request.attribution_refs)
        needs_explanation = diagnostic and (
            not request.attribution_refs or bool(requested_parents) or len(requirements) == 1
        )
        has_explanation = bool(requested_parents and requested_parents <= verified_parents)
        requirement_coverage.append(
            {
                "id": requirement["id"],
                "question": requirement["question"],
                "status": "covered"
                if answered
                and not related_atoms.intersection(missing_inputs)
                and not (needs_explanation and not has_explanation)
                else "pending"
                if requirement.get("deferred_reason") and not related_atoms
                else "gap"
                if not related_atoms
                else "facts_only",
                "sections": titles,
                **({"interpretation_indices": explanation_ids} if explanation_ids else {}),
            }
        )
    rows = report_rows(filter_views if filter_views is not None else sources,
                       presentations, rankings_by_fact)
    unscaled_differences = {
        atom["metric_code"] for ref, atom in atoms.items()
        if atom.get("metric_code") in unconfirmed_codes
        and (comparison := comparison_fact(ref)) and comparison[1] == "difference"
    }
    gaps = list(
        dict.fromkeys(
            cleaned
            for item in [
                *comparison_gaps(coverage_sources, summary_refs),
                *unanswered_objects,
                *request.planning_gaps,
                *companion_gaps,
                *([table_notice] if omitted_tables and not scoped_answer else []),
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
    limitations = list(dict.fromkeys(
        note for source in coverage_sources
        for note in (
            (note for metric in source["metric_descriptors"]
             for note in catalog_limits.get(metric["binding_ref"], []))
            if source.get("execution_mode") == "inquiry" else source["limitations"]
        )
    ))
    defaults = list(
        dict.fromkeys(item for source in sources for item in source["defaults_applied"])
    )
    sections = [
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
        cited_refs = summary_refs | {
            ref for section in sections for ref in section["evidence_refs"]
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
    scope = (
        f"{len(report_orgs)}家机构" if len(report_orgs) > 5
        else "、".join(_organization_labels(report_orgs).values())
    )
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
    trend_window = shared_trend_window(sources)
    if trend_window:
        first_day, last_day, months = trend_window
        scope += f" · 查询期间：{first_day}至{last_day}（{months}个自然月）"
        scope += f" · 实际数据日期：{date_text}"
    elif any(source.get("trend_windows") for source in sources):
        # 不同窗口的实际点不能共用一个截止日，更不能把整列月份说成最新值。
        windows = dict.fromkeys(
            f"{metrics[item['metric_code']]['name']} {item['start']}至{item['end']}"
            for source in sources for item in source.get("trend_windows", [])
            if item["metric_code"] in metrics
        )
        if windows:
            scope += " · 分项查询期间：" + "、".join(windows)
        scope += f" · 实际数据日期：{date_text}"
    elif len(requested_periods) > 1 and not separate_snapshots:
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
    ranking_targets = [
        {"position": step["position"], "top_n": step["top_n"],
         "data": "available" if source["actual_dates"] else "empty"}
        for source in sources
        for step in source["plan"]["steps"] if step["method"] == "ranking"
        and step.get("position") in {"top", "bottom"} and step.get("top_n")
    ]
    if not rows and ranking_targets:
        # 空榜也保留实际查询的方向和上限。它们描述请求范围，不能作为名次证据。
        targets = dict.fromkeys(
            ("前" if target["position"] == "top" else "后") + str(target["top_n"]) + "名"
            for target in ranking_targets
        )
        scope += " · 排名范围：" + "、".join(targets)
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
    visible_gaps = gaps
    if repaired:
        replaced = set(repaired["replaced_gaps"])
        visible_gaps = [gap for gap in gaps if gap not in replaced] + repaired["coverage"]
    if not execution_uncertain and (
        empty_inquiry or not filter_sources and all(
            source.get("execution_mode") == "inquiry"
            and not any(
                atom.get("type") in {"fact", "calculation"} for atom in source["evidence_items"]
            )
            for source in sources
        )
    ):
        # 无数值的问数由已核验正文解释，覆盖计数留在回执中；部分有值的缺口仍照常披露。
        visible_gaps = [gap for gap in visible_gaps if gap in request.planning_gaps]
    missing_gaps = grouped_report_gaps(
        coverage_sources, [gap for gap in visible_gaps if gap not in visible_body],
        filter_count_only=count_only,
        ranking_focus=(request.requested_org_codes[0]
                       if len(request.requested_org_codes) == 1 else None),
    )
    if period_notice:
        limitations.append(period_notice)
        if period_notice not in visible_body:
            # 仅限定报表日原值的适用范围，不能把已答全的问题列成用户的待办。
            summary = "\n\n".join(filter(None, [summary, period_notice]))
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
                if section_index is None:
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
        not lineage and (not request.attribution_refs or observations_only)
        and diagnostic
        and request.lineage_ref
        and validate_draft
        and not request.sections
        and any(request.lineage_ref in item.get("displayed_refs", item["evidence_refs"])
                for item in body_evidence)
    ):
        inquiries = [source for source in sources if source.get("execution_mode") == "inquiry"]
        lineage = build_report_lineage(
            semantics, [source for source in inquiries if reuse_view or
                        source["run_ref"] not in context_refs],
            request.lineage_ref,
            reference_sources=[source for source in inquiries if source["run_ref"] in context_refs
                               and not reuse_view], presentations=presentations,
            include_same_scope_children=bool(drill_facts),
        )
    if lineage:
        anchor = next((item for item in body_evidence
                       if item.get("attribution_parent_ref") == request.lineage_ref), None)
        if not anchor and observations_only:
            # 首段可只说明方向，图优先跟在实际展示主项金额的段落或表格后。
            anchor = next(
                (item for item in body_evidence
                 if request.lineage_ref in item.get("chart_refs", item["evidence_refs"])), None
            )
        if not anchor:
            anchor = next((item for item in body_evidence
                           if request.lineage_ref in item.get(
                               "displayed_refs", item["evidence_refs"]
                           )), None)
        if anchor:
            lineage = {**lineage, "placement": {"after_paragraph": anchor["paragraph"]}}
    answer = "\n\n".join(
        [
            scope,
            # 内部口径与来源保留在回执中，公共正文仅交付业务内容与实际范围。
            summary,
            *[f"**{item['title']}**\n\n{item['text']}" for item in sections],
        ]
    )
    proposed_checks: list[dict] = []
    for i in sorted(investigations):
        if investigations[i] not in proposed_checks:
            proposed_checks.append(investigations[i])
    data_statuses = {source.get("data_availability", {}).get("status") for source in coverage_sources}
    # 一次计算可能同时签发差额与增幅。回读时复核整张回执，最终只保留已交付的运算。
    if request.calculation_refs and validate_draft:
        published = {ref for part in [*body_evidence, *sections] for ref in part["evidence_refs"]}
        for ref in atoms.keys() - original_refs - published:
            if atoms[ref].get("name") in {"difference", "change_rate"}:
                del atoms[ref]
                presentations.pop(ref, None)
    result = {
        "kind": "business_report",
        "status": "succeeded",
        "delivery": "business_evidence_v1",
        "answer_policy": "verified_report_v1",
        "analysis_protocol": "general-analysis-v1",
        "query_execution": query_execution,
        "data_availability": {
            "status": "partial" if rows and data_statuses.intersection(EMPTY_DATA_STATUSES | {"partial"})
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
        "partial_analysis": bool(request.fallback and current and context_refs)
        or delivery_recovery_incomplete
        or bool(unanswered_objects)
        # 旧协议或专题报告没有逐项目标，不能仅凭正文保住一项数值宣告完整。
        or (not scoped_answer and bool(omitted_values or unbound_paragraphs or interpretation_issues))
        or execution_uncertain
        or bool(companion_gaps)
        or bool(omitted_tables and not scoped_answer)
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
        or any(item["status"] != "covered" for item in requirement_coverage),
        "narrative_repaired": bool(repaired or omitted_tables or omitted_values or revision_notes or unbound_paragraphs),
        **({
            "missing_comparison_count": (
                len(missing_edges) + len(missing_orders) + len(unavailable_trends)
            ),
            "comparison_repairs": repairable_comparisons(
                atoms, pair_measures, missing_orders, missing_edges, unavailable_trends
            ),
        } if missing_edges or missing_orders or unavailable_trends else {}),
        "claim_verification": "bound_v1",
        **({"unbound_paragraphs": sorted(unbound_paragraphs)} if unbound_paragraphs else {}),
        **({"paragraph_feedback": paragraph_feedback} if paragraph_feedback else {}),
        **({"comparison_feedback": comparison_feedback} if comparison_feedback else {}),
        **({"followup_feedback": followup_feedback} if followup_feedback else {}),
        **({"invalid_interpretations": sorted(interpretation_issues),
            "interpretation_issues": {str(i): code for i, code in interpretation_issues.items()}}
           if interpretation_issues else {}),
        "run_refs": [source["run_ref"] for source in coverage_sources],
        "evidence_view": {"kind": "focused_reuse",
                          "focus_refs": [ref for ref in request.focus_refs if ref in atoms]}
        if reuse_view
        else None,
        "org_codes": list(report_orgs),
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
            **({"investigations": proposed_checks} if proposed_checks else {}),
            **({"revision_notes": revision_notes} if revision_notes else {}),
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
