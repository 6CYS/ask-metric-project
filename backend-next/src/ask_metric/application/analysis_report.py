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
    empty_inquiry_narrative,
    grouped_report_gaps,
    missing_observations,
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
    RANK_COUNT_FIELDS,
    RANK_NOTE,
    RATE_WRAPPER,
    REFERENCE_FIRST,
    REFERENCE_MODES,
    REFERENCE_TOKEN,
    ModelInterpretation,
    bind_comparison_values,
    check_coordinates,
    checked_interpretations,
    numeric_text_supported,
    comparison_column,
    comparison_origins,
    revision,
    same_direction,
    sample_size,
    unbound_quantity,
    unverified_measurement_period,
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
    comparison_direction,
    comparison_groups,
    comparison_label,
)
from ask_metric.core.errors import ApplicationError
from ask_metric.domain.metric_value_semantics import (
    is_raw_amount_base,
    is_raw_amount_difference,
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
    document_kind: Literal["report"] | None = None


class AnalysisReportRequest(BaseModel):
    model_config = ConfigDict(extra="forbid")
    run_refs: list[str] = Field(min_length=1, max_length=REPORT_SOURCE_LIMIT)
    context_run_refs: list[str] = Field(default_factory=list, max_length=REPORT_SOURCE_LIMIT)
    requested_org_codes: list[str] = Field(default_factory=list, max_length=MAX_ORG_CODES)
    required_observations: list[RequiredObservation] = Field(default_factory=list, max_length=300)
    focus_refs: list[str] = Field(default_factory=list)
    attribution_refs: list[str] = Field(default_factory=list, max_length=100)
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


def _check_table_value(atom, caption, row_orgs, issued_metrics, row_metrics, shown_unit, location):
    unit = re.search(r"[（(]\s*(亿元|万元|元)\s*[）)]$", caption)
    if unit and shown_unit in {"元", "万元", "亿元"} and unit[1] != shown_unit:
        raise ApplicationError(
            "ANALYSIS_REPORT_FORMAT",
            f"{location}请核对表头及说明中的金额单位，按实际展示单位标注或省略表头单位。",
            status_code=422,
        )
    metric_label = caption[:unit.start()].strip() if unit else caption
    # 竖排表仅在值列且指标列给出唯一正式名称时认领。别名、计算列和多指标对照不推断。
    if metric_label in {"数值", "指标值", "取值"} and len(row_metrics) == 1:
        metric_label = next(iter(row_metrics))
    if len(row_orgs) == 1 and metric_label in issued_metrics and atom.get("type") == "fact":
        if atom.get("org_name") not in row_orgs or atom.get("metric_name") != metric_label:
            raise ApplicationError(
                "ANALYSIS_REPORT_REFERENCE",
                f"{location}的机构和指标标签与取值引用不一致。请核对本行机构和对应指标。",
                status_code=422,
            )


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


def _latest_observations(
    sources: list[dict],
    metrics: dict,
    unconfirmed_refs: set[str],
    presentations: dict,
) -> list[dict]:
    """各自最新保留每个机构和指标，摘要条数只由调用方决定。"""
    latest_facts: dict[tuple[str, str], dict] = {}
    for source in sources:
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
            key = (atom["org_code"], atom["metric_code"])
            if key not in latest_facts or atom["date"] > latest_facts[key]["date"]:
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


def compose_analysis_report(service, actor, request: AnalysisReportRequest):
    selective_recovery = request.fallback and request.preserve_valid_conclusions
    validate_draft = not request.fallback or selective_recovery
    if request.preview and (request.fallback or request.sections):
        raise ApplicationError(
            "ANALYSIS_REPORT_FORMAT",
            "正文预览只接受原始正文，不执行报告恢复或章节交付。",
            status_code=422,
        )
    sources, current, context_refs = _report_sources(service, actor, request)
    comparison_sources = sources
    current_queries = current
    coverage_sources = None
    reuse_view = not current
    first = (current or sources)[0]
    focus_changed = False
    lost_focus = False
    if current and not request.preview and any("withdrawn_refs" in source for source in sources):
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
    atoms = validated_report_atoms(sources)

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
    if request.fallback or reuse_view:
        expanded_report_refs(atoms)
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
        selected = expanded_report_refs(atoms, request.focus_refs)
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
            if selected & history_refs and any(
                atom["type"] == "fact" and atom.get("value") is not None
                for source in current for atom in source["evidence_items"]
            ):
                history = [
                    source for source in focused_sources(sources, request.focus_refs)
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
    if reuse_view:
        sources = focused_sources(sources, request.focus_refs)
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

    value_refs = list(dict.fromkeys(request.value_refs))
    diagnostic = bool(request.presentation and request.presentation.profile == "diagnostic")
    # 已查科目再多也不能改变任务。只有明确的诊断任务使用观察值重建归因边界。
    direct_observation = not (request.sections or request.calculation_refs or filter_sources) and all(
        not source.get("topic_execution") and not source["plan"].get("inquiry")
        and source["plan"]["steps"] and all(step["method"] == "observe" for step in source["plan"]["steps"])
        for source in (coverage_sources or sources)
    )
    # 恢复用已核验的焦点配置取值格式，草稿的坏引用由各段分别处理。
    chosen = list(dict.fromkeys(request.focus_refs if request.fallback else prose_refs(request.summary)))
    if diagnostic and direct_observation and not value_refs:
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
    observation_methods = {"observe", "trend"} if concise_observations else {"observe"}
    compact_observations = (
        (concise_observations or (compact_fallback and not request.concise_incomplete))
        and all(
            step["method"] in observation_methods
            for source in sources
            for step in source["plan"]["steps"]
        )
        and not any(atom["type"] == "calculation" for atom in atoms.values())
    )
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
    if any(set(atom.get("input_fact_refs", [])) - fact_ids for atom in atoms.values()):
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
            ranked_facts[atom["ref"]] = fact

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

    amount_results = {
        ref: atom for ref, atom in atoms.items()
        if atom["type"] == "calculation"
        and atom.get("name") in {"amount_ratio", "amount_difference", "reconcile"}
    }

    def fact_projection(displays, *, compact=False, omit_scope=False, preceding_day=None):
        """只从被选中的事实与判断生成表述，不从不可见来源引用推导原因。"""
        parts = []
        if compact and len(org_names) > 1 and set(displays.values()) == {"change"}:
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
        for ref, mode in displays.items():
            atom = atoms[ref]
            metric = metrics.get(atom.get("metric_code"), {})
            period = comparison_fact(ref)
            previous_base, preceding_base = preceding_base, None
            day = atom.get("date")
            scope = f"截至{day}，" if day and len(source_dates) > 1 and day != preceding_day else ""
            if mode != "cite":
                preceding_day = day
            scope += atom.get("org_name") or org_names.get(atom.get("org_code"), "")
            scope += "的" if scope and not scope.endswith("，") else ""
            coordinate = (atom.get("org_code"), day) if compact and atom["type"] == "fact" else None
            if omit_scope or coordinate and coordinate == preceding_org:
                scope = ""
            preceding_org = coordinate
            if mode in {"direction", "finding"} and (not known_direction(ref) or mode == "direction" and not period):
                if validate_draft:
                    raise ApplicationError("ANALYSIS_REPORT_NUMBER", "该引用缺少可核验方向的正式比较口径。",
                                           status_code=422)
                part = scope + (metric.get("name") or "所选指标") + "缺少可核验方向的正式比较口径。{{" + ref + "|cite}}"
            elif mode == "finding":
                org = org_names.get(atom.get("org_code"), "") if len(org_names) > 1 else ""
                part = (org + "：" if org else "") + "{{" + ref + "}}"
            elif mode == "direction":
                part = scope + comparison_label(metric) + PERIODS[period[0]] + "{{" + ref + "|direction}}。"
            elif ref in amount_results:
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
                    if previous_base == base:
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
            if part not in parts:
                parts.append(part)
        return "".join(parts)

    def body_record(index, evidence, text, *, projected=False):
        record: BodyEvidence = {"paragraph": index, "evidence_refs": sorted(evidence)}
        displays, _ = reference_displays(text)
        if projected or any(mode in {"cite", "direction", "finding"} for mode in displays.values()):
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
                reject_number("该排名缺少可核验的同日金额比较集合，不能计算分布统计量或相应差额")
            return display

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

        # 正式名次按机构和统计日对齐；榜单名次须匹配该行事实，不能只看全榜比较依据。
        for pair in RANK_NOTE.finditer(text):
            fact_ref, rank_ref = pair["ref"], pair["rank"]
            fact, rank_atom = atoms[fact_ref], atoms[rank_ref]
            if fact["type"] != "fact" or presentations.get(rank_ref, {}).get("kind") != "ranking":
                continue
            if rank_atom["type"] == "fact":
                if any(rank_atom[key] != fact[key] for key in ("org_code", "date")):
                    reject_number("括号内正式名次与前一项数值的机构或统计日不一致")
            elif not any(r["ref"] == rank_ref for r in rankings_by_fact.get(fact_ref, [])):
                reject_number("括号内名次与前一项数值不属于同一条排名，请按该行的事实引用选择对应名次")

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
            row_metrics = {
                value for column, value in zip(header, cell_texts, strict=True)
                if plain_cell(column[0]) in {"指标", "指标名称"} and value in issued_metrics
            }
            for index, column in enumerate(header):
                cell = cells[index][0]
                caption = plain_cell(column[0])
                # 横排表的列标题与纵排表的行标题都绑定到本格。名次只认获排名的原值，
                # 不能把同一比较集合中的另一家机构当成本行的机构。
                heading = re.sub(
                    r"[（(]\s*(?:亿元|万元|元|%|％|百分点)\s*[）)]$", "", caption
                ).strip()
                column_day = _table_date(heading)
                # 表头是列坐标，比较基期和量纲相互独立，均须与本格引用一致。
                column_period, column_role = comparison_column(heading)
                for ref in cell_references[index]:
                    subject = ranked_facts.get(ref, atoms[ref])
                    period = comparison_fact(ref)
                    if rate := rate_period(ref):
                        period = (rate, "rate")
                    if subject.get("type") == "calculation":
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
                    if subject.get("type") != "fact":
                        continue
                    metric = metrics[subject["metric_code"]]
                    # 变动列属于基础指标族，普通值列仍须精确匹配正式指标。
                    row_names = {subject.get("metric_name")}
                    if column_period and period:
                        row_names.add(metric.get("base_name"))
                        origin = metric.get("base_metric_code") or metric.get(
                            "source_amount_base_code"
                        )
                        if origin in metrics:
                            row_names.add(metrics[origin]["name"])
                    if ((heading in issued_orgs and subject.get("org_name") != heading)
                            or (len(row_metrics) == 1 and row_names.isdisjoint(row_metrics))
                            or (heading in issued_metrics and subject.get("metric_name") != heading)
                            or (len(row_orgs) == 1 and subject.get("org_name") not in row_orgs)
                            or (column_day and not _table_dates_match(
                                [column_day], [{subject["date"]}]
                            ))):
                        raise ApplicationError(
                            "ANALYSIS_REPORT_REFERENCE",
                            f"{location}第{index + 1}列的机构或统计日与所引事实不一致。",
                            status_code=422,
                        )
                direct = REFERENCE_TOKEN.fullmatch(plain_cell(cell))
                if direct and direct[1] in atoms and direct[2] in (
                    None, "signed", "change", "direction"
                ):
                    _check_table_value(
                        atoms[direct[1]], caption, row_orgs, issued_metrics, row_metrics,
                        presentations.get(direct[1], {}).get("unit"), location,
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
                    elif cell_quantity := parse_quantity(number_match[0]):
                        _check_table_value(
                            matching[0], caption, row_orgs, issued_metrics, row_metrics,
                            cell_quantity.unit, location,
                        )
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
            if mode == "|cite":
                return ""
            atom = atoms[match[1]]
            field = mode[1:] if mode else None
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
        cursor = 0
        for match in re.finditer(r"\{\{([^{}|]+)(\|(?:" + REFERENCE_MODES + r"))?\}\}", value_text):
            fragments.append(value_text[cursor:match.start()])
            displayed_value = display_reference(match)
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
                    unit = "万元"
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
                        and (derived_percent and suffix["unit"] == "倍" or re.match(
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
                            status_code=422,
                        )
        fragments.append(value_text[cursor:])
        if used_refs is not None:
            # 在最终展示文本上登记交付身份，展开上游引用仅用于验证依赖。
            visible_refs.update(literal_refs)
            for token in REFERENCE_TOKEN.finditer(value_text):
                ref, mode = token[1], token[2]
                if ref in ranked_facts and mode is not None:
                    continue
                if mode != "cite" or citation_has_value(value_text, token):
                    visible_refs.add(ref)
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
    companion_gaps: list[str] = []
    delivery_recovery_incomplete = False
    topic_report = (request.presentation is not None
                    and request.presentation.document_kind == "report" and validate_draft
                    and REPORT_HEADING.match(request.summary.lstrip()) is not None)

    def projected_opening(default_topic: str) -> list[str]:
        # 事实重建会去除未经证实的断言，标题同样只使用正式指标名称或中性的主题名。
        if not topic_report or empty_inquiry:
            return []
        names = {m.get("base_name") or m["name"] for source in sources
                 for m in source["metric_descriptors"]}
        topic = next(iter(names)) if len(names) == 1 else default_topic
        body_evidence.append({"paragraph": 1, "evidence_refs": []})
        return [f"# {topic}分析报告"]

    def append_factual_paragraphs(body: list[str], items: list[NarrativeParagraph]) -> None:
        for item in items:
            validate_references(item["text"], item["evidence_refs"])
            for paragraph in re.split(r"\n\s*\n", item["text"]):
                if paragraph.strip():
                    used: set[str] = set()
                    body.append(render(paragraph, used_refs=used, change_target=(None, len(body))))
                    summary_refs.update(used)
                    body_evidence.append(body_record(len(body), used, paragraph))

    revision_notes: list[dict[str, str]] = []
    omitted_values = False
    omitted_coordinates: list[ApplicationError] = []
    unverified_period = user_display and any(map(unverified_measurement_period, metrics.values()))
    sample = sample_size(current) if user_display and "家" in request.summary else None

    def comparable_observations(displays):
        # 横向对比只改变机构，纵向对比只改变日期。各期取值顺序以正文引用为准。
        if len(displays) < 2 or any(
            mode not in {None, "signed"} or comparison_fact(ref)
            or not magnitude_encoding_confirmed(ref) for ref, mode in displays.items()
        ):
            return []
        facts = [atoms[ref] for ref in displays]
        first = facts[0]
        if not first.get("unit") or any(
            f["type"] != "fact" or f.get("value") is None or not f.get("date")
            or any(first.get(k) != f.get(k) for k in ("metric_code", "unit", "value_encoding"))
            for f in facts
        ):
            return []
        if len({f["org_code"] for f in facts}) > 1:
            return facts if len(facts) == 2 and first["date"] == facts[1]["date"] else []
        dates = [f["date"] for f in facts]
        return facts if dates == sorted(set(dates)) else []

    selected_orgs = {atoms[r]["org_code"] for r in chosen
                     if r in atoms and atoms[r]["type"] == "fact"}
    peer_amounts = bool(
        user_display and not diagnostic and len(selected_orgs) == 2 and not request.calculation_refs
        and all(presentations.get(r, {}).get("verified_amount") for r in chosen)
        and any(comparison_fact(r) for r in chosen)
    )
    table_values: set[str] = set()
    amount_context: set[str] = set()
    calculation_comments: list[str] = []

    def calculation_evidence(refs):
        results = amount_results.keys() & refs if user_display else set()
        return expanded_report_refs(atoms, results) if results else set()

    def draft_text(text, previous_scope=None):
        nonlocal amount_context, omitted_values
        # 表格由 render 按单元格校验；同段落内的前后正文仍按句处理。
        rows = list(report_table_rows(text))
        if rows:
            blocks = []
            offset = 0
            for header, cells in rows:
                start = text.rfind("\n", 0, header[0][1]) + 1
                if start >= offset:
                    if start > offset:
                        blocks.append(draft_text(text[offset:start])[0].strip())
                    first = start
                    blocks.append("")
                offset = text.find("\n", cells[0][1])
                offset = len(text) if offset < 0 else offset + 1
                blocks[-1] = text[first:offset].rstrip("\n")
                table_refs = set(prose_refs(blocks[-1]))
                table_values.update(table_refs)
                amount_context = calculation_evidence(table_refs)
            if offset < len(text):
                blocks.append(draft_text(text[offset:])[0].strip())
            return "\n".join(block for block in blocks if block), None
        rendered = []
        previous_projection = None
        preceding_day = None
        for statement in re.split(r"(?<=[。！？；\n])(?!\s*\{\{[^{}]+\|cite\}\})", text):
            if not statement:
                continue
            try:
                check_coordinates(statement, atoms, metrics, issued_orgs, prose_labels)
            except ApplicationError as error:
                if not user_display or not validate_draft:
                    raise
                omitted_values = True
                omitted_coordinates.append(error)
                revision(revision_notes, statement, "", "本句机构、指标、期间或方向与签发来源不符")
                previous_projection = previous_scope = preceding_day = None
                continue
            displays, project = reference_displays(statement)
            if (amount_context and statement.strip() and displays.keys() <= amount_context
                    and all(mode == "cite" for mode in displays.values())):
                # 计算值不能为附加说明背书。保留完整、不带额外数值的原文交给同一次模型核对。
                comment = REFERENCE_TOKEN.sub("", statement).strip()
                if (comment and not request.preview and numeric_text_supported(comment, set())
                        and comment not in calculation_comments):
                    calculation_comments.append(comment)
                else:
                    revision(revision_notes, statement, "", "计算结果不能支持未另引依据的结论")
                    omitted_values = True
                previous_projection = previous_scope = preceding_day = None
                continue
            if displays:
                amount_context = calculation_evidence(displays.keys())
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
            if peer_amounts and table_values and displays and displays.keys() <= table_values:
                # 只去掉表格已完整呈现的纯报数句，保留任何解释及不同展示方式。
                rest = REFERENCE_TOKEN.sub("", statement)
                for label in sorted(issued_orgs | prose_labels, key=len, reverse=True):
                    rest = rest.replace(label, "")
                if not rest.strip("，。、；, \n"):
                    continue
            observations = comparable_observations(displays) if user_display else []
            unbound = user_display and unbound_quantity(statement, matches_cited_value, sample)
            if unbound and observations and not unscaled_draft_refs:
                # 无引用的量值插句不能抹去两侧可独立核实的时点；跨机构比较用原值重述。
                end = statement[-1] if statement[-1] in "。；！？\n" else ""
                parts = statement.removesuffix(end).split("，")
                invalid = [unbound_quantity(part, matches_cited_value, sample) for part in parts]
                if any(invalid) and not any(
                    bad and REFERENCE_TOKEN.search(part)
                    for bad, part in zip(invalid, parts, strict=True)
                ):
                    start = invalid.index(True)
                    corrected = "，".join(
                        part for i, part in enumerate(parts)
                        if i < start or REFERENCE_TOKEN.search(part)
                    )
                    corrected += end
                    revision(revision_notes, statement, corrected, "仅保留可核实的原值比较")
                    omitted_values = True
                    statement = corrected
                    unbound = False
            if unbound and displays and not unscaled_draft_refs:
                # 独立的尾句可能是未经计算的倍数或手写的重复值，不影响前面已经核验的业务对照。
                head, separator, tail = statement.rpartition("，")
                if (separator and not REFERENCE_TOKEN.search(tail)
                        and not unbound_quantity(head, matches_cited_value, sample)):
                    end = statement[-1] if statement[-1] in "。；！？\n" else ""
                    # 仅当尾句复述同一已签发的取值时才算去重，未经计算的倍数等仍计作部分交付。
                    literals = re.findall(QUANTITY_PATTERN, tail)
                    if len(displays) != 1 or len(literals) != 1 or not matches_cited_value(
                        literals[0], next(iter(displays))
                    ):
                        omitted_values = True
                    # 同一对机构的手写差额和高低关系一起核对，不能保留与原值相反的前半句。
                    if (len(displays) == 2 and all(atoms[r]["type"] == "fact" for r in displays)
                            and len({atoms[r]["org_code"] for r in displays}) == 2):
                        head = fact_projection(displays, compact=True).removesuffix("。")
                    corrected = head + end
                    revision(
                        revision_notes, statement, corrected, "移除未绑定计算或重复的手写量值"
                    )
                    statement = corrected
                    unbound = False
            if unbound and unscaled_draft_refs:
                raise ApplicationError(
                    "ANALYSIS_REPORT_NUMBER", "比例口径尚未核实，请保留已确认的方向。",
                    status_code=422,
                )
            if unbound:
                # 只保留本句能按正式来源独立表述的事实。不借用别段的同值、同单位数字。
                omitted_values = True
                project = True
            elif not displays:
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
            days = {atoms[ref].get("date") for ref in displays}
            last_day = next(iter(days)) if len(days) == 1 else None
            # 连续两句若被核验投影成完全相同的引用与展示方式，只交付一次。
            # 保留自由表述、期间不同、引用不同或切换展示方式的句子。
            if project and not unbound and displays == previous_projection:
                continue
            previous_projection = displays if project else None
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
                displays, compact=compact, preceding_day=preceding_day,
                omit_scope=bool(scope and all(scope) and scope == previous_scope),
            )
            preceding_day = last_day
            revision(revision_notes, statement, projected,
                     "手写数值缺少匹配的查询或计算依据"
                     if unbound else "按正式比较口径核对方向和幅度")
            rendered.append(projected)
            previous_scope = scope
        return "".join(rendered), previous_scope

    reconciliations = {
        ref: atom for ref, atom in atoms.items()
        if ref not in original_refs and atom.get("name") == "reconcile"
    }
    observations_only = bool(
        diagnostic and not (request.sections or filter_sources or value_refs)
        and (not request.calculation_refs or set(atoms) - original_refs == reconciliations.keys())
        and any(atoms[ref]["type"] == "fact" or atoms[ref].get("judgment_kind") in direction_kinds
                for ref in chosen)
        and all(ref in reconciliations or atoms[ref]["type"] == "gap"
                or atoms[ref].get("judgment_kind") in direction_kinds
                or atoms[ref]["type"] == "fact" and atoms[ref].get("value") is not None for ref in chosen)
    )
    diagnosis_limit = "仅凭这些指标变化，无法确认具体原因，还需结合同期业务明细核实。"
    def append_diagnosis_note(paragraphs, text, refs):
        paragraphs.append(text)
        body_evidence.append({"paragraph": len(paragraphs), "evidence_refs": sorted(refs), "chart_refs": []})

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
    note_operands: dict[str, list[str]] = {}
    interpretations: dict[int, ModelInterpretation] = {}
    interpretation_issues: dict[int, str] = {}
    comparison_feedback: dict[str, dict[str, list[str]]] = {}
    calculation_refs: set[str] = set()
    pairs: set[frozenset[str]] = set()
    trend_edges: set[frozenset[str]] = set()
    trend_points: dict[str, dict] = {}
    model_diagnosis = diagnostic and request.interpretations is not None and not request.fallback
    if (validate_draft and not (request.preview or request.sections
            or has_fact_conflicts or empty_inquiry or strict_reference)):
        scoped_facts = {
            f["ref"] for source in sources
            if source.get("scope_id") == first.get("scope_id")
            and source.get("execution_turn_id") == first.get("execution_turn_id")
            for f in source["evidence_items"]
            if f["type"] == "fact" and f.get("value") is not None
            and magnitude_encoding_confirmed(f["ref"])
        }
        # 本次签发的比较回执已核对原始输入。正文只选差额时也允许解读直接引用它。
        comparisons = {
            ref for ref in set(atoms) - original_refs
            if atoms[ref]["type"] == "calculation"
            and atoms[ref].get("name") in {"difference", "change_rate"}
            and magnitude_encoding_confirmed(ref)
        }
        calculation_refs = set(amount_results) | comparisons
        available_links = set(chosen) & (scoped_facts | calculation_refs)
        # 解读可单列由表中两个原值算出的差额或变动率。最终仍核对两个输入均已展示。
        note_operands = {
            ref: atoms[ref]["input_refs"] for ref in comparisons - available_links
            if len(atoms[ref]["input_refs"]) == 2
            and set(atoms[ref]["input_refs"]) <= available_links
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
            for r in request.attribution_refs if r in scoped_facts
        } if diagnostic else set()
        requested_pairs = {
            frozenset(check.input_refs)
            for item in request.interpretations or [] for check in item.comparisons
        }
        # 无显式关系的独立说明也可引多项；仅检查它实际引用的坐标能否比较。
        requested_pairs.update(
            frozenset(pair) for note in request.interpretations or [] if not note.comparisons
            for pair in combinations(note.evidence_refs, 2)
        )
        for source in comparison_sources:
            trend_bindings = {
                binding for step in source["plan"]["steps"] if step["method"] == "trend"
                for binding in step["metric_refs"]
            }
            requested_trends = {
                metric["code"] for metric in source["metric_descriptors"]
                if metric.get("binding_ref") in trend_bindings
            }
            axis = {
                (a.get("org_code"), a.get("metric_code")) for a in source["evidence_items"]
                if a["ref"] in scoped_facts and a.get("metric_code") in requested_trends
            }
            # 历史聚焦能限制展示，不能把同一条已授权序列裁掉中间点后再作连续判断。
            trend_points.update({
                a["ref"]: a for a in source["evidence_items"] if a["type"] == "fact"
                and (a.get("org_code"), a.get("metric_code")) in axis
                and a["ref"] not in source.get("withdrawn_refs", [])
            })
            for pair in comparison_groups(source, requested=requested_pairs):
                edge = frozenset(pair["input_refs"])
                if edge <= scoped_facts:
                    pairs.add(edge)
                if pair["kind"] == "adjacent_values" and edge <= trend_points.keys():
                    trend_edges.add(edge)
        interpretations, interpretation_issues, comparison_feedback = checked_interpretations(
            request.interpretations or [], atoms, metrics, presentations,
            available_links=available_links, scoped_facts=scoped_facts,
            comparison_parents=comparison_parents, diagnostic=diagnostic,
            calculation_refs=calculation_refs, attribution_scope=attribution_scope,
            pairs=pairs, revision_notes=revision_notes,
        )
    interpretation_refs = {ref for item in interpretations.values() for ref in item.evidence_refs}

    drill_facts = None
    comparison_facts: list[dict] = []
    # 模型中断时只对照本轮已核实的分项，不从历史或中断的草稿猜测分析目标。
    partial_drill: list[NarrativeParagraph] = []
    interrupted_drill = (
        concise_observations and compact_observations and direct_observation
        # 生产快照以本轮 scope_id 绑定。历史 Agent 的附加轮次字段有值时仍须一致。
        and first.get("scope_id")
        and not (context_refs or empty_inquiry or strict_reference
                 or request.focus_refs or request.summary or request.planning_gaps)
        and all(s.get("execution_turn_id") == first.get("execution_turn_id")
                and not s.get("inquiry_scope_role") for s in sources)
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
    model_observations = model_diagnosis and observation_diagnosis
    missing_interpretation = False
    if (observations_only or drill_facts or model_observations) and not (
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
            comparison_facts=comparison_facts, interpretation_refs=interpretation_refs,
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

    def append_change_proof(paragraphs, evidence):
        """只有双期原值核对通过才显示占比，图表关闭也可核验分母与符号。"""
        graph = evidence.graph
        refs = list(evidence.changes.values())
        if evidence.reconciliation:
            append_diagnosis_note(paragraphs, evidence.reconciliation, refs)
            return
        shares = [node for node in graph["children"] if "contribution_pct" in node]
        if shares:
            title = graph["parent"]["metric_name"].replace("|", "｜").replace("\n", " ")
            rows = [f'| 分项 | 占{title}{graph["comparison"]}净变动额的比例 |', "|---|---:|"]
            for node in shares:
                name = node["metric_name"].replace("|", "｜").replace("\n", " ")
                rows.append(f'| {name} | {node["contribution_pct"]}% |')
            append_diagnosis_note(paragraphs, "\n".join(rows), refs)
    # 从事实重建的预览每次返回完整正文；只有逐段核验的普通正文允许追加。
    requires_full_summary = True
    if selective_recovery and strict_reference and not empty_inquiry:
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
    elif filter_sources and not empty_inquiry:
        paragraphs = projected_opening("指标筛选")
        sections = []
        filter_views = []
        included_filter_coordinates: set[tuple[str, str, str]] = set()
        ranking_filter_refs: set[str] = set()
        for source in filter_sources:
            detail, rows = filter_narrative(source, presentations)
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
        for text in [request.summary, *(s.text for s in request.sections)]:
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
            missing_interpretation = bool(
                model_diagnosis and not request.interpretations and not request.preview
                and not (has_fact_conflicts or execution_uncertain or strict_reference)
                and any(item["text"].startswith("|") for item in items)
            )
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
        if request.attribution_refs and validate_draft and not request.preview:
            for ref in dict.fromkeys(request.attribution_refs):
                if ref not in summary_refs:
                    continue
                proof = report_lineage_evidence(
                    semantics,
                    current,
                    ref,
                    reference_sources=[s for s in sources if s["run_ref"] in context_refs],
                    presentations=presentations,
                    include_same_scope_children=bool(drill_facts),
                )
                if proof and set(proof.changes.values()) <= summary_refs:
                    append_change_proof(paragraphs, proof)
                    attributed_graphs[ref] = proof.graph
        revision(
            revision_notes, tokens, " ".join(paragraphs),
            "按统计日和比较基期核实变动，未签发经营成因",
        )
        if not request.preview and not interpretations:
            delivery_recovery_incomplete = True
            append_diagnosis_note(paragraphs, diagnosis_limit, diagnosis_refs)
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
        if not request.preview and observation_diagnosis and not interpretations:
            delivery_recovery_incomplete = True
            append_diagnosis_note(paragraphs, diagnosis_limit, covered_changes or value_refs)
            if request.summary:
                revision(revision_notes, request.summary, " ".join(paragraphs),
                         "按同口径分项核验比较，未签发经营成因")
        summary, sections = "\n\n".join(paragraphs), []
    elif (
        (compact_observations or strict_reference)
        and not empty_inquiry
        and not selective_recovery
    ):
        # 共同统计日未确认时列出各自最新值，只有简短收尾限制摘要条数。
        groups: dict[tuple[str, str], list[str]] = {}
        observations = _latest_observations(
            current or sources, metrics, unconfirmed_refs, presentations
        )
        labels = _organization_labels({
            code: name for source in current or sources
            for code, name in zip(source["org_codes"], source["org_names"], strict=True)
        })
        if not strict_reference:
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
        requires_full_summary = unverified_period or bool(amount_results.keys() & set(draft_refs))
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

        def validate_render(
            text, references=None, location="主要判断", used_refs=None, *,
            recover_table=False, change_target=None,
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
                return render(text, references, location, used_refs, change_target=change_target)
            except ApplicationError as error:
                if recover_table and error.details == {"reason": "unbound_table"}:
                    rows = list(report_table_rows(text))
                    if rows and len(rows) + 2 == len(text.strip().splitlines()):
                        omitted_tables.append(error)
                        return table_notice
                failures.append(ApplicationError(
                    error.code, f"{location}：{error.message}",
                    status_code=error.status_code, details=error.details,
                ))
                return ""

        recover_table = not request.preview and all(
            source.get("execution_mode") == "inquiry" for source in sources
        )
        paragraphs = []
        draft_summary = request.summary
        if selective_recovery and topic_report:
            # 标题可与首段只有一个换行，恢复时统一使用已核实指标或中性标题。
            paragraphs = projected_opening("指标")
            draft_summary = draft_summary.lstrip().partition("\n")[2].lstrip("\r\n")
        previous_scope = None
        for paragraph_number, paragraph in enumerate(re.split(r"\n\s*\n", draft_summary), 1):
            if not paragraph.strip():
                continue
            failure_count = len(failures)
            paragraph_refs: set[str] = set()
            location = f"正文第{paragraph_number}段"
            try:
                if selective_recovery:
                    if not prose_refs(paragraph):
                        raise ApplicationError(
                            "ANALYSIS_REPORT_REFERENCE",
                            "该段结论未关联本轮已核实事实。",
                            status_code=422,
                        )
                    validate_references(paragraph)
                shaped, next_scope = draft_text(paragraph, previous_scope)
                rendered = validate_render(
                    shaped, location=location, used_refs=paragraph_refs,
                    recover_table=recover_table, change_target=(None, len(paragraphs)),
                )
            except ApplicationError as error:
                failures.append(ApplicationError(
                    error.code, f"{location}：{error.message}",
                    status_code=error.status_code, details=error.details,
                ))
                rendered, next_scope = "", None
            if selective_recovery and len(failures) > failure_count:
                dropped_claims += 1
                previous_scope = None
                continue
            if rendered:
                paragraphs.append(rendered)
                summary_refs.update(paragraph_refs)
                body_evidence.append(body_record(len(paragraphs), paragraph_refs, shaped,
                                                 projected=shaped != paragraph))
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
            section_location = f"章节第{section_number}项"
            try:
                if selective_recovery:
                    validate_references(section.title)
                    validate_references(section.text, section.evidence_refs)
                title = validate_render(section.title, location=f"{section_location}标题")
                text = validate_render(
                    draft_text(section.text)[0], section.evidence_refs,
                    location=section_location, used_refs=section_refs,
                    change_target=(len(sections), 0),
                )
            except ApplicationError as error:
                failures.append(ApplicationError(
                    error.code, f"{section_location}：{error.message}",
                    status_code=error.status_code, details=error.details,
                ))
                title, text = "", ""
            if selective_recovery and len(failures) > failure_count:
                dropped_claims += 1
                continue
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
            )
        if omitted_values and not (summary_refs or sections) and not selective_recovery:
            if omitted_coordinates:
                raise omitted_coordinates[0]
            raise ApplicationError(
                "ANALYSIS_REPORT_NUMBER", "正文量值缺少可核实的来源，请引用取数或计算结果。",
                status_code=422,
            )
        if selective_recovery and dropped_claims:
            reason_labels = {
                "ANALYSIS_REPORT_REFERENCE": "引用或其依赖事实无法核实",
                "ANALYSIS_REPORT_NUMBER": "数值、单位或比较依据与数据不符",
                "ANALYSIS_REPORT_FORMAT": "数值格式与正式口径不符",
            }
            issue_notes = []
            for failure in failures:
                location = failure.message.partition("：")[0]
                reason = reason_labels.get(failure.code, "未满足事实核验要求")
                note_item = f"{location}（{reason}）"
                if note_item not in issue_notes:
                    issue_notes.append(note_item)
            issue_text = "；".join(issue_notes[:5])
            if len(issue_notes) > 5:
                issue_text += f"；另有{len(issue_notes) - 5}项"
            note = (
                f"部分分析结论未通过事实核验，已省略：{issue_text}；"
                "其余已核实内容仍予保留。"
            )
            companion_gaps.append(note)
            delivery_recovery_incomplete = True
            if summary:
                summary = f"{summary}\n\n{note}"
                body_evidence.append({
                    "paragraph": len(summary.split("\n\n")), "evidence_refs": [],
                })
            else:
                summary = note
                body_evidence = [{"paragraph": 1, "evidence_refs": []}]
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
    delivered_interpretations: set[int] = set()
    if interpretations and not concise_incomplete:
        # 解释由模型撰写，既不按措辞改写，也不把解读引用计入事实覆盖。
        paragraphs = summary.split("\n\n") if summary else []
        # 解读先于证据表，标题仍在首段。图表定位只使用实际数值所在的段落。
        opening_size = int(bool(paragraphs and paragraphs[0].startswith("# ")))
        position = opening_size
        insight_marks: dict[tuple[int | None, int], list[tuple[str, str, str]]] = {}
        for index, insight in interpretations.items():
            text = insight.text.strip()
            required = {
                parent for ref in insight.evidence_refs
                for parent in note_operands.get(ref, [comparison_parents.get(ref, ref)])
            }
            if not required <= summary_refs:
                interpretation_issues[index] = "reference"
                revision(revision_notes, text, "", "解读所依赖的事实未在正文中交付")
                continue
            # 仅展开明确的数值引用。解读的标记与证据表的段号在插入完成后统一定位。
            if REFERENCE_TOKEN.search(text):
                try:
                    check_coordinates(text, atoms, metrics, issued_orgs, prose_labels)
                    text = render(text, change_target=(None, -index))
                except ApplicationError:
                    interpretation_issues[index] = "number"
                    revision(revision_notes, text, "", "解读引用的数值或坐标不符")
                    continue
                finally:
                    marks = change_anchors.pop((None, -index), None)
                if marks:
                    insight_marks[None, position] = marks
            # 每项解读对应一个段落身份，内部分行不得挤占下一项的证据序号。
            paragraphs.insert(
                position, "\n".join(line for line in text.splitlines() if line.strip())
            )
            delivered_interpretations.add(index)
            body_evidence.insert(position, {
                "paragraph": position + 1, "evidence_refs": insight.evidence_refs,
                "interpretation_index": index,
                "chart_refs": [],
            })
            position += 1
        for index, record in enumerate(body_evidence, 1):
            record["paragraph"] = index
        # 增减标记使用渲染前的零基段号，解读插入后与证据表一起平移。
        inserted = position - opening_size
        change_anchors = {
            (section, row + inserted if section is None and row >= opening_size else row): marks
            for (section, row), marks in change_anchors.items()
        }
        change_anchors.update(insight_marks)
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
        # 流式前缀共用来源、引用和结构化展示校验；全题覆盖与正式展示等正文完成后再处理。
        return {
            "kind": "analysis_report_preview",
            "status": "succeeded",
            "preview_text": summary,
            "requires_text_check": bool(validate_draft and (summary_refs or request.summary)),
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
    # 多对象说明可独立引用已签发的事实。说明不替代数值关系，也不随另一项错误一起失效。
    covered_edges = {
        frozenset(check.input_refs) for index in delivered_interpretations
        for check in interpretations[index].comparisons
    }
    covered_edges.update(
        frozenset(atoms[r]["input_refs"]) for r in body_refs & calculation_refs
        if atoms[r].get("name") in {"difference", "change_rate"}
    )
    missing_edges = trend_edges - covered_edges
    compared_refs = {ref for edge in covered_edges & pairs for ref in edge}
    for index in delivered_interpretations:
        explanation = interpretations[index]
        if explanation.comparisons:
            continue
        explanation_refs = set(explanation.evidence_refs)
        missing_edges.update(
            pair for pair in pairs if pair <= explanation_refs and not pair <= compared_refs
        )
    missing_inputs = {ref for edge in missing_edges for ref in edge}
    # 不同运行可能使用相同的 q1 表达不同子问；按原始问题去重。
    origins = coverage_current or coverage_sources
    requirements: dict[str, dict] = {}
    for source in origins if filter_sources else origins[:1]:
        for item in source["plan"]["requirements"]:
            requirements.setdefault(item["question"], item)
    missing = missing_observations(
        request.required_observations, body_refs, metrics, org_names, origins, ranked_facts,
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
        answered = bool(delivered)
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
            if related_atoms.intersection(interpretations[index].evidence_refs)
            and not missing_inputs.intersection(interpretations[index].evidence_refs)
        ]
        has_explanation = bool(explanation_ids)
        requirement_coverage.append(
            {
                "id": requirement["id"],
                "question": requirement["question"],
                "status": "covered"
                if answered and not related_atoms.intersection(missing_inputs) and not (
                    omitted_values or (observations_only or observation_diagnosis or diagnostic)
                    and not has_explanation
                )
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
                *comparison_gaps(coverage_sources, summary_refs),
                *unanswered_objects,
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
        coverage_sources, [gap for gap in visible_gaps if gap not in visible_body]
    )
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
        and any(request.lineage_ref in item["evidence_refs"] for item in body_evidence)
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
                           if request.lineage_ref in item["evidence_refs"]), None)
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
    # 原值、算式和关系是后端可以证明的边界。自然语言尚须在 Agent 交付前单独核对。
    visible = summary_refs | {
        ref for index in delivered_interpretations for ref in interpretations[index].evidence_refs
    }
    proof_refs = expanded_report_refs(atoms, visible) | visible
    comparison_points = [a for a in (trend_points | atoms).values()
             if (a["ref"] in proof_refs or a["ref"] in trend_points) and a.get("value") is not None]
    def measurement_basis(metric):
        if unverified_measurement_period(metric):
            return {"date_role": "observation_only"}
        return {key: metric[key] for key in ("value_basis", "frequency") if metric.get(key)}

    check_text = bool(
        (ranking_targets and request.summary) or (validate_draft and comparison_points and summary)
    )
    data_statuses = {source.get("data_availability", {}).get("status") for source in coverage_sources}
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
        or bool(interpretation_issues) or bool(missing_edges)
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
        or any(item["status"] != "covered" for item in requirement_coverage),
        "narrative_repaired": bool(repaired or omitted_tables or omitted_values or revision_notes),
        **({"missing_comparison_count": len(missing_edges)} if missing_edges else {}),
        **({"calculation_comments": calculation_comments}
           if check_text and amount_results.keys() & visible and calculation_comments else {}),
        **({"interpretation_verification": "pending",
            "comparison_path": [
                {k: v for k, v in a.items() if k in {
                    "org_name", "metric_name", "date", "base_date", "value", "unit", "name",
                    "label", "comparison", "comparison_role", "value_encoding", "rank",
                }} | {
                    "ref": a["ref"],
                    "display": presentations.get(a["ref"], {}).get("display", a.get("display")),
                } | measurement_basis(metrics.get(a.get("metric_code"), {}))
                for a in comparison_points
            ] + ranking_targets} if check_text else {}),
        **({"comparison_feedback": comparison_feedback} if comparison_feedback else {}),
        **({"invalid_interpretations": sorted(interpretation_issues),
            "interpretation_issues": {str(i): code for i, code in interpretation_issues.items()}}
           if interpretation_issues else {}),
        **({"missing_interpretation": True} if missing_interpretation else {}),
        "run_refs": [source["run_ref"] for source in coverage_sources],
        "evidence_view": {"kind": "focused_reuse", "focus_refs": request.focus_refs}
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
        else "unknown" if rows and check_text else "complete" if rows
        else "empty" if result["query_execution"]["status"] == "completed"
        and result["data_availability"]["status"] in EMPTY_DATA_STATUSES else "unknown"
    )
    return result
