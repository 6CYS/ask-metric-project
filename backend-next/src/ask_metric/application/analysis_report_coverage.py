"""报告缺数证据。原取值快照决定是否缺数，另查的日期不能替代原始统计期。"""

from __future__ import annotations

from collections import Counter
from datetime import date
from typing import TYPE_CHECKING, Literal, NoReturn

from pydantic import BaseModel, ConfigDict, Field

from ask_metric.application.analysis_execution import (
    comparison_day_for,
    missing_comparison_baseline,
)
from ask_metric.application.analysis_filter_report import ranking_filter_steps
from ask_metric.application.analysis_lineage import formal_comparison_baseline
from ask_metric.application.data_availability import AvailabilityRequest, execute_availability
from ask_metric.application.ports import PermissionDeniedError
from ask_metric.application.query_result_status import is_null_value_row
from ask_metric.application.verified_findings import PERIODS, analysis_comparison
from ask_metric.core.errors import ApplicationError

if TYPE_CHECKING:
    from ask_metric.application.analysis_execution import GeneralAnalysisService
    from ask_metric.application.metric_semantics import MetricSemantics
    from ask_metric.application.requests import ActorContext
    from ask_metric.application.task_results import TaskResultPage


class RequiredObservation(BaseModel):
    """仅描述本轮需交付的坐标，不能授权新查询或提供事实值。"""

    model_config = ConfigDict(extra="forbid")
    metric_code: str = Field(min_length=1, max_length=200)
    org_codes: list[str] = Field(min_length=1, max_length=100)
    aggregate: bool = False
    ranking: bool = False
    dates: list[date] = Field(default_factory=list, max_length=100)
    comparisons: list[Literal["mom", "yoy", "ytd"]] = Field(default_factory=list, max_length=3)


def _measure_keys(code: str, metric: dict, atom: dict):
    # 正式增量指标可以直接点名，也可以表示基础指标的指定比较期。两类展示共用口径。
    if atom.get("type") != "calculation":
        yield code, None
    if comparison := analysis_comparison(atom, metric):
        base = metric.get("source_amount_base_code") or metric.get("base_metric_code")
        yield base or code, comparison[0]


def missing_observations(
    required: list[RequiredObservation], displayed: set[str],
    metrics: dict, org_names: dict, sources: list[dict], ranked_facts: dict,
) -> dict[str, set[str]]:
    """仅用已展示的取值或正式比较核对必答坐标。不可从已查到的行反推必答集合。"""
    if not required:
        return {}
    # 比较与排名的依赖证明计算可复核，不能把基期或参与计算的每家机构都记成已展示。
    active = {}
    ranking_codes: set[str] = set()
    # 参与排序的机构只是计算范围。榜单应交付原始回执签发的名次，不能从正文焦点倒推。
    leaderboards: dict[tuple, set[str]] = {}
    filtered: set[tuple] = set()
    for source in sources:
        steps = {step["id"]: step for step in source["plan"]["steps"]}
        auxiliary_ranks = ranking_filter_steps(source)
        ranking_refs = {
            ref for step in steps.values()
            if step["method"] == "ranking" and step["id"] not in auxiliary_ranks
            for ref in step["metric_refs"]
        }
        scope = frozenset(source["org_codes"])
        for row in source["observations"]:
            if row["type"] != "ranking" or row["step_id"] in auxiliary_ranks:
                continue
            code = row["metric"]
            for measure, period in _measure_keys(code, metrics.get(code, {}), row):
                for day in (row["date"], None):
                    leaderboards.setdefault((scope, measure, day, period), set()).add(row["ref"])
        # 已展示的筛选判断对应已核实的名单。空名单也能回答筛选，不要求公开落选者取值。
        for item in source["observations"]:
            if item["type"] != "filter" or item["ref"] not in displayed:
                continue
            step = steps[item["step_id"]]
            references = set(step["metric_refs"])
            if step.get("ranking_scope_step") in auxiliary_ranks:
                references.update(steps[step["ranking_scope_step"]]["metric_refs"])
            for metric in source["metric_descriptors"]:
                if metric["binding_ref"] in references:
                    for org in item.get("covered_org_codes", []):
                        filtered.add((org, metric["code"], item["date"]))
                        filtered.add((org, metric["code"], None))
        ranking_codes.update(
            metric["code"] for metric in source["metric_descriptors"]
            if metric["binding_ref"] in ranking_refs
        )
        # 旧快照只在行上记录了角色，须按本次来源内的机构、指标、日期精确还原。
        baseline = {
            (row.get("org_code"), row.get("metric_code"), row.get("stat_date"))
            for row in source.get("rows", []) if row.get("value_role") == "比较基期"
        }
        for atom in source["evidence_items"]:
            coord = atom.get("org_code"), atom.get("metric_code"), atom.get("date")
            if atom.get("role") == "base" or atom.get("role") is None and coord in baseline:
                continue
            active[atom["ref"]] = atom
    shown: set[tuple] = set()
    shown_ranks = set()
    for ref in displayed:
        fact = ranked_facts.get(ref)
        atom = active.get(fact["ref"] if fact else ref)
        if not atom or atom.get("value") is None:
            continue
        code, org, day = atom.get("metric_code"), atom.get("org_code"), atom.get("date")
        if not day or code not in metrics or org not in org_names:
            continue
        if atom["type"] != "fact" and not (
            atom["type"] == "calculation" and atom.get("name") in {"difference", "change_rate"}
        ):
            continue
        if fact:
            shown_ranks.add(ref)
        for measure, period in _measure_keys(code, metrics[code], atom):
            shown.add((org, measure, str(day), period, bool(fact)))
            shown.add((org, measure, None, period, bool(fact)))
    missing: dict[str, set[str]] = {}
    for item in required:
        code = item.metric_code
        name = metrics.get(code, {}).get("name") or "指定指标"
        rank = item.ranking or code in ranking_codes and not item.aggregate
        scope = frozenset(item.org_codes)
        periods: tuple[str | None, ...] = tuple(item.comparisons) or (None,)
        days: tuple[date | None, ...] = tuple(item.dates) or (None,)
        # 点名查一家或比较集合中的几家，只核对所问名次；指定整个比较集合则按榜单核对。
        board = rank and (item.aggregate or len(scope) > 1 and any(
            (scope, code, None, period) in leaderboards for period in periods
        ))
        groups = [item.org_codes] if item.aggregate or board else [[org] for org in item.org_codes]
        for group in groups:
            for day in days:
                for period in periods:
                    date_key = str(day) if day else None
                    if item.aggregate and not rank and not period and any(
                        (org, code, date_key) in filtered for org in group
                    ):
                        continue
                    if board:
                        refs = leaderboards.get((scope, code, date_key, period))
                        if refs and refs <= shown_ranks:
                            continue
                    elif any((org, code, date_key, period, ranked) in shown
                             for org in group for ranked in ([True] if rank else [False, True])):
                        continue
                    # 不回显请求里未获授权或未在本轮查询核验的编码。
                    label = ("目标机构集合" if item.aggregate or board
                             else org_names.get(group[0]) or "目标机构")
                    time = f"{day}的" if day else ""
                    basis = (PERIODS.get(period, "") if period else "") + ("名次" if rank else "")
                    missing.setdefault(code, set()).add(f"{label}的{time}{name}{basis}")
                    if sum(map(len, missing.values())) >= 12:
                        return missing
    return missing


def verified_report_coverages(
    service: GeneralAnalysisService,
    actor: ActorContext,
    semantics: MetricSemantics,
    current_queries: list[dict],
    requests: list[AvailabilityRequest],
) -> list[dict]:
    """在原始查询范围内重新鉴权；不能按聚焦后的展示行缩减或扩展查询授权。"""
    verified_coverages = []
    with service.tasks.uow_factory() as uow:
        org_names = {item.code: item.name for item in uow.organization_catalog.list_enabled()}
    for spec in requests:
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
    return verified_coverages


def _read_empty_snapshot(
    service: GeneralAnalysisService, actor: ActorContext, task_id: str
) -> TaskResultPage:
    """分页样本不能证明整份结果全空，必要时重读完整小快照。"""
    try:
        result: TaskResultPage = service.tasks.get_task_result(task_id, actor, limit=1)
        if (
            result.status == "succeeded"
            and not result.truncated
            and not result.facts
            and result.rows
            and all(is_null_value_row(row) for row in result.rows)
            and len(result.rows) < result.row_count <= 1000
        ):
            result = service.tasks.get_task_result(task_id, actor, limit=result.row_count)
        return result
    except PermissionDeniedError as exc:
        raise ApplicationError("ANALYSIS_FORBIDDEN", "无权读取查询结果。", status_code=403) from exc


def _coverage_reference(coverage: dict, group: dict) -> str:
    """记录日期的唯一性来自总计及首尾日期，不能从当前页的行数推出。"""
    spec = coverage["request"]
    period = f"{spec['start']}至{spec['end']}" if spec.get("start") else "全部已查日期中"
    names = "、".join(coverage["metric_names"])
    scope = "、".join(coverage["org_names"]) if coverage["org_count"] <= 5 else "所查机构"
    shared = spec["match"] == "all"
    if spec["match"] == "at_least_two":
        subject = f"{scope}中至少两家机构的{names}"
    elif not shared and (coverage["metric_count"] > 1 or coverage["org_count"] > 1):
        subject = f"{scope}的{names}中至少一项"
    else:
        subject = f"{scope}的{names}"
    record = "有共同记录" if shared else "有记录"
    latest = group["latest"]
    if group["date_count"] == 1 and group["earliest"] == latest:
        finding = f"{period}仅{latest}{record}"
        if not spec.get("start") and not shared and spec["match"] == "any":
            finding += "，未查到更早的记录"
    else:
        finding = f"{period}{record}的最新日期为{latest}"
    return f"{subject}在{finding}。日期记录不能代替原统计期的有效数值。"


def empty_inquiry_narrative(
    service: GeneralAnalysisService, actor: ActorContext, sources: list[dict], coverages: list[dict]
) -> str:
    """只用已授权零行或日期覆盖快照说明缺数，不把未执行视为无记录。"""

    def reject() -> NoReturn:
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
            and not empty_coverages
            and not has_issues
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
                or spec.match == "at_least_two"
                or (
                    spec.match == "all"
                    and (
                        source.get("date_selection") != "latest_common"
                        or coverage.get("scope") != "common"
                        or set(spec.metric_codes) != metrics.keys()
                    )
                )
                or not spec.end
                or not spec.metric_codes
                or set(spec.metric_codes) - metrics.keys()
                or set(spec.org_codes) != organizations.keys()
            ):
                reject()
            names = "、".join(metrics[code] for code in spec.metric_codes)
            scope = (
                "、".join(organizations.values())
                if len(organizations) <= 5
                else f"所查{len(organizations)}家机构"
            )
            period = f"在{spec.start}至{spec.end}" if spec.start else f"截至{spec.end}"
            if spec.match == "all":
                if any(
                    check.get("scope") == "common" and check.get("latest")
                    for check in source.get("coverage_checks", [])
                ):
                    paragraphs.append(
                        f"{scope}的{names}有共同记录，但未找到各项均有有效数值的共同统计日。"
                    )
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
            result = _read_empty_snapshot(service, actor, task["task_id"])
            if has_issues and task.get("truncated") and result.truncated:
                continue
            null_values = (
                result.row_count > 0
                and len(result.rows) == result.row_count
                and not any(fact.get("value") is not None for fact in result.facts)
                and all(is_null_value_row(row) for row in result.rows)
            )
            no_records = result.row_count == 0 and not result.rows and not result.facts
            if result.status != "succeeded" or result.truncated or not (no_records or null_values):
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
                paragraphs.extend(conflicts)
                read_tasks.add(task["task_id"])
                continue
            days = (dsl.get("options") or {}).get("target_dates")
            start, end = period.get("start"), period.get("end")
            if not days and not (start and end):
                reject()
            dates = "、".join(days) if days else start if start == end else f"{start}至{end}"
            names = "、".join(metrics[code] for code in codes)
            scope = (
                "、".join(organizations[code] for code in orgs)
                if len(orgs) <= 5
                else f"所查{len(orgs)}家机构"
            )
            result_note = (
                "返回的记录中指标字段为空，未取得可用数值" if null_values else "未取得可用数值"
            )
            paragraphs.append(f"{scope}的{names}在{dates}{result_note}。")
            read_tasks.add(task["task_id"])
        if has_issues and not source["gaps"]:
            paragraphs.append("部分取数未完成，对应范围是否有记录尚未核实。")
    # 同一范围的全期唯一日期已包含各子区间内完全相同的说明。不同机构、
    # 指标、交并方式或非唯一日期仍保留各自边界，不能仅按日期去重。
    unique_dates: set[tuple] = set()
    for coverage in sorted(coverages, key=lambda item: bool(item["request"].get("start"))):
        spec = coverage["request"]
        for group in coverage["groups"]:
            latest = group.get("latest")
            if not latest:
                continue
            if group["date_count"] == 1 and group["earliest"] == latest:
                key = (tuple(sorted(spec["org_codes"])), tuple(sorted(spec["metric_codes"])),
                       spec["match"], latest)
                if key in unique_dates:
                    continue
                if not spec.get("start"):
                    unique_dates.add(key)
            paragraphs.append(_coverage_reference(coverage, group))
    return "\n\n".join(dict.fromkeys(paragraphs))


def shared_trend_window(sources: list[dict]) -> tuple[str, str, int] | None:
    """仅在所有已交付指标共用同一月度窗口时展示统一起止，旧回执不推算。"""
    windows: set[tuple[str, str, int]] = set()
    for source in sources:
        if source["date_selection"] != "latest_snapshot" or not source.get("trend_windows"):
            return None
        codes = {item["code"] for item in source["metric_descriptors"]}
        if codes != {item["metric_code"] for item in source["trend_windows"]}:
            return None
        for item in source["trend_windows"]:
            windows.add((item["start"], item["end"], item["months"]))
    return next(iter(windows)) if len(windows) == 1 else None


def comparison_gaps(sources: list[dict], displayed: set[str]) -> list[str]:
    """按同机构、期间、指标族核对已交付的正式增量，仅合并执行器实际产生的基期缺口。"""
    changes = set()
    for source in sources:
        metrics = {item["code"]: item for item in source["metric_descriptors"]}
        for atom in source["evidence_items"]:
            if atom["ref"] not in displayed or atom["type"] != "fact" or atom.get("value") is None:
                continue
            metric = metrics[atom["metric_code"]]
            period = analysis_comparison(atom, metric)
            if period and period[1] == "difference" and metric.get("source_metric_code"):
                # 正式变动额的月末口径未必等于普通比较查询的上月同日。
                day = date.fromisoformat(atom["date"])
                prior = formal_comparison_baseline(
                    day, period[0], bool(metric.get("analysis_hint"))
                )
                if prior is not None and prior == comparison_day_for(day, period[0]):
                    changes.add((atom["org_code"], atom["date"], metric["source_metric_code"],
                                 metric.get("base_name"), period[0]))
    output = []
    baselines: dict[tuple, list[str]] = {}
    for source in sources:
        gaps = list(source["gaps"])
        if (not changes or not gaps or source.get("inquiry_issues")
                or source.get("has_fact_conflicts")
                or len(source["org_codes"]) != 1):
            output.extend(gaps)
            continue
        for step in source["plan"]["steps"]:
            if step["method"] != "compare":
                continue
            for metric in source["metric_descriptors"]:
                if metric["binding_ref"] not in step["metric_refs"] or not metric.get("base_name"):
                    continue
                for atom in source["evidence_items"]:
                    if (atom["type"] != "fact" or atom.get("metric_code") != metric["code"]
                            or atom.get("value") is None):
                        continue
                    day = date.fromisoformat(atom["date"])
                    periods = {}
                    for period in step.get("comparisons", []):
                        key = (atom["org_code"], atom["date"], metric.get("source_metric_code"),
                               metric["base_name"], period)
                        if key not in changes:
                            continue
                        prior = comparison_day_for(day, period)
                        note = missing_comparison_baseline(metric["name"], atom["date"], prior)
                        if note in gaps:
                            periods[prior] = PERIODS[period]
                            gaps.remove(note)
                    if periods:
                        dates = "、".join(str(d) for d in sorted(periods))
                        aggregate = f"{metric['name']}在{dates}没有可用数据。"
                        scoped = f"{atom['org_name']}的{metric['name']}在{dates}未取得可用数值。"
                        for duplicate in (aggregate, scoped):
                            if duplicate in gaps:
                                gaps.remove(duplicate)
                        basis = "、".join(periods.values())
                        scope = (atom["org_code"], atom["date"], basis, dates)
                        baselines.setdefault(scope, []).append(metric["base_name"])
        output.extend(gaps)
    for (_, _, basis, dates), labels in baselines.items():
        output.append(f"{'、'.join(dict.fromkeys(labels))}{basis}的变动额采用正式指标。"
                      f"缺少基期原值（{dates}），无法独立复算。")
    return output


def _missing_method(source: dict, metric: dict, day: str, absent: set[str]) -> str | None:
    """值查询本身不区分排名和筛选。只认可唯一绑定步骤和该步骤实际产生的结果。"""
    ref = metric.get("binding_ref")
    plan = source.get("plan") or {}
    steps = [step for step in plan.get("steps") or []
             if ref and ref in (step.get("metric_refs") or [])]
    if len(steps) != 1:
        return None
    step_id, method = steps[0].get("id"), steps[0].get("method")
    if not step_id or not method:
        return None
    present = {
        atom.get("org_code") for atom in source.get("evidence_items", [])
        if atom.get("type") == "fact" and atom.get("metric_code") == metric["code"]
        and atom.get("date") == day and step_id in (atom.get("step_ids") or [])
    }
    if present != set(source["org_codes"]) - absent:
        return None
    if method == "observe":
        return "observe"
    for item in source.get("observations") or []:
        if (item.get("step_id") != step_id or item.get("date") != day
                or item.get("type") != method):
            continue
        if (method == "ranking" and item.get("metric") == metric["code"]
                and item.get("org_code") in present):
            return "ranking"
        if (method == "filter" and absent <= set(item.get("missing_org_codes") or [])
                and any(c.get("metric_ref") == ref for c in item.get("criteria") or [])):
            return "filter"
    return None


def grouped_report_gaps(sources: list[dict], gaps: list[str]) -> list[str]:
    """只归并能回到同一查询的明细和范围提示。旧回执缺少关联时保留原文。"""
    if not gaps:
        return []
    remaining = dict.fromkeys(gaps)
    owners = Counter(note for source in sources for note in source.get("gaps", []))
    for source in sources:
        if (source.get("inquiry_issues") or source.get("has_fact_conflicts")
                or source.get("query_execution", {}).get("truncated")):
            continue
        codes, names = source.get("org_codes", []), source.get("org_names", [])
        if not codes or len(codes) != len(names) or len(set(codes)) != len(codes):
            continue
        orgs = dict(zip(codes, names, strict=True))
        metrics = {m["code"]: m for m in source.get("metric_descriptors", [])
                   if m.get("code") and m.get("name")}
        tasks = {t["task_id"]: t for t in source.get("tasks", []) if t.get("task_id")}
        task_notes: dict[str, set[str]] = {}
        for atom in source.get("evidence_items", []):
            if (atom.get("type") == "gap" and atom.get("display")
                    and (task_id := atom.get("missing_task_id"))):
                task_notes.setdefault(task_id, set()).add(atom["display"])
        eligible = {note for note in source.get("gaps", []) if owners[note] == 1}
        unavailable: dict[str, dict[str, str]] = {}
        for query in (source.get("data_availability") or {}).get("queries") or []:
            task_id = query.get("task_id")
            task = tasks.get(task_id)
            notes = task_notes.get(task_id)
            if (not notes or not notes <= eligible or not notes <= remaining.keys()
                    or not task or task.get("status") != "succeeded"
                    or task.get("truncated") is not False):
                continue
            request = query.get("request")
            missing = query.get("missing", [])
            availability = task.get("data_availability") or {}
            if (not request or request != task.get("request") or not missing
                    or any(query.get(key) != availability.get(key)
                           for key in ("missing", "status", "missing_scope_truncated"))
                    or query.get("missing_scope_truncated") is not False
                    or query.get("status") != ("no_values" if len(orgs) == 1 else "partial")):
                continue
            code, day = missing[0].get("metric_code"), missing[0].get("date")
            period = request.get("time") or {}
            if (not day or code not in metrics or request.get("metric_codes") != [code]
                    or set(request.get("org_codes", [])) != orgs.keys()
                    or period.get("start") != day or period.get("end") != day
                    or any(row.get("reason") != "no_value" or row.get("date") != day
                           or row.get("metric_code") != code for row in missing)):
                continue
            absent = {row.get("org_code") for row in missing}
            if len(absent) != len(missing) or not absent <= orgs.keys():
                continue
            metric = metrics[code]
            method = _missing_method(source, metric, day, absent)
            if not method:
                continue
            if len(orgs) == 1:
                if len(notes) == 1:
                    unavailable.setdefault(day, {})[next(iter(notes))] = metric["name"]
                continue
            names = [orgs[key] for key in sorted(absent)]
            if (len(names) < 2 or len(notes) != len(names) + 1
                    or len(set(orgs.values())) != len(orgs)):
                continue
            for note in notes:
                del remaining[note]
            suffix = {
                "ranking": "，未纳入相应排名。",
                "filter": "，未纳入筛选判断。",
            }.get(method, "。")
            remaining[
                f"{day}，{'、'.join(names)}共{len(names)}家未取得{metric['name']}的有效值{suffix}"
            ] = None
        for day, labels in unavailable.items():
            if len(labels) > 1:
                for note in labels:
                    del remaining[note]
                remaining[f"{'、'.join(labels.values())}在{day}没有可用数据。"] = None
    return list(remaining)
