"""通用分析运行器：校验有向计划，复用受治理查询和事实计算，保存可恢复回执。"""

import calendar
import json
import time
from bisect import bisect_left, bisect_right
from collections import defaultdict
from collections.abc import Collection
from copy import deepcopy
from datetime import UTC, date, datetime
from decimal import Decimal, InvalidOperation, localcontext
from itertools import groupby
from pathlib import Path
from typing import Annotated, Literal, NoReturn
from uuid import uuid4

from pydantic import BaseModel, ConfigDict, Field, model_serializer, model_validator
from sqlalchemy import select
from sqlalchemy.exc import DBAPIError, IntegrityError
from sqlalchemy.exc import TimeoutError as DatabaseTimeout

from ask_metric.application.analysis_filter import filter_organizations
from ask_metric.application.catalog_references import explicit_catalog_references
from ask_metric.application.commands import ExecuteQueryCommand, SubmitQuestionCommand
from ask_metric.application.data_availability import (
    MAX_COMMON_COMBINATIONS,
    AvailabilityRequest,
    execute_availability,
)
from ask_metric.application.metric_semantics import (
    METHOD_VERSION,
    MetricSemantics,
    digest,
    load_business_topics,
)
from ask_metric.application.organization_query_scope import resolve_query_scope
from ask_metric.application.ports import PermissionDeniedError
from ask_metric.application.query_result_status import (
    analysis_data_status,
    query_data_status,
    query_execution_status,
    result_completeness,
)
from ask_metric.application.report_quantities import RANK_COUNT_FIELDS, RANK_VALUE_FIELDS
from ask_metric.application.requests import IncomingRequest
from ask_metric.core.errors import ApplicationError
from ask_metric.domain.analysis_methods import AnalysisPlan
from ask_metric.domain.basic_query import BasicQuerySpec, BasicQueryTime
from ask_metric.domain.calculation import (
    CalculationExpression,
    CalculationRequest,
    CalculationScope,
    FactBinding,
)
from ask_metric.domain.metric_value_semantics import (
    comparison_encoding_confirmed,
    is_ordinal_metric,
)
from ask_metric.domain.organization_scope import OrganizationScopeSpec
from ask_metric.domain.query_execution import MAX_ORG_CODES, MAX_TARGET_DATES
from ask_metric.domain.value_formatting import format_value
from ask_metric.domain.value_presentation import (
    MONEY_UNIT_SCALES,
    display_number,
    source_difference_value,
)
from ask_metric.infrastructure.db.models import ChatConversation, ChatMessage

MAX_TREND_MONTHS = 36


class AnalysisRequest(BaseModel):
    model_config = ConfigDict(extra="forbid")
    plan: AnalysisPlan
    execution_mode: Literal["planned", "inquiry"] = "planned"
    org_codes: list[str] = Field(default_factory=list, max_length=100)
    organization_scope: OrganizationScopeSpec | None = None
    scope_fingerprint: str | None = None
    date_selection: str = Field(
        default="latest_snapshot",
        pattern=r"^(latest_snapshot|latest_common|exact|available_in_range|all_in_range|latest_in_range)$",
    )
    organization_alignment: Literal["per_metric", "independent", "strict_reference"] | None = None
    start: date | None = None
    end: date | None = None
    dates: list[date] | None = Field(default=None, max_length=100)
    anchor_date: date | None = None
    trend_months: (
        Annotated[int, Field(ge=1, le=MAX_TREND_MONTHS, strict=True)]
        | Literal["latest_year", "current_year"] | None
    ) = None
    conversation_id: str = Field(min_length=1, max_length=128)
    calculation_context: CalculationScope

    @model_validator(mode="after")
    def validate_range(self):
        latest = self.date_selection in {"latest_snapshot", "latest_common"}
        if self.trend_months is not None and (
            self.execution_mode != "inquiry" or self.date_selection != "latest_snapshot"
            or not self.plan.steps or any(step.method != "trend" for step in self.plan.steps)
        ):
            raise ValueError("回看月数仅适用于按最新有效日取数的月度趋势")
        if self.date_selection == "latest_common" and any(
            step.method not in {"observe", "ranking", "filter"} for step in self.plan.steps
        ):
            raise ValueError("最近共同统计日支持同日取值、排名和筛选")
        if self.organization_alignment:
            valid_dates = (
                {"latest_common"} if self.organization_alignment == "strict_reference"
                else {"latest_snapshot", "latest_in_range"}
            )
            if (self.execution_mode != "inquiry" or self.date_selection not in valid_dates
                    or self.dates or any(step.method != "observe" for step in self.plan.steps)):
                raise ValueError("机构日期对齐仅支持问数中的最近有效值查询")
        if not latest and (not self.start or not self.end):
            raise ValueError("明确日期或期间必须提供起止日")
        if self.start and self.end and self.start > self.end:
            raise ValueError("起止日期顺序错误")
        if self.date_selection == "exact" and self.start != self.end and not self.dates:
            raise ValueError("精确日不能改成范围")
        if latest and (self.start or self.end or self.dates):
            raise ValueError("最近日期由实际覆盖决定，不能同时填写日期")
        if self.anchor_date and not latest:
            raise ValueError("仅最近快照补查可以固定截至日")
        if self.dates and (
            sorted(set(self.dates)) != self.dates
            or self.dates[0] != self.start
            or self.dates[-1] != self.end
        ):
            raise ValueError("离散日期必须升序去重且与起止日一致")
        if self.execution_mode == "planned" and self.dates and len(self.dates) > 36:
            raise ValueError("分析计划最多支持36个离散日期")
        return self

    @model_serializer(mode="wrap")
    def serialize_request(self, handler):
        data = handler(self)
        if self.organization_alignment is None:
            data.pop("organization_alignment", None)
        if self.trend_months is None:
            data.pop("trend_months", None)
        return data


def shift_month(day: date, months: int) -> date:
    index = day.year * 12 + day.month - 1 + months
    year, month = divmod(index, 12)
    month += 1
    return date(year, month, min(day.day, calendar.monthrange(year, month)[1]))


def month_ranges(start: date, end: date):
    cursor = start.replace(day=1)
    result = []
    while cursor <= end:
        following = shift_month(cursor, 1)
        result.append((max(start, cursor), min(end, date.fromordinal(following.toordinal() - 1))))
        cursor = following
        if len(result) > MAX_TREND_MONTHS:
            raise ApplicationError(
                "ANALYSIS_RANGE_LIMIT", "单轮最多分析36个月，请缩小期间。", status_code=422
            )
    return result


def load_analysis_semantics(
    uow_factory, *, secret, actor_id, metric_codes=None, semantics_path: Path | None = None,
    extensions_document: dict | None = None,
    topics_document: dict | None = None,
    optional_extensions: bool = False,
    fact_percent_rule: tuple[str, str] | None = None,
):
    """目录发现、知识关联与执行复核共用同一份正式元数据绑定。"""
    topics = topics_document
    if topics is None and metric_codes is not None:
        topics = load_business_topics()
    with uow_factory() as uow:
        # 签发和复核绑定必须读取真实元数据；秒级updated_at缓存键可能漏掉同秒修改。
        if metric_codes is None:
            catalog = uow.metric_catalog.list_enabled(refresh=True)
        else:
            codes, names = set(metric_codes), set()
            # 主题基础指标可能决定被引用指标的编码与口径。保留全部同名候选，
            # 交给原绑定规则判断歧义，不能裁掉竞争者后把模糊映射变成唯一命中。
            for topic in (topics or {}).values():
                for definition in topic["metrics"]:
                    if definition.get("disabled_reason"):
                        continue
                    if definition.get("code"):
                        codes.add(definition["code"])
                    else:
                        names.update(definition["names"])
            catalog = uow.metric_catalog.list_enabled_matching(codes=codes, names=names)
    return MetricSemantics(catalog, secret=secret, actor_id=actor_id, topics=topics,
                           semantics_path=semantics_path, extensions_document=extensions_document,
                           optional_extensions=optional_extensions,
                           fact_percent_rule=fact_percent_rule)


def _analysis_scope_changed() -> ApplicationError:
    return ApplicationError(
        "ANALYSIS_SCOPE_CHANGED", "机构集合已变化，请重新解析范围。", status_code=409,
    )


class GeneralAnalysisService:
    def __init__(
        self, tasks, execution, calculation, *, secret, semantics_path: Path | None = None,
        extensions_document: dict | None = None,
        extensions_unavailable: bool = False,
        topics_document: dict | None = None,
        fact_percent_rule: tuple[str, str] | None = None,
    ):
        self.tasks, self.execution, self.calculation, self.secret = (
            tasks,
            execution,
            calculation,
            secret,
        )
        self.semantics_path = semantics_path
        self.extensions_document = extensions_document
        self.extensions_unavailable = extensions_unavailable
        self.topics_document = topics_document
        self.fact_percent_rule = fact_percent_rule

    def semantics(self, actor, *, metric_codes: Collection[str] | None = None):
        return load_analysis_semantics(
            self.tasks.uow_factory, secret=self.secret,
            actor_id=actor.user_id or actor.subject, metric_codes=metric_codes,
            semantics_path=self.semantics_path,
            extensions_document=self.extensions_document,
            topics_document=self.topics_document,
            optional_extensions=True,
            fact_percent_rule=self.fact_percent_rule,
        )

    def validate_plan(self, plan, actor, question="", *, require_all_explicit=True, gaps=None):
        semantics = self.semantics(actor)
        bindings, unavailable = {}, {}
        for ref in dict.fromkeys(ref for step in plan.steps for ref in step.metric_refs):
            try:
                bindings[ref] = semantics.resolve(ref)
            except ApplicationError as error:
                if gaps is None or error.code not in {
                    "ANALYSIS_BINDING_INVALID", "ANALYSIS_METADATA_CHANGED",
                }:
                    raise
                unavailable[ref] = error
        if unavailable and not bindings:
            raise next(iter(unavailable.values()))
        if require_all_explicit:
            explicit = explicit_catalog_references(
                question,
                metrics=list(semantics.items.values()),
                organizations=[],
                organization_aliases={},
            )["metrics"]
            selected = {item["code"] for item in bindings.values()}
            if explicit - selected:
                raise ApplicationError(
                    "ANALYSIS_EXPLICIT_METRIC_MISSING",
                    "计划遗漏了原文明示的正式指标，请补齐后再执行。",
                    status_code=422,
                )
        for step in plan.steps:
            if gaps is not None:
                for index, ref in enumerate(step.metric_refs, 1):
                    if ref not in unavailable:
                        continue
                    error = unavailable[ref]
                    code = (error.details or {}).get("metric_code")
                    metric = semantics.items.get(code)
                    label = metric.name if metric else (
                        f"指标{code}" if code else f"步骤{step.id}第{index}项指标"
                    )
                    gaps.setdefault(step.id, []).append(
                        f"{label}的正式引用失效，本轮未取得该指标的数据。"
                    )
            if step.method == "structure":
                relation = next(
                    (
                        item
                        for item in semantics.relations(list(bindings.values()))
                        if item.get("id") == step.relation_id
                    ),
                    None,
                )
                if not relation or not {relation["parent"], *relation["children"]} <= {
                    bindings[ref]["code"] for ref in step.metric_refs if ref in bindings
                }:
                    if gaps is not None:
                        gaps.setdefault(step.id, []).append(
                            "结构分析缺少审核通过的分母或分项关系，本次只交付可核验的指标取值。"
                        )
                        continue
                    raise ApplicationError(
                        "ANALYSIS_RELATION_REQUIRED",
                        "结构分析缺少审核后的完整分母与分项绑定，不能根据名称推断。",
                        status_code=422,
                    )
        return semantics, bindings

    def _authorize(self, actor, codes):
        try:
            authorized = self.execution.permission_service.authorize_logical_dsl(
                actor=actor, logical_dsl={"orgs": codes}
            )
        except PermissionDeniedError as exc:
            raise ApplicationError(
                "ANALYSIS_FORBIDDEN", "无权读取分析范围。", status_code=403
            ) from exc
        if set(authorized.get("orgs", [])) != set(codes):
            raise ApplicationError("ANALYSIS_FORBIDDEN", "无权读取分析范围。", status_code=403)

    def _resolve_collection(self, actor, scope, fingerprint, organizations):
        return resolve_query_scope(
            scope=scope, actor=actor, organizations=organizations,
            permissions=self.execution.permission_service,
            hierarchy=self.execution.org_hierarchy_provider, expected_fingerprint=fingerprint,
        )

    def _read_run(self, actor, run_id, *, lock=False):
        with self.tasks.uow_factory() as uow:
            query = select(ChatMessage).where(ChatMessage.id == run_id)
            record = uow.session.scalar(query.with_for_update() if lock else query)
            if (
                not record
                or record.payload.get("kind") != "general_analysis_run_v1"
                or record.payload.get("owner") != (actor.user_id or actor.subject)
            ):
                raise ApplicationError(
                    "ANALYSIS_RUN_NOT_FOUND", "分析运行不存在或无权读取。", status_code=404
                )
            value = json.loads(json.dumps(record.payload))
        excluded_codes = value.get("scope_gap_org_codes") or []
        scope = (value.get("request") or {}).get("organization_scope") or {}
        receipt_orgs = [*value["org_codes"], *excluded_codes, *scope.get("exclude_codes", [])]
        self._authorize(actor, receipt_orgs)
        if value.get("scope_gap") and not excluded_codes:
            # 旧部分回执只有缺口文案。原指纹一致，或当前授权目录仍生成同一段
            # 说明时才可展示；不从行名、标点反推旧机构编码。
            request = value["request"]
            scope = request.get("organization_scope")
            if not scope:
                raise _analysis_scope_changed()
            fingerprint = request.get("scope_fingerprint")
            with self.tasks.uow_factory() as uow:
                current = self._resolve_collection(
                    actor, scope, fingerprint, uow.organization_catalog.list_enabled(),
                )
            if (current["scope_fingerprint"] != fingerprint
                    and current.get("scope_gap") != value["scope_gap"]):
                raise _analysis_scope_changed()
        return value

    def _save(self, run_id, lease, state):
        with self.tasks.uow_factory() as uow:
            record = uow.session.scalar(
                select(ChatMessage).where(ChatMessage.id == run_id).with_for_update()
            )
            if not record or record.payload.get("lease") != lease:
                raise ApplicationError(
                    "ANALYSIS_LEASE_CHANGED",
                    "分析状态已由其他请求推进，请读取真实回执。",
                    status_code=409,
                )
            record.payload = {**state, "updated_at": datetime.now(UTC).isoformat()}
            uow.commit()

    def _claim(self, payload, actor, key, org_codes, *, ignored_refs, scope_gap,
               scope_gap_org_codes, step_gaps):
        run_id = "analysis:" + digest({"actor": actor.user_id or actor.subject, "key": key})[:56]
        fingerprint = digest(payload.model_dump(mode="json"))
        lease = uuid4().hex
        try:
            with self.tasks.uow_factory() as uow:
                conversation = uow.session.get(ChatConversation, payload.conversation_id)
                if not conversation or conversation.owner_user_id != actor.user_id:
                    raise ApplicationError(
                        "ANALYSIS_FORBIDDEN", "无权使用分析会话。", status_code=403
                    )
                record = uow.session.scalar(
                    select(ChatMessage).where(ChatMessage.id == run_id).with_for_update()
                )
                if record:
                    state = record.payload
                    if state["fingerprint"] != fingerprint:
                        raise ApplicationError(
                            "ANALYSIS_IDEMPOTENCY_CONFLICT",
                            "同一分析请求键不能更换计划。",
                            status_code=409,
                        )
                    if set(state["org_codes"]) != set(org_codes):
                        raise _analysis_scope_changed()
                    if state["status"] == "completed":
                        return run_id, None, state
                    if (state.get("ignored_metric_refs", []) != ignored_refs
                            or state.get("step_gaps", {}) != step_gaps):
                        raise ApplicationError(
                            "ANALYSIS_METADATA_CHANGED",
                            "指标可用范围已变更，请重新检索后发起查询。",
                            status_code=409,
                        )
                    if (
                        state["status"] == "running"
                        and (
                            datetime.now(UTC) - datetime.fromisoformat(state["updated_at"])
                        ).total_seconds()
                        < 150
                    ):
                        raise ApplicationError(
                            "ANALYSIS_RUNNING",
                            "分析仍在执行，请稍后按原请求键回查。",
                            status_code=409,
                        )
                    # 领取与续期在同一行锁事务提交；首次进度保存前也必须排斥重复恢复。
                    state = {**state, "lease": lease, "status": "running",
                             "updated_at": datetime.now(UTC).isoformat()}
                    record.payload = state
                else:
                    state = {
                        "kind": "general_analysis_run_v1",
                        "owner": actor.user_id or actor.subject,
                        "fingerprint": fingerprint,
                        "lease": lease,
                        "status": "running",
                        "org_codes": org_codes,
                        "updated_at": datetime.now(UTC).isoformat(),
                        "completed_steps": {},
                        "coverage": {},
                        "query_results": {},
                        "query_count": 0,
                        "request": payload.model_dump(mode="json"),
                        "ignored_metric_refs": ignored_refs,
                        "scope_gap": scope_gap,
                        "scope_gap_org_codes": scope_gap_org_codes,
                        "step_gaps": step_gaps,
                    }
                    uow.session.add(
                        ChatMessage(
                            id=run_id,
                            conversation_id=payload.conversation_id,
                            role="assistant",
                            content="通用经营分析运行记录",
                            payload=state,
                            created_at=datetime.now(UTC),
                        )
                    )
                uow.commit()
        except IntegrityError as exc:
            raise ApplicationError(
                "ANALYSIS_RUNNING", "同一分析请求正在登记，请稍后回查。", status_code=409
            ) from exc
        return run_id, lease, state

    def execute(self, payload: AnalysisRequest, actor, key):
        step_gaps = {} if payload.execution_mode == "inquiry" else None
        semantics, bindings = self.validate_plan(
            payload.plan, actor, payload.calculation_context.user_question,
            require_all_explicit=payload.execution_mode != "inquiry",
            gaps=None if payload.date_selection == "latest_common" else step_gaps,
        )
        today = self.execution.today_provider()
        if payload.anchor_date and payload.anchor_date > today:
            raise ApplicationError(
                "ANALYSIS_DATE_INVALID", "补查截至日不能晚于业务日期。", status_code=422
            )
        org_codes = payload.org_codes or ([actor.org_id] if actor.org_id else [])
        resolved = {}
        with self.tasks.uow_factory() as uow:
            organizations = uow.organization_catalog.list_enabled()
            if payload.organization_scope:
                resolved = self._resolve_collection(
                    actor, payload.organization_scope, payload.scope_fingerprint, organizations,
                )
                if resolved["scope_fingerprint"] != payload.scope_fingerprint or payload.org_codes:
                    raise _analysis_scope_changed()
                org_codes = resolved["codes"]
        org_names = {item.code: item.name for item in organizations}
        if not org_codes or set(org_codes) - org_names.keys():
            raise ApplicationError(
                "ANALYSIS_ORG_INVALID", "缺少唯一默认机构，或机构不在正式目录。", status_code=422
            )
        self._authorize(actor, org_codes)
        if payload.date_selection == "latest_common":
            if resolved.get("scope_gap"):
                raise _analysis_scope_changed()
            metric_codes = {metric["code"] for metric in bindings.values()}
            if len(set(org_codes)) * len(metric_codes) > MAX_COMMON_COMBINATIONS:
                raise ApplicationError(
                    "ANALYSIS_SCOPE_TOO_LARGE", "共同日期查询超过机构与指标组合上限，请缩小范围。",
                    status_code=422,
                )
        run_id, lease, state = self._claim(
            payload, actor, key, org_codes,
            ignored_refs=sorted({ref for step in payload.plan.steps for ref in step.metric_refs}
                                - bindings.keys()),
            scope_gap=resolved.get("scope_gap"),
            scope_gap_org_codes=resolved.get("scope_gap_org_codes", []),
            step_gaps=step_gaps or {},
        )
        if lease is None:
            return self.authorized_evidence(actor, run_id)
        deadline = time.monotonic() + 120
        context = {
            "payload": payload,
            "actor": actor,
            "key": key,
            "run_id": run_id,
            "lease": lease,
            "state": state,
            "deadline": deadline,
            "org_codes": org_codes,
            "org_names": org_names,
            "semantics": semantics,
            "bindings": bindings,
            "today": today,
        }
        try:
            if payload.date_selection == "latest_common":
                # 已保存步骤与后续步骤必须沿用同一次共同日期判定，恢复时不可重新挑选。
                if "common_selection" not in state:
                    proof = {"gaps": [], "inquiry_issues": []}
                    day = self._latest_common_date(context, proof)
                    state["common_selection"] = {**proof, "day": day.isoformat() if day else None}
                selected = state["common_selection"]["day"]
                context["common_day"] = date.fromisoformat(selected) if selected else None
            for step in payload.plan.steps:
                if step.id in state["completed_steps"]:
                    continue
                result = self._execute_step(context, step)
                state["completed_steps"][step.id] = result
                self._save(run_id, lease, state)
            evidence = self._finish(context)
            from ask_metric.application.verified_findings import attach_analysis_findings

            attach_analysis_findings(evidence)
            # 最后一次取数后还可能经历计算或等待。交付前复查身份及整轮涉及的机构。
            validate_actor = getattr(self.execution, "actor_validator", None)
            if validate_actor is not None:
                validate_actor(actor)
                self._authorize(actor, [*org_codes, *resolved.get("scope_gap_org_codes", [])])
            state.update(status="completed", result=evidence)
            self._save(run_id, lease, state)
            return evidence
        except Exception:
            # 已登记任务与覆盖保留；进程重启或临时错误后可按同一计划恢复。
            state["status"] = "interrupted"
            self._save(run_id, lease, state)
            raise

    def _read_coverage(self, context, spec, result, *, retry=True):
        names = {code: context["semantics"].items[code].name for code in spec.metric_codes}
        name = "、".join(names.values())
        transient = (TimeoutError, ConnectionError, DatabaseTimeout)
        recoverable = (*transient, DBAPIError)
        period = f"{spec.start}至{spec.end}" if spec.start else f"截至{spec.end}"
        for attempt in range(2 if retry else 1):
            if time.monotonic() >= context["deadline"]:
                if context["payload"].execution_mode != "inquiry":
                    raise TimeoutError
                reason = "budget"
                gap = f"{name}在{period}的日期覆盖检查达到时间预算，未确认该期间。"
                break
            try:
                coverage = execute_availability(
                    spec, context["actor"], self.execution, self.execution.planner.dialect,
                    names, context["org_names"],
                )
                if spec.match != "any" and coverage["org_count"] != len(spec.org_codes):
                    raise ApplicationError(
                        "ANALYSIS_FORBIDDEN", "无权读取完整共同日期范围。", status_code=403,
                    )
                return coverage
            except (*recoverable, RuntimeError) as error:
                # Inceptor 保留驱动异常作为 cause；权限和其他代码错误仍沿原路径处理。
                cause = error.__cause__ if isinstance(error, RuntimeError) else error
                if (context["payload"].execution_mode != "inquiry"
                        or not isinstance(cause, recoverable)):
                    raise
                temporary = isinstance(cause, transient) or (
                    isinstance(cause, DBAPIError) and cause.connection_invalidated
                )
                reason = "transient" if temporary else "query"
                gap = f"{name}在{period}的日期覆盖查询未完成，暂无法确认剩余日期。"
                if not temporary or attempt or not retry:
                    break
        result["gaps"].append(gap)
        result["inquiry_issues"].append({
            "stage": "coverage", "status": "unfinished", "reason": reason,
            "request": spec.model_dump(mode="json"),
        })
        return None

    def _coverage(self, context, codes, start, end, step_result, *, match="any", retry=True):
        state = context["state"]
        selection = {"code": codes[0]} if match == "any" else {"common_codes": sorted(codes)}
        if match == "at_least_two":
            selection = {"partial_code": codes[0]}
        signature = digest({**selection, "orgs": context["org_codes"], "start": start, "end": end})
        if signature not in state["coverage"]:
            result = self._read_coverage(
                context,
                AvailabilityRequest(
                    metric_codes=codes, match=match,
                    org_codes=context["org_codes"],
                    start=start,
                    end=end,
                    page_size=1,
                ),
                step_result, retry=retry,
            )
            if result is None:
                return None
            state["coverage"][signature] = {**result["groups"][0], "request": result["request"]}
            self._save(context["run_id"], context["lease"], state)
        return state["coverage"][signature].get("latest")

    def _query(self, context, metric, dates, *, selection="exact", start=None, end=None,
               metric_codes=None):
        if not dates:
            return {"facts": [], "tasks": [], "gaps": ["指定范围没有有效日期记录。"]}
        codes = context["org_codes"]
        spec = BasicQuerySpec(
            metric_codes=metric_codes or [metric["code"]],
            org_codes=codes,
            time=(
                BasicQueryTime(preset="latest", as_of=end or max(dates))
                if selection == "latest"
                else BasicQueryTime(
                    start=start or min(dates), end=end or max(dates),
                    dates=sorted(set(dates)) if len(set(dates)) > 1 and selection == "exact" else None,
                )
            ),
            selection=selection,
        )
        signature = digest(spec.model_dump(mode="json"))
        period = (
            "、".join(str(day) for day in sorted(set(dates)))
            if selection == "exact" else "本次统计期"
        )
        state = context["state"]
        if signature in state["query_results"]:
            return state["query_results"][signature]
        if state["query_count"] >= 40 or time.monotonic() >= context["deadline"]:
            return {"facts": [], "tasks": [], "gaps": [
                f"{metric['name']}在{period}达到本轮查询或时间预算，本项尚未执行。",
            ]}
        state["query_count"] += 1
        self._save(context["run_id"], context["lease"], state)
        step_key = digest({"run": context["run_id"], "query": signature})
        created = self.tasks.submit_question(
            SubmitQuestionCommand(
                request=IncomingRequest(
                    request_id=step_key,
                    channel="basic_query",
                    conversation_id=context["payload"].conversation_id,
                    text=context["payload"].calculation_context.user_question,
                    channel_context={
                        "calculation_context": context["payload"].calculation_context.model_dump(),
                        "analysis_method": METHOD_VERSION,
                        "analysis_run": context["run_id"],
                    },
                ),
                actor=context["actor"],
                idempotency_key=step_key,
                basic_query=spec,
                inquiry=context["payload"].execution_mode == "inquiry",
            )
        )
        query = self.execution.execute(
            ExecuteQueryCommand(
                task_id=created.task_id,
                expected_version=created.version,
                request_id=step_key,
                actor=context["actor"],
            )
        )
        valid = query.status == "succeeded"
        facts = [fact for fact in query.facts if fact.get("value") is not None] if valid else []
        conflicts = query.evidence.get("fact_conflicts", []) if valid else []
        data = query_data_status(query, spec.model_dump(mode="json"))
        result = {
            "facts": facts,
            "tasks": [{"task_id": query.task_id, "status": query.status,
                       "request": spec.model_dump(mode="json"),
                       "data_availability": data,
                       "truncated": query.truncated, "error_code": query.error_code,
                       **({"diagnostic": query.debug["error"]}
                          if not valid and isinstance(query.debug.get("error"), dict) else {})}],
            "conflicts": conflicts,
            "gaps": list(query.evidence.get("data_conflict_notices", []))
            if valid
            else [f"{metric['name']}在{period}未取得可核验结果（{query.error_code or query.status}）。"],
        }
        if valid and query.truncated:
            result["gaps"].append(
                f"{metric['name']}在{period}的查询达到行数上限，只交付已返回并核验的记录，其余记录未查完。"
            )
        if valid and not query.truncated and not facts and not conflicts:
            reason = "有记录但指标字段为空" if data["status"] == "null_values" else "没有可用数据"
            result["gaps"].append(f"{metric['name']}在{period}{reason}。")
        elif valid and facts and not conflicts:
            names = {item["code"]: item["name"] for item in context.get("bindings", {}).values()}
            names.setdefault(metric["code"], metric["name"])
            for missing in data.get("missing", [])[:10]:
                org = context.get("org_names", {}).get(missing["org_code"], missing["org_code"])
                name = names.get(missing["metric_code"], missing["metric_code"])
                when = missing["date"] or period
                reason = "有记录的指标字段为空" if missing["reason"] == "null_value" else "未取得可用数值"
                result["gaps"].append(f"{org}的{name}在{when}{reason}。")
        state["query_results"][signature] = result
        self._save(context["run_id"], context["lease"], state)
        return result

    def _range_dates(self, context, metric, start, end, result):
        """分页读取真实覆盖日；全区间不能退化成每月最后一天或日历补零。"""
        signature = digest({"all_dates": metric["code"], "orgs": context["org_codes"],
                            "start": start, "end": end})
        cached = context["state"]["coverage"].get(signature)
        if cached is not None:
            result["gaps"].extend(cached["gaps"])
            return [date.fromisoformat(day) for day in cached["dates"]]
        days, gaps, checked = set(), [], None
        for page in range(1, 41):
            if time.monotonic() >= context["deadline"]:
                gaps.append("区间记录的覆盖检查达到时间预算，仅分析已取得的日期。")
                break
            page_result = self._read_coverage(
                context,
                AvailabilityRequest(metric_codes=[metric["code"]], org_codes=context["org_codes"],
                                    start=start, end=end, page=page, page_size=50),
                result,
            )
            if page_result is None:
                return [date.fromisoformat(day) for day in sorted(days)]
            checked = page_result
            coverage = checked["groups"][0]
            days.update(coverage["dates"])
            if not coverage["has_more"]:
                break
        else:
            gaps.append("区间记录的覆盖检查达到分页预算，仅分析已取得的日期。")
        context["state"]["coverage"][signature] = {
            **({**checked["groups"][0], "request": checked["request"]} if checked else {}),
            "dates": sorted(days), "gaps": gaps,
        }
        self._save(context["run_id"], context["lease"], context["state"])
        result["gaps"].extend(gaps)
        return [date.fromisoformat(day) for day in sorted(days)]

    def _calculate(self, context, metric, current, base, label, *, share=False,
                   snapshots=False, scope_policy=None, request_key=None, step_result=None):
        if not comparison_encoding_confirmed(metric):
            return None
        expressions = [
            CalculationExpression(
                name="difference",
                label=f"{label}取值差额",
                expression="current-base",
            )
        ]
        if share:
            expressions = [
                CalculationExpression(
                    name="share",
                    label="分项占比",
                    expression="current/base",
                    display="percent",
                )
            ]
        elif (not is_ordinal_metric(metric)
              and (metric.get("value_policy") == "source_raw_v1"
                   or metric["unit"] in {"元", "万元", "亿元"})
              and Decimal(base["value"]) > 0):
            expressions.append(
                CalculationExpression(
                    name="change_rate",
                    label=f"{label}取值变化率",
                    expression="(current-base)/base",
                    display="percent",
                )
            )
        calculation_request = CalculationRequest(
            conversation_id=context["payload"].conversation_id,
            scope_id=context["payload"].calculation_context.scope_id,
            source_policy="conversation_snapshots" if snapshots else "current_scope",
            user_question=(context["payload"].calculation_context.user_question
                           if snapshots else None),
            scope_policy=scope_policy or ("same_org_date" if share else "cross_date"),
            expressions=expressions,
            bindings={
                "current": FactBinding(fact_id=current["fact_id"]),
                "base": FactBinding(fact_id=base["fact_id"]),
            },
        )
        key = request_key or digest(
            {"run": context["run_id"], "current": current["fact_id"],
             "base": base["fact_id"], "share": share}
        )
        try:
            response = self.calculation.calculate(
                calculation_request, context["actor"], key,
                verified_encodings=({metric["code"]: metric["value_encoding"]}
                                    if metric.get("value_encoding") and metric.get("unit") in {"%", "％"} else None),
                comparable_metric_codes=(frozenset([current["metric_code"], base["metric_code"]])
                                         if share else frozenset()),
            )
        except ApplicationError as error:
            if (step_result is None or context["payload"].execution_mode != "inquiry"
                    or error.code != "CALCULATION_INVALID"):
                raise
            step_result["gaps"].append(
                f"{current['org_name']}的{metric['name']}在{current['date']}的计算未通过核验，已保留原始取值。"
            )
            return None
        difference = next(
            (item for item in response["results"] if item["name"] == "difference"), None
        )
        # 计算器将百分单位归一；还原目录原值属于服务端单位转换，不将换算常数塞入模型算式。
        # 原计算回执保持不变，差额展示与证据使用同一份未舍入目录值。
        with localcontext() as precision:
            precision.prec = 60
            difference_value = (
                source_difference_value(difference["value"], metric, response)
                if difference else None
            )
        return {**response, "difference_value": difference_value,
                "metric_descriptor": metric, "comparison": label,
                "org_code": current["org_code"], "date": current["date"]}

    def _latest_valid_date(self, context, metric, start, end, result, *, retry=True):
        """覆盖只说明存在记录；有限回查实际数值，精确日期不会进入本方法。"""
        for attempt in range(5):
            latest = self._coverage(context, [metric["code"]], start, end, result, retry=retry)
            if not latest:
                return None
            day = date.fromisoformat(latest)
            checked = self._query(context, metric, [day])
            result["tasks"].extend(checked["tasks"])
            if checked["facts"] or checked.get("conflicts"):
                if attempt:
                    result["notices"].append(f"{metric['name']}较新记录无有效值，回查至{day}。")
                return day
            # 服务失败和预算耗尽不能伪装成无数据，保留真实错误。
            if not checked["tasks"] or any(
                item["status"] != "succeeded" or item["truncated"] for item in checked["tasks"]
            ):
                result["gaps"].extend(checked["gaps"])
                result["inquiry_issues"].append({
                    "stage": "query", "status": "unfinished", "metric_code": metric["code"],
                    "dates": [day.isoformat()],
                })
                return None
            end = date.fromordinal(day.toordinal() - 1)
            if start and end < start:
                return None
        result["gaps"].append(f"{metric['name']}连续记录无有效值，达到回查预算。")
        return None

    def _latest_common_date(self, context, proof):
        """共同覆盖只证明同日有记录；逐项核实源值，遇到查询失败不能跳到更早一天。"""
        metrics = {item["code"]: item for item in context["bindings"].values()}
        orgs = set(context["org_codes"])
        end = context["payload"].anchor_date or context["today"]
        for _ in range(5):
            latest = self._coverage(context, list(metrics), None, end, proof, match="all")
            if not latest:
                if not proof["inquiry_issues"]:
                    proof["gaps"].append("在所查范围内未找到全部机构和指标均有有效值的共同统计日。")
                return None
            day = date.fromisoformat(latest)
            for code, metric in metrics.items():
                checked = self._query(context, metric, [day])
                if (checked.get("conflicts") or not checked["tasks"]
                        or any(task["status"] != "succeeded" or task["truncated"]
                               for task in checked["tasks"])):
                    proof["gaps"].extend(checked["gaps"])
                    proof["gaps"].append(f"{metric['name']}在{day}的数值未能完整核实，暂无法判断最近共同统计日。")
                    proof["inquiry_issues"].append({
                        "stage": "query", "status": "unfinished", "metric_code": code,
                        "dates": [latest],
                    })
                    return None
                if {f["org_code"] for f in checked["facts"] if f["date"] == latest
                        and f["metric_code"] == code} != orgs:
                    break
            else:
                return day
            if day == date.min:
                break
            end = date.fromordinal(day.toordinal() - 1)
        proof["gaps"].append("已核查的共同记录日没有取得全部有效值，达到回查上限，更早日期尚未核实。")
        proof["inquiry_issues"].append({
            "stage": "coverage", "status": "unfinished", "reason": "budget",
        })
        return None

    def _aligned_values(self, context, metric, start, end, result, *, minimum):
        # 覆盖只给候选日，仍由正式数值回执确认有效机构。失败与缺数分开保留。
        match = "all" if minimum == len(context["org_codes"]) else "at_least_two"
        for _ in range(5):
            latest = self._coverage(context, [metric["code"]], start, end, result, match=match)
            if not latest:
                return []
            day = date.fromisoformat(latest)
            checked = self._query(context, metric, [day])
            result["tasks"].extend(checked["tasks"])
            if not checked["tasks"] or any(
                task["status"] != "succeeded" or task["truncated"] for task in checked["tasks"]
            ):
                result["gaps"].extend(checked["gaps"])
                result["inquiry_issues"].append({
                    "stage": "query", "status": "unfinished", "metric_code": metric["code"],
                    "dates": [latest],
                })
                return []
            if len({fact["org_code"] for fact in checked["facts"]}) >= minimum:
                result["fact_conflicts"].extend(checked.get("conflicts", []))
                return checked["facts"]
            if day <= (start or date.min):
                return []
            end = date.fromordinal(day.toordinal() - 1)
        result["gaps"].append(f"{metric['name']}未在回查预算内确认同日可比值。")
        result["inquiry_issues"].append({
            "stage": "coverage", "status": "unfinished", "reason": "budget",
            "metric_code": metric["code"],
        })
        return []

    def _observe_org_dates(self, context, step, result, *, align):
        """先批量取得各机构的有效值，再定向查需要对齐的指标。保留已取得的数据。"""
        payload = context["payload"]
        end = min(payload.end or payload.anchor_date or context["today"], context["today"])
        start = payload.start
        metrics = {context["bindings"][ref]["code"]: context["bindings"][ref]
                   for ref in step.metric_refs if ref in context["bindings"]}
        references = {context["bindings"][ref]["code"]: ref
                      for ref in step.metric_refs if ref in context["bindings"]}
        codes = list(metrics)
        orgs = context["org_codes"]
        by_metric = defaultdict(dict)
        uncertain = set()
        row_limit = self.execution.planner.max_limit
        for first in range(0, len(orgs), row_limit):
            org_batch = orgs[first:first + row_limit]
            batch_size = max(1, row_limit // len(org_batch))
            for offset in range(0, len(codes), batch_size):
                batch = codes[offset:offset + batch_size]
                label = "、".join(metrics[code]["name"] for code in batch)
                checked = self._query(
                    {**context, "org_codes": org_batch},
                    {**metrics[batch[0]], "name": label},
                    [end],
                    selection="latest_in_range" if start is not None else "latest", start=start,
                    end=end, metric_codes=batch,
                )
                result["tasks"].extend(checked["tasks"])
                result["fact_conflicts"].extend(checked.get("conflicts", []))
                for fact in checked["facts"]:
                    by_metric[fact["metric_code"]][fact["org_code"]] = fact
                if not checked["tasks"] or any(
                    task["status"] != "succeeded" or task["truncated"] for task in checked["tasks"]
                ):
                    uncertain.update((code, org) for code in batch for org in org_batch)
                    result["gaps"].extend(checked["gaps"])
                    result["inquiry_issues"].append({
                        "stage": "query", "status": "unfinished",
                        "metric_codes": batch, "org_codes": org_batch,
                    })
                for conflict in checked.get("conflicts", []):
                    if conflict.get("metric_code"):
                        uncertain.add((conflict["metric_code"], conflict["org_code"]))
                    else:
                        uncertain.update((code, conflict["org_code"]) for code in batch)
                if checked.get("conflicts"):
                    result["gaps"].extend(checked["gaps"])

        missing = defaultdict(list)
        for code, metric in metrics.items():
            latest = by_metric[code]
            selected = []
            if align and len(latest) >= 2:
                # 确认全组最近共同日优先；无法全组对齐时查两家及以上的最近有效日。
                available = {**context, "org_codes": list(latest)}
                if len({fact["date"] for fact in latest.values()}) == 1:
                    selected = list(latest.values())
                else:
                    issues = len(result["inquiry_issues"])
                    selected = self._aligned_values(
                        available, metric, start, end, result, minimum=len(latest),
                    )
                    if not selected and len(latest) > 2 and len(result["inquiry_issues"]) == issues:
                        selected = self._aligned_values(
                            available, metric, start, end, result, minimum=2,
                        )
            # 同一正式源值口径允许原值比较，沿用计算服务的单位和编码契约。
            facts = [
                fact for fact in selected if fact.get("unit") == metric.get("unit")
                and (metric.get("unit") not in {"%", "％"} or fact.get("value_encoding") == metric.get("value_encoding"))
            ] if comparison_encoding_confirmed(metric) else []
            aligned = {}
            if len(facts) >= 2:
                day = facts[0]["date"]
                names = "、".join(fact["org_name"] for fact in facts)
                result["observations"].append({
                    "type": "organization_comparison", "metric": code, "date": day,
                    "fact_refs": [fact["fact_id"] for fact in facts],
                    "text": f"{day}，{names}的{metric['name']}可按同日数据比较。",
                })
                aligned.update((fact["org_code"], fact) for fact in facts)
            chosen = {**latest, **aligned}
            result["facts"].extend({
                **fact, "binding_ref": references[code], "role": "current",
            } for fact in chosen.values())
            for org in orgs:
                if org not in chosen and (code, org) not in uncertain:
                    missing[org].append(metric["name"])
        result["gaps"].extend(
            f"{context['org_names'][org]}在所查期间未取得{'、'.join(names)}的有效值。"
            for org, names in missing.items()
        )
        # 同一查询可能先核验再被选中，正式回执仅登记一次。
        result["tasks"] = list({task["task_id"]: task for task in result["tasks"]}.values())
        return result

    def _monthly_dates(self, context, metric, start, end, result):
        dates, absent = [], []
        consecutive_timeouts = 0
        periods = month_ranges(start, end)
        inquiry = context["payload"].execution_mode == "inquiry"
        for first, last in periods:
            if inquiry and (time.monotonic() >= context["deadline"] or consecutive_timeouts >= 2):
                reason = ("连续两个月的覆盖查询连接失败或超时" if consecutive_timeouts >= 2
                          else "执行时间预算已用尽")
                result["gaps"].append(f"{metric['name']}：{reason}，未核实{first}至{end}的记录。")
                result["inquiry_issues"].append({
                    "stage": "coverage", "status": "unfinished", "metric_code": metric["code"],
                    "start": str(first), "end": str(end),
                })
                break
            previous_gaps = len(result["gaps"])
            issue_count = len(result["inquiry_issues"])
            # 下一月是独立查询，也能探测连接是否已恢复，无须每月在同一期间立即重试。
            day = self._latest_valid_date(context, metric, first, last, result,
                                          retry=len(periods) == 1)
            if day:
                dates.append(day)
            elif len(result["gaps"]) == previous_gaps:
                absent.append(first.strftime("%Y-%m"))
            temporary = any(issue.get("reason") == "transient"
                            for issue in result["inquiry_issues"][issue_count:])
            consecutive_timeouts = consecutive_timeouts + 1 if temporary else 0
        if absent:
            result["gaps"].append(f"{metric['name']}缺少月份：{'、'.join(absent)}；未补零或插值。")
        return dates

    def _execute_step(self, context, step):
        result = {
            "step_id": step.id,
            "method": step.method,
            "answers": step.answers,
            "facts": [],
            "calculations": [],
            "observations": [],
            "tasks": [],
            "gaps": [],
            "notices": [],
            "fact_conflicts": [],
            "inquiry_issues": (
                [{"stage": "catalog", "status": "source_changed"}]
                if context["state"].get("ignored_metric_refs") else []
            ),
        }
        payload, today = context["payload"], context["today"]
        missing_common_day = (payload.date_selection == "latest_common"
                              and context["common_day"] is None)
        if step.ranking_scope_step and not missing_common_day:
            parent = next(p for p in payload.plan.steps if p.id == step.ranking_scope_step)
            return self._execute_for_rank_members(context, step, parent, result)
        result["gaps"].extend(context["state"].get("step_gaps", {}).get(step.id, []))
        if context["state"].get("scope_gap"):
            result["gaps"].append(context["state"]["scope_gap"])
        if self.extensions_unavailable or getattr(context["semantics"], "extensions_unavailable", False):
            result["gaps"].append(
                "指标扩展语义配置暂不可用，取值依据正式指标目录，涉及扩展口径的结论须另行核对。"
            )
        if missing_common_day:
            result["gaps"].extend(context["state"]["common_selection"]["gaps"])
            result["inquiry_issues"].extend(context["state"]["common_selection"]["inquiry_issues"])
            if payload.organization_alignment == "strict_reference":
                return self._observe_org_dates(context, step, result, align=False)
            return result
        if payload.organization_alignment in {"per_metric", "independent"}:
            return self._observe_org_dates(
                context, step, result, align=payload.organization_alignment == "per_metric",
            )
        verified_filter_dates: dict[str, set[str]] = {}
        for reference in step.metric_refs:
            metric = context["bindings"].get(reference)
            if metric is None:
                continue
            if (time.monotonic() >= context["deadline"]
                    and payload.date_selection != "latest_common"):
                result["gaps"].append(f"{metric['name']}：执行时间预算已用尽。")
                result["inquiry_issues"].append({
                    "stage": "execution", "status": "unfinished", "metric_code": metric["code"],
                })
                continue
            gap_count = len(result["gaps"])
            end = min(payload.end or payload.anchor_date or today, today)
            start = payload.start
            latest = None
            if payload.date_selection == "latest_snapshot" or step.method == "trend" and not start:
                # “今年”限制查找范围；“最新一期所在年”须先找到有效值再确定年界。
                lower = (end.replace(month=1, day=1)
                         if payload.trend_months == "current_year" else None)
                latest = self._latest_valid_date(context, metric, lower, end, result)
            if payload.date_selection == "latest_common":
                dates = [context["common_day"]]
            elif payload.date_selection == "exact":
                dates = payload.dates or [payload.end]
            elif payload.date_selection == "all_in_range":
                dates = self._range_dates(context, metric, start, end, result)
            elif payload.date_selection == "latest_in_range":
                last = self._latest_valid_date(context, metric, start, end, result)
                dates = [last] if last else []
            elif step.method == "trend" or payload.date_selection == "available_in_range":
                # 指定按最新有值日回看时，未核实截止日就不能从今天逐月查起。
                if not start and (latest or not payload.trend_months):
                    end = latest or end
                    months = payload.trend_months or 3
                    start = (shift_month(end.replace(day=1), 1 - months)
                             if isinstance(months, int) else end.replace(month=1, day=1))
                    result["notices"].append(
                        f"{metric['name']}按最新有效日回看：{start}至{end}。"
                        if payload.trend_months else
                        "未指定趋势窗口，采用截至可用日期所在月的最近三个月；每月仅展示最后有效观测。"
                    )
                dates = self._monthly_dates(context, metric, start, end, result) if start else []
            else:
                dates = [latest] if latest else []
            if not dates:
                if len(result["gaps"]) == gap_count:
                    result["gaps"].append(f"{metric['name']}在目标范围没有可用记录。")
                continue
            query_dates = set(dates)
            comparison_dates = {}
            if step.method == "compare":
                for current in dates:
                    for comparison in step.comparisons:
                        comparison_day = (
                            shift_month(current, -1 if comparison == "mom" else -12)
                            if comparison != "ytd"
                            else date(current.year - 1, 12, 31)
                        )
                        comparison_dates[(current, comparison)] = comparison_day
                        query_dates.add(comparison_day)
            org_codes = context["org_codes"]
            row_limit = self.execution.planner.max_limit
            org_batches = [org_codes]
            if step.method == "filter":
                org_limit = max(1, min(row_limit, MAX_ORG_CODES))
                org_batches = [org_codes[i:i + org_limit]
                               for i in range(0, len(org_codes), org_limit)]
            # 每个子查询按机构数与日期数的乘积控制规模。
            batch_size = max(1, min(MAX_TARGET_DATES, row_limit // len(org_batches[0])))
            ordered = sorted(query_dates)
            batches = []
            truncated_dates = set()
            verified_dates = set(query_dates)
            # 最近有效日已逐日取过值，复用同机构范围的单日回执，即使预算随后用尽。
            checked_days = (set(dates) if len(org_batches) == 1
                            and payload.date_selection not in {"exact", "all_in_range"} else set())
            date_batches: list[list[date]] = []
            for already_checked, group in groupby(ordered, key=checked_days.__contains__):
                group_days = list(group)
                size = 1 if already_checked else batch_size
                date_batches.extend(group_days[i:i + size] for i in range(0, len(group_days), size))
            for days in date_batches:
                complete = True
                for codes in org_batches:
                    batch = self._query({**context, "org_codes": codes}, metric, days)
                    batches.append(batch)
                    tasks = batch["tasks"]
                    if any(task.get("truncated") for task in tasks):
                        truncated_dates.update(days)
                    if not tasks or any(task.get("status") != "succeeded"
                                        or task.get("truncated") is not False for task in tasks):
                        complete = False
                if not complete:
                    verified_dates.difference_update(days)
                    result["inquiry_issues"].append({
                        "stage": "query", "status": "unfinished", "metric_code": metric["code"],
                        "dates": [day.isoformat() for day in days],
                    })
            if step.method == "filter":
                verified_filter_dates[reference] = {str(day) for day in verified_dates}
            query = {name: [item for batch in batches for item in batch[name]]
                     for name in ("tasks", "gaps", "facts")}
            conflicts = [item for batch in batches for item in batch.get("conflicts", [])]
            conflict_coordinates = {(item["org_code"], item["stat_date"]) for item in conflicts}
            result["fact_conflicts"].extend(conflicts)
            checked_task_ids = {task["task_id"] for task in result["tasks"]}
            result["tasks"].extend(task for task in query["tasks"]
                                   if task["task_id"] not in checked_task_ids)
            result["gaps"].extend(query["gaps"])
            result["facts"].extend(
                [
                    {
                        **fact,
                        "binding_ref": reference,
                        "role": "current" if date.fromisoformat(fact["date"]) in dates else "base",
                    }
                    for fact in query["facts"]
                ]
            )
            current_facts = [
                fact for fact in query["facts"] if date.fromisoformat(fact["date"]) in dates
            ]
            for fact in current_facts:
                result["observations"].append(
                    {
                        "type": "value",
                        "metric": metric["code"],
                        "fact_refs": [fact["fact_id"]],
                        "text": (
                            f"{fact['org_name']}，{fact['date']}，{metric['name']}为"
                            f"{display_number(fact['value'], metric)}。"
                        ),
                    }
                )
            if len(context["org_codes"]) > 1:
                for day in dates:
                    if step.method == "filter" and str(day) not in verified_filter_dates[reference]:
                        # 查询失败或结果截断不能证明任一机构缺数。
                        continue
                    missing = set(context["org_codes"]) - {
                        fact["org_code"] for fact in current_facts if fact["date"] == str(day)
                    } - {
                        org for org, conflict_date in conflict_coordinates
                        if conflict_date == str(day)
                    }
                    if missing:
                        coverage_note = ""
                        if step.method == "filter":
                            coverage_note = "仅按有效数据判断筛选条件。"
                        elif (step.method == "ranking" and day not in truncated_dates
                              and not context["state"].get("scope_gap")):
                            coverage_note = "排名仅覆盖实际有数据的机构。"
                        result["gaps"].append(
                            f"{metric['name']}在{day}有{len(missing)}家机构未取得有效值。{coverage_note}"
                        )
            if step.method == "ranking" and not context["state"].get("scope_gap"):
                if len(context["org_codes"]) < 2:
                    result["gaps"].append(
                        "排名需要明确多个机构或授权集合；当前只有单一机构，已展示取值。"
                    )
                    continue
                for day in dates:
                    if day not in verified_dates:
                        result["gaps"].append(f"{metric['name']}在{day}尚未查完，无法确认该日排名。")
                        continue
                    if any(item["stat_date"] == str(day) for item in conflicts):
                        result["gaps"].append(
                            f"{metric['name']}在{day}的比较范围内存在数值冲突，暂无法确认该指标的排名。"
                        )
                        continue
                    rows = [fact for fact in current_facts if fact["date"] == str(day)]
                    reverse = step.position == "top"
                    if is_ordinal_metric(metric):
                        reverse = not reverse
                    # 同值始终按机构编码升序；不随榜单方向反转，保证重复查询稳定。
                    ranked = sorted(
                        sorted(rows, key=lambda fact: fact["org_code"]),
                        key=lambda fact: Decimal(fact["value"]),
                        reverse=reverse,
                    )[: step.top_n]
                    for index, fact in enumerate(ranked, 1):
                        result["observations"].append(
                            {
                                "type": "ranking",
                                "metric": metric["code"],
                                "rank": index,
                                "position": step.position,
                                "fact_refs": [fact["fact_id"]],
                                "comparison_fact_refs": [row["fact_id"] for row in rows],
                                "date": str(day), "org_code": fact["org_code"],
                                "text": (
                                    f"{day}，本次有数据的机构集合内"
                                    f"{'前' if step.position == 'top' else '后'}序第{index}位："
                                    f"{fact['org_name']}，取值"
                                    f"{display_number(fact['value'], metric)}；"
                                    f"本期参与{len(rows)}家，目标范围{len(context['org_codes'])}家，"
                                    "同值按机构编码排序；指标值排序不等于综合经营评价。"
                                ),
                            }
                        )
            if step.method == "compare":
                comparison_facts = {
                    (fact["org_code"], fact["date"]): fact for fact in query["facts"]
                }
                for current in current_facts:
                    for comparison in step.comparisons:
                        base_day = comparison_dates[
                            (date.fromisoformat(current["date"]), comparison)
                        ]
                        base = comparison_facts.get((current["org_code"], str(base_day)))
                        if not base:
                            if (current["org_code"], str(base_day)) not in conflict_coordinates:
                                result["gaps"].append(
                                    f"{metric['name']}缺少{base_day}的观测值，"
                                    f"无法用两期取值计算{current['date']}与该日的差额。"
                                )
                            continue
                        gap_count = len(result["gaps"])
                        calculation = self._calculate(
                            context, metric, current, base, comparison, step_result=result,
                        )
                        if not calculation:
                            if len(result["gaps"]) == gap_count:
                                result["gaps"].append(
                                    f"{metric['name']}单位或百分比数值编码不明，未计算差额或变化率。"
                                )
                            continue
                        result["calculations"].append(calculation)
                        difference = next(
                            item for item in calculation["results"] if item["name"] == "difference"
                        )
                        difference_value = calculation.get("difference_value", difference["value"])
                        direction = (
                            "增加"
                            if Decimal(difference_value) > 0
                            else "减少"
                            if Decimal(difference_value) < 0
                            else "持平"
                        )
                        difference_text = display_number(
                            difference_value, metric, difference=True
                        )
                        result["observations"].append(
                            {
                                "type": "comparison",
                                "metric": metric["code"],
                                "fact_refs": [current["fact_id"], base["fact_id"]],
                                "calculation_id": calculation["calculation_id"],
                                "direction": direction,
                                "text": (
                                    f"{current['org_name']}的{metric['name']}，"
                                    f"{current['date']}相对{base_day}观测值{direction}，差额"
                                    f"{difference_text}。"
                                    "这是同指标取值比较，未据此认定单月业务发生额或业务原因。"
                                ),
                            }
                        )
        if step.method == "filter":
            missing_binding = any(ref not in context["bindings"] for ref in step.metric_refs)
            if context["state"].get("scope_gap") or missing_binding:
                result["gaps"].append("机构范围或筛选指标尚未完整确认，无法确定符合条件的机构数。")
            else:
                filter_organizations(step, context, result, verified_filter_dates)
        if step.method == "structure":
            relation = next((
                item
                for item in context["semantics"].relations(list(context["bindings"].values()))
                if item["id"] == step.relation_id
            ), None)
            selected = {context["bindings"][ref]["code"] for ref in step.metric_refs
                        if ref in context["bindings"]}
            if not relation or not {relation["parent"], *relation["children"]} <= selected:
                return result
            structure_facts = {
                (fact["metric_code"], fact["org_code"], fact["date"]): fact
                for fact in result["facts"]
                if fact["role"] == "current"
            }
            for (code, org, day), parent in list(structure_facts.items()):
                if code != relation["parent"]:
                    continue
                for child_code in relation["children"]:
                    child = structure_facts.get((child_code, org, day))
                    if (
                        not child
                        or parent["unit"] != child["unit"]
                        or Decimal(parent["value"]) <= 0
                    ):
                        result["gaps"].append("分项与分母缺少同日同单位正值，未计算占比。")
                        continue
                    metric = next(
                        item for item in context["bindings"].values() if item["code"] == child_code
                    )
                    calculation = self._calculate(
                        context, metric, child, parent, "share", share=True, step_result=result,
                    )
                    if calculation:
                        result["calculations"].append(calculation)
                        share = calculation["results"][0]
                        result["observations"].append(
                            {
                                "type": "structure",
                                "metric": child_code,
                                "fact_refs": [child["fact_id"], parent["fact_id"]],
                                "calculation_id": calculation["calculation_id"],
                                "text": (
                                    f"{org}，{day}，{metric['name']}按审核关系"
                                    f"占分母的{share['display_value']}%；未假定分项互斥或完整。"
                                ),
                            }
                        )
        return result

    def _execute_for_rank_members(self, context, step, parent, result):
        completed = context["state"]["completed_steps"].get(parent.id, {})
        by_date = defaultdict(list)
        for row in completed.get("observations", []):
            if row["type"] == "ranking":
                by_date[row["date"]].append(row)
        if not by_date:
            result["gaps"].append("前置排名尚未取得可核验的榜单，无法确定榜内机构。")
            return result
        for day, members in by_date.items():
            codes = [row["org_code"] for row in members]
            at = date.fromisoformat(day)
            payload = context["payload"].model_copy(update={
                "date_selection": "exact", "start": at, "end": at, "dates": [at],
            })
            scoped = self._execute_step(
                {**context, "payload": payload, "org_codes": codes},
                step.model_copy(update={"ranking_scope_step": None}),
            )
            for observation in scoped["observations"]:
                if observation["type"] == "filter":
                    observation["ranking_step_id"] = parent.id
                    name = context["bindings"][parent.metric_refs[0]]["name"]
                    position = "前" if parent.position == "top" else "后"
                    observation["text"] = (
                        f"按{name}取{position}{parent.top_n}名作为筛选范围。{observation['text']}"
                    )
                    observation["fact_refs"] = list(dict.fromkeys(
                        [*members[0]["comparison_fact_refs"], *observation["fact_refs"]]
                    ))
            for field in ("facts", "calculations", "observations", "tasks", "gaps", "notices",
                          "fact_conflicts", "inquiry_issues"):
                result[field].extend(scoped[field])
        return result

    def _finish(self, context):
        state, payload = context["state"], context["payload"]
        prefix = context["run_id"].split(":")[1][:10]
        atoms: list[dict] = []
        observations: list[dict] = []
        rows, tasks, gaps = [], [], []
        fact_atoms: dict[str, dict] = {}
        filter_inputs: dict[str, list[str]] = {}
        for step in state["completed_steps"].values():
            gaps.extend(step["gaps"])
            tasks.extend(step["tasks"])
            for fact in step["facts"]:
                if fact["fact_id"] in fact_atoms:
                    owners = fact_atoms[fact["fact_id"]]["step_ids"]
                    if step["step_id"] not in owners:
                        owners.append(step["step_id"])
                    continue
                metric = context["bindings"][fact["binding_ref"]]
                ref = f"{prefix}.f{len(atoms) + 1}"
                display = display_number(fact["value"], metric)
                atoms.append(
                    {
                        "ref": ref,
                        "type": "fact",
                        "step_ids": [step["step_id"]],
                        "display": display,
                        "fact_id": fact["fact_id"],
                        "metric_code": fact["metric_code"],
                        "metric_name": metric["name"],
                        "org_name": fact["org_name"],
                        "org_code": fact["org_code"],
                        "date": fact["date"],
                        "value": fact["value"],
                        "unit": fact["unit"],
                        "value_policy": fact.get("value_policy", metric.get("value_policy")),
                        "metadata_version": metric["metadata_version"],
                    }
                )
                atom = atoms[-1]
                # 旧明细按 display 关联原行。问数只给模型另带正文的默认金额展示，不改行身份。
                if (payload.execution_mode == "inquiry" and atom["unit"] in MONEY_UNIT_SCALES
                        and atom["value_policy"] != "source_raw_v1"):
                    shown = format_value(atom, metric, None, user_display=True)
                    if shown:
                        atom["report_display"] = shown["display"]
                fact_atoms[fact["fact_id"]] = atom
                rows.append(
                    {
                        "metric_code": fact["metric_code"],
                        "metric_name": metric["name"],
                        "org_code": fact["org_code"],
                        "org_name": fact["org_name"],
                        "stat_date": fact["date"],
                        "metric_value": display,
                        "value_role": "分析时点" if fact["role"] == "current" else "比较基期",
                    }
                )
            for calculation in step["calculations"]:
                for item in calculation["results"]:
                    ref = f"{prefix}.c{len(atoms) + 1}"
                    value = (calculation.get("difference_value", item["value"])
                             if item["name"] == "difference" else item["value"])
                    display = (
                        display_number(
                            value, calculation["metric_descriptor"], difference=True
                        )
                        if item["name"] == "difference"
                        else f"{item['display_value']}{item['unit']}"
                    )
                    atoms.append(
                        {
                            "ref": ref,
                            "type": "calculation",
                            "step_ids": [step["step_id"]],
                            "display": display,
                            "calculation_id": calculation["calculation_id"],
                            "name": item["name"],
                            "value": value,
                            "unit": (calculation["metric_descriptor"]["unit"]
                                     if item["name"] == "difference" else item["unit"]),
                            # 升级前已完成的节点可重放；缺少新比较元数据时仅保留旧事实。
                            "date": (calculation.get("date")
                                     or calculation["inputs"].get("current", {}).get("date")),
                            "org_code": (
                                calculation.get("org_code")
                                or calculation["inputs"].get("current", {}).get("org_code")
                            ),
                            "comparison": calculation.get("comparison"),
                            "comparison_role": {
                                "difference": "difference", "change_rate": "rate",
                            }.get(item["name"]),
                            "metric_code": calculation["metric_descriptor"]["code"],
                            "metric_name": calculation["metric_descriptor"]["name"],
                            "input_fact_refs": [
                                fact["fact_id"] for fact in calculation["inputs"].values()
                            ],
                        }
                    )
            for observation in step["observations"]:
                ref = f"{prefix}.o{len(observations) + 1}"
                observations.append({**observation, "ref": ref, "step_id": step["step_id"]})
                atom = {"ref": ref, "type": "observation", "display": observation["text"],
                        "step_ids": [step["step_id"]]}
                if observation["type"] == "filter":
                    # 名单和家数依赖整个有效比较集合，未命中机构的事实也属于依据。
                    atom.update(judgment_kind="filter", date=observation["date"])
                    filter_inputs[ref] = observation["fact_refs"]
                if observation["type"] == "organization_comparison":
                    atom.update(
                        judgment_kind="organization_comparison", date=observation["date"],
                        metric_code=observation["metric"],
                        input_refs=[
                            fact_atoms[fact_id]["ref"] for fact_id in observation["fact_refs"]
                        ],
                    )
                if observation["type"] == "ranking":
                    compared = set(observation["comparison_fact_refs"])
                    inputs = [item["ref"] for item in atoms
                              if item.get("fact_id") in compared]
                    atom.update(judgment_kind="ranking", input_refs=inputs,
                                date=observation["date"], org_code=observation["org_code"],
                                rank=observation.get("rank"), position=observation.get("position"))
                atoms.append(atom)
        # 重放后步骤字典的物理顺序可变，跨步骤筛选须待所有排名事实编好引用再链接。
        for atom in atoms:
            if atom["ref"] in filter_inputs:
                atom["input_refs"] = [fact_atoms[fact_id]["ref"]
                                      for fact_id in filter_inputs[atom["ref"]]]
        # 同一份覆盖回执同时用于交付缺口与报告复核；服务故障和预算耗尽不能证明已查空。
        empty_match = {"any", "all"} if payload.date_selection == "latest_common" else {"any"}
        empty_coverages = [
            item for item in state.get("coverage", {}).values()
            if item.get("request", {}).get("match") in empty_match
            and item.get("date_count") == 0 and not item.get("dates")
            and not item.get("has_more") and not item.get("gaps")
        ]
        selection = state.get("common_selection", {})
        common_gap = None
        if (payload.date_selection == "latest_common" and not selection.get("day")
                and not selection.get("inquiry_issues") and len(selection.get("gaps", [])) == 1
                and any(item.get("scope") == "common" and item["request"].get("match") == "all"
                        for item in empty_coverages)):
            common_gap = selection["gaps"][0]

        dispositions = []
        for requirement in payload.plan.requirements:
            related = [
                step
                for step in state["completed_steps"].values()
                if requirement.id in step["answers"]
            ]
            status = (
                "pending"
                if requirement.deferred_reason
                else "gap"
                if not related
                else "partial"
                if any(step["gaps"] for step in related)
                else "completed"
            )
            reason = requirement.deferred_reason or requirement.gap_reason
            if (status == "partial" and not reason and common_gap
                    and all(step["gaps"] == [common_gap] and not step.get("inquiry_issues")
                            for step in related)):
                status, reason = "gap", common_gap
            dispositions.append(
                {
                    "id": requirement.id,
                    "question": requirement.question,
                    "status": status,
                    "reason": reason,
                    "step_ids": [step["step_id"] for step in related],
                }
            )
            if requirement.gap_reason:
                gaps.append(requirement.gap_reason)
        # 缺数也是已经执行覆盖检查后形成的证据，空表仍应能交付有引用的说明。
        for index, gap in enumerate(dict.fromkeys(gaps), 1):
            atoms.append({"ref": f"{prefix}.g{index}", "type": "gap", "display": gap})
        metrics = list({item["code"]: item for item in context["bindings"].values()}.values())
        limitations = list(
            dict.fromkeys(note for metric in metrics for note in metric["limitations"])
        )
        actual_dates = sorted({row["stat_date"] for row in rows if row["value_role"] == "分析时点"})
        # 保留覆盖检查的原始集合与分页边界；日期并集不能变成逐机构完整取数证明。
        coverage_checks = [
            {key: item[key] for key in (
                "request", "scope", "date_count", "earliest", "latest", "dates", "has_more", "gaps",
            ) if key in item}
            for item in state.get("coverage", {}).values() if item.get("request")
        ]
        evidence = {
            "kind": "analysis_evidence",
            "status": "succeeded",
            "delivery": "business_evidence_v1",
            "run_ref": context["run_id"],
            "scope_id": payload.calculation_context.scope_id,
            "execution_mode": payload.execution_mode,
            "conversation_id": payload.conversation_id,
            "method_version": METHOD_VERSION,
            "plan": payload.plan.model_dump(),
            "org_codes": context["org_codes"],
            "org_names": [context["org_names"][code] for code in context["org_codes"]],
            "date_selection": payload.date_selection,
            **({"organization_alignment": payload.organization_alignment}
               if payload.organization_alignment else {}),
            "requested_start": str(payload.start) if payload.start else None,
            "requested_end": str(payload.end) if payload.end else None,
            "actual_dates": actual_dates,
            "analysis_date": max(actual_dates) if actual_dates else None,
            "checked_on": str(payload.anchor_date or context["today"])
            if payload.date_selection == "latest_common" else str(context["today"]),
            "defaults_applied": (
                ["用户未指定机构，采用当前认证账户所属机构。"]
                if not payload.org_codes and not payload.organization_scope
                else []
            )
            + list(
                dict.fromkeys(
                    notice
                    for step in state["completed_steps"].values()
                    for notice in step.get("notices", [])
                )
            )
            + (
                [
                    "用户未指定日期或询问最近，按所选指标的实际覆盖选择最新观测；不同指标可能有不同截至日。"
                ]
                if payload.date_selection == "latest_snapshot"
                else []
            ),
            "metric_descriptors": metrics,
            # 从既有语义绑定提供后续入口；模型仍需规划，取数权限与实际覆盖照常校验。
            "followup_metrics": context["semantics"].comparison_candidates(
                [metric for metric in metrics if any(
                    atom.get("metric_code") == metric["code"] and atom["type"] == "fact"
                    for atom in atoms
                )]
            ),
            "evidence_items": atoms,
            "observations": observations,
            "rows": rows,
            "row_count": len(rows),
            "columns": ["metric_name", "org_name", "stat_date", "metric_value", "value_role"],
            "tasks": list({item["task_id"]: item for item in tasks}.values()),
            **({"coverage_checks": coverage_checks} if coverage_checks else {}),
            "empty_coverages": empty_coverages,
            **({"has_fact_conflicts": True} if any(
                step.get("fact_conflicts") for step in state["completed_steps"].values()
            ) else {}),
            "requirement_dispositions": dispositions,
            "gaps": list(dict.fromkeys(gaps)),
            **({"inquiry_issues": issues} if (issues := [
                issue for step in state["completed_steps"].values()
                for issue in step.get("inquiry_issues", [])
            ]) else {}),
            "limitations": limitations,
            "complete": all(item["status"] == "completed" for item in dispositions),
            "query_count": state["query_count"],
            "source_notice": (
                "数值来自项目当前配置的实际指标查询库，由既有基础查询与计算服务取得；"
                "指标定义来自正式目录。上游生产来源与批次一致性需另行核实。"
            ),
            "snapshot_notice": (
                "本次各查询回执不可变；查询库未提供统一批次标识，不能据此宣称跨查询为同一物理快照。"
            ),
            "public_answer": (
                f"已完成{len(rows)}条事实记录的查询，正在依据事实组织分析；请查看数据明细和缺口。"
            ),
        }

        if payload.organization_alignment == "strict_reference" and not selection.get("day"):
            evidence["common_date_status"] = "missing" if common_gap else "unverified"
        evidence["query_execution"] = query_execution_status(evidence, steps_complete=all(
            step.id in state["completed_steps"] for step in payload.plan.steps
        ))
        evidence["data_availability"] = analysis_data_status(evidence)
        evidence["result_completeness"] = result_completeness(evidence)
        return _with_ranking_counts(_with_calculated_percent_encoding(evidence, state))

    def _refresh_evidence(self, actor, state, semantics, bindings):
        """复核原始查询快照后复用原证据生成器；不改写旧运行或重放历史计算。"""
        state = deepcopy(state)
        evidence = state["result"]
        changed = {metric["code"] for metric in evidence["metric_descriptors"]
                   if bindings[metric["binding_ref"]]["metadata_version"]
                   != metric["metadata_version"]}

        def requery() -> NoReturn:
            raise ApplicationError(
                "ANALYSIS_METADATA_CHANGED",
                "历史指标编码已更新，原始事实或计算无法安全复用，"
                "请按原机构和日期重新查询这些指标。",
                status_code=409, details={"metric_codes": sorted(changed)},
            )

        # 旧长签名含检索词，同一指标可在不同步骤使用不同合法引用。
        # result 的目录按编码去重，补齐计划引用时仍逐一复核签名及原始版本。
        descriptors = {metric["code"]: metric for metric in evidence["metric_descriptors"]}
        ignored = set(state.get("ignored_metric_refs", []))
        plan_refs = {ref for step in state["request"]["plan"]["steps"]
                     for ref in step["metric_refs"]} - ignored
        for reference in plan_refs - bindings.keys():
            try:
                resolved = semantics.resolve(reference)
                code, version = resolved["code"], resolved["metadata_version"]
            except ApplicationError as exc:
                if exc.code != "ANALYSIS_METADATA_CHANGED":
                    raise
                details = exc.details if isinstance(exc.details, dict) else {}
                code, version = details.get("metric_code"), details.get("metadata_version")
            previous = descriptors.get(code)
            if not previous or previous["metadata_version"] != version:
                requery()
            semantics.refresh_snapshot_descriptor({**previous, "binding_ref": reference})
            bindings[reference] = bindings[previous["binding_ref"]]

        # 编码或正式口径变化会改变阈值归一化和命中集合，不能沿用已有判断。
        if any(ref in bindings and bindings[ref]["code"] in changed
               for step in state["request"]["plan"]["steps"] if step["method"] == "filter"
               for ref in step["metric_refs"]):
            requery()

        pages = {}
        task_ids = {task["task_id"] for task in evidence["tasks"]}
        for step in state["completed_steps"].values():
            if any(calculation["metric_descriptor"]["code"] in changed
                   or any(fact["metric_code"] in changed
                          for fact in calculation["inputs"].values())
                   for calculation in step["calculations"]):
                requery()
            facts = {}
            for fact in step["facts"]:
                if (fact["binding_ref"] not in plan_refs
                        or bindings[fact["binding_ref"]]["code"] != fact["metric_code"]):
                    requery()
                if fact["metric_code"] not in changed:
                    continue
                parts = fact["fact_id"].split(":")
                if (len(parts) != 4 or parts[0] != "fact" or parts[1] not in task_ids
                        or not parts[2].isdigit()):
                    requery()
                task_id, offset = parts[1], int(parts[2])
                page_key = (task_id, offset // 100 * 100)
                if page_key not in pages:
                    try:
                        pages[page_key] = self.tasks.get_task_result(
                            task_id, actor=actor, offset=page_key[1], limit=100,
                        )
                    except ApplicationError as exc:
                        if exc.code == "RESULT_SNAPSHOT_MISSING":
                            requery()
                        raise
                page = pages[page_key]
                original = next((item for item in page.facts
                                 if item["fact_id"] == fact["fact_id"]), None)
                if (page.status != "succeeded" or page.truncated or not original
                        or any(original.get(key) != fact.get(key)
                               for key in ("metric_code", "org_code", "org_name", "date",
                                           "value", "unit", "value_policy"))):
                    requery()
                fact.update(original)
                facts[fact["fact_id"]] = fact
            for observation in step["observations"]:
                if observation.get("metric") not in changed:
                    continue
                refs = observation.get("fact_refs", [])
                if observation["type"] != "value" or len(refs) != 1 or refs[0] not in facts:
                    requery()
                fact = facts[refs[0]]
                metric = bindings[fact["binding_ref"]]
                observation["text"] = (
                    f"{fact['org_name']}，{fact['date']}，{metric['name']}为"
                    f"{display_number(fact['value'], metric)}。"
                )
        # 仅在刷新旧快照的副本中转换趋势窗口，新请求仍按当前协议校验。
        request = state["request"]
        if "trend_window" in request:
            window = request.pop("trend_window")
            if "trend_months" in request or not (
                window == "year_to_date" or type(window) is int and 1 <= window <= MAX_TREND_MONTHS
            ):
                requery()
            request["trend_months"] = "latest_year" if window == "year_to_date" else window
        payload = AnalysisRequest.model_validate(request)
        for step in payload.plan.steps:
            step.metric_refs = list(dict.fromkeys(
                bindings[ref]["binding_ref"] for ref in step.metric_refs if ref not in ignored
            ))
        result = self._finish({
            "state": state, "payload": payload, "run_id": evidence["run_ref"],
            "org_codes": evidence["org_codes"],
            "org_names": dict(zip(evidence["org_codes"], evidence["org_names"], strict=True)),
            "bindings": bindings, "semantics": semantics,
            "today": date.fromisoformat(evidence["checked_on"]),
        })
        def indexed_atoms(source):
            observations = {item["ref"]: item for item in source["observations"]}
            indexed = {}
            refs = [atom["ref"] for atom in source["evidence_items"]]
            if len(refs) != len(set(refs)):
                requery()
            for atom in source["evidence_items"]:
                identity: tuple[object, ...]
                kind = atom["type"]
                owners = tuple(sorted(atom.get("step_ids", [])))
                if kind == "fact":
                    identity = (kind, atom["fact_id"], owners)
                elif kind == "calculation" and atom.get("calculation_id"):
                    identity = (kind, atom["calculation_id"], atom["name"], owners)
                elif kind == "observation" and atom["ref"] in observations:
                    identity = (kind, digest({
                        key: value for key, value in observations[atom["ref"]].items()
                        if key not in {"ref", "text"}
                    }))
                elif kind in {"gap", "scope"}:
                    identity = (kind, atom["display"])
                elif atom.get("compiler_version"):
                    # 编译判断在原子引用恢复后重新生成，不能继承临时编号生成的依赖。
                    continue
                else:
                    requery()
                if identity in indexed:
                    requery()
                indexed[identity] = atom
            return indexed

        # JSON 对象可能重排步骤，原 result 中已发布的引用才是身份依据。
        old_atoms, new_atoms = indexed_atoms(evidence), indexed_atoms(result)
        if old_atoms.keys() != new_atoms.keys():
            requery()
        references = {atom["ref"]: old_atoms[key]["ref"] for key, atom in new_atoms.items()}
        for key, atom in new_atoms.items():
            atom["ref"] = references[atom["ref"]]
            if "step_ids" in atom:
                atom["step_ids"] = old_atoms[key]["step_ids"]
            if "input_refs" in atom:
                if any(ref not in references for ref in atom["input_refs"]):
                    requery()
                atom["input_refs"] = [references[ref] for ref in atom["input_refs"]]
        for observation in result["observations"]:
            observation["ref"] = references[observation["ref"]]
        order = {atom["ref"]: index for index, atom in enumerate(evidence["evidence_items"])}
        result["evidence_items"].sort(key=lambda atom: order[atom["ref"]])
        result["observations"].sort(key=lambda item: order[item["ref"]])
        from ask_metric.application.verified_findings import attach_analysis_findings

        attach_analysis_findings(result)
        return result

    def report_evidence(self, actor, run_ref):
        try:
            return self.authorized_evidence(actor, run_ref)
        except ApplicationError as error:
            if error.code not in {"ANALYSIS_METADATA_CHANGED", "ANALYSIS_BINDING_INVALID"} or not error.details:
                raise
        return self.authorized_evidence(actor, run_ref, allow_partial=True)

    def authorized_evidence(self, actor, run_ref, *, allow_partial=False):
        state = self._read_run(actor, run_ref)
        if state["status"] != "completed":
            raise ApplicationError(
                "ANALYSIS_RUNNING", "分析尚未完成，不能读取为成功结果。", status_code=409
            )
        evidence = state["result"]
        for task in evidence["tasks"]:
            self.tasks.get_task(task["task_id"], actor=actor)
        semantics = self.semantics(actor, metric_codes={
            metric["code"] for metric in evidence["metric_descriptors"]
        })
        bindings, withdrawn = {}, {}
        for metric in evidence["metric_descriptors"]:
            try:
                bindings[metric["binding_ref"]] = semantics.refresh_snapshot_descriptor(metric)
            except ApplicationError as error:
                details = error.details if isinstance(error.details, dict) else {}
                codes = details.get("metric_codes", [details.get("metric_code")])
                if (not allow_partial or evidence.get("execution_mode") != "inquiry"
                        or error.code not in {"ANALYSIS_METADATA_CHANGED", "ANALYSIS_BINDING_INVALID"}
                        or metric["code"] not in codes):
                    raise
                withdrawn[metric["code"]] = metric["name"]
        if withdrawn:
            # 正文引用必须保持原身份。混合口径变化时撤下待刷新项，避免旧格式重新进入正文。
            withdrawn.update({
                metric["code"]: metric["name"] for ref, metric in bindings.items()
                if ref != metric["binding_ref"]
            })
            evidence = _project_current_metric_evidence(evidence, withdrawn)
        elif any(ref != metric["binding_ref"] for ref, metric in bindings.items()):
            evidence = self._refresh_evidence(actor, state, semantics, bindings)
        return _with_ranking_counts(_with_calculated_percent_encoding(evidence, state))

    def run_status(self, actor, key, conversation_id):
        run_id = "analysis:" + digest({"actor": actor.user_id or actor.subject, "key": key})[:56]
        state = self._read_run(actor, run_id)
        if state["request"]["conversation_id"] != conversation_id:
            raise ApplicationError(
                "ANALYSIS_RUN_NOT_FOUND", "分析运行不存在或无权读取。", status_code=404
            )
        if state["status"] == "completed":
            return {"status": "succeeded", "evidence": self.authorized_evidence(actor, run_id)}
        return {"status": state["status"], "run_ref": run_id}


def _with_calculated_percent_encoding(evidence, state):
    """内置比较的新旧回执共用计算器的展示契约；金额差额仍使用原指标的单位。"""
    pending = [atom for atom in evidence.get("evidence_items", [])
               if atom.get("type") == "calculation" and atom.get("unit") == "%"
               and atom.get("calculation_id") and "value_encoding" not in atom
               and "value_policy" not in atom]
    if not pending:
        return evidence
    # value 是公式原值，只有 display_value 已乘 100。旧回执缺少原计算结果时不推断。
    calculator_values = {
        (calculation["calculation_id"], item["name"], item["value"], f"{item['display_value']}%")
        for step in state.get("completed_steps", {}).values()
        for calculation in step.get("calculations", []) if calculation.get("calculation_id")
        for item in calculation.get("results", [])
        if item.get("display") == "percent" and item.get("unit") == "%" and item.get("name")
        and item.get("value") is not None and item.get("display_value") is not None
    }
    confirmed = {atom["ref"] for atom in pending
                 if (atom["calculation_id"], atom.get("name"), atom.get("value"),
                     atom.get("display")) in calculator_values}
    if not confirmed:
        return evidence
    return {**evidence, "evidence_items": [
        {**atom, "value_policy": "derived_v1", "value_encoding": "ratio"}
        if atom["ref"] in confirmed else atom for atom in evidence["evidence_items"]
    ]}


def _ranking_statistics(metric: dict, group: list[dict], values: list[Decimal]) -> dict[str, dict]:
    """按整组有数机构的原值算分布。各行比率缺少权重，不给出均值冒充合并比率。"""
    unit = metric.get("unit")
    encoding = metric.get("value_encoding")
    ratio = (
        unit in {"%", "％"} and encoding in {"percent", "ratio"}
        and metric.get("value_basis") == "当日数"
        and not (metric.get("analysis_hint") or {}).get("comparison_role")
    )
    if (unit not in MONEY_UNIT_SCALES and not ratio
            or metric.get("value_policy") == "source_raw_v1"
            or any(f.get("unit") != unit or f.get("value_policy") == "source_raw_v1"
                   or f.get("metadata_version") != metric.get("metadata_version")
                   or f.get("value_encoding", encoding) != encoding
                   for f in group)):
        return {}

    def display(value: Decimal, *, difference: bool = False) -> str:
        if ratio:
            return display_number(str(value), metric, difference=difference)
        shown = format_value({"type": "calculation", "unit": unit, "value": value}, {}, None)
        return shown["display"] if shown else display_number(str(value), metric)

    with localcontext() as ctx:
        ctx.prec = max(60, max(v.adjusted() for v in values)
                       - min(int(v.as_tuple().exponent) for v in values) + 12)
        n = len(values)
        median = (values[(n - 1) // 2] + values[n // 2]) / 2
        benchmarks = {"median": median}
        total = None if ratio else sum(values, Decimal(0))
        if total is not None:
            benchmarks["mean"] = total / n
        displays = {key: display(value) for key, value in benchmarks.items()}
        result = {}
        for fact in group:
            value = Decimal(fact["value"])
            stats = displays.copy()
            for key, benchmark in benchmarks.items():
                stats[f"difference_from_{key}"] = display(value - benchmark, difference=True)
            if total is not None and n > 1:
                # 每家机构在完整样本中只出现一次，剔除本行仍保留同值的其他机构。
                others = (total - value) / (n - 1)
                stats["mean_excluding_self"] = display(others)
                stats["difference_from_mean_excluding_self"] = display(
                    value - others, difference=True,
                )
            result[fact["fact_id"]] = stats
        return result


def _with_ranking_counts(evidence):
    """用已签发排名的完整比较集合核算，历史回读不直接采用缓存的展示值。"""
    rankings = [o for o in evidence.get("observations", []) if o["type"] == "ranking"]
    if not rankings:
        return evidence
    atoms = {a["ref"]: a for a in evidence["evidence_items"]}
    facts = {a["fact_id"]: a for a in atoms.values() if a.get("fact_id") and a["type"] == "fact"}
    metrics = {m["code"]: m for m in evidence.get("metric_descriptors", [])}
    distributions: dict[
        tuple[str, str, str, tuple[str, ...]],
        tuple[list[Decimal], set[str], dict[str, dict]] | None,
    ] = {}
    counts = {}
    for row in rankings:
        if not row.get("metric") or not row.get("comparison_fact_refs") or not row.get("fact_refs"):
            continue
        key = (row.get("step_id"), row["metric"], row["date"], tuple(row["comparison_fact_refs"]))
        atom = atoms.get(row["ref"], {})
        if key not in distributions:
            step, metric, day, ids = key
            group = [facts[i] for i in ids if i in facts]
            # 旧记录只有在该日指标的查询完整且原值能逐行还原时才补签比较。
            tasks = []
            for task in evidence.get("tasks", []):
                spec = task.get("request") or {}
                period = spec.get("time") or {}
                if (metric in spec.get("metric_codes", []) and
                        (period.get("start") or "") <= day <= (period.get("end") or "") and
                        (not period.get("dates") or day in period["dates"])):
                    tasks.append(task)
            target = set(evidence.get("org_codes", []))
            requested = {org for t in tasks for org in t["request"].get("org_codes", [])}
            members = {
                f["fact_id"] for f in facts.values()
                if step in (f.get("step_ids") or []) and f["metric_code"] == metric
                and f["date"] == day and f.get("value") is not None and f.get("role") != "base"
            }
            if (target and target <= requested
                    and all(t.get("status") == "succeeded" and t.get("truncated") is False
                            for t in tasks)
                    and len(group) == len(ids) == len({f["org_code"] for f in group})
                    and {f["org_code"] for f in group} <= target
                    and (not members or members == set(ids))
                    and all(f["metric_code"] == metric and f["date"] == day for f in group)):
                try:
                    values = [Decimal(f["value"]) for f in group]
                except (InvalidOperation, ValueError, TypeError):
                    values = []
                if values and all(v.is_finite() for v in values):
                    values.sort()
                    stats = (
                        _ranking_statistics(metrics.get(metric, {}), group, values)
                        if members else {}
                    )
                    distributions[key] = values, {f["ref"] for f in group}, stats
            distributions.setdefault(key, None)
        distribution = distributions[key]
        if not distribution or len(row["fact_refs"]) != 1:
            continue
        values, refs, stats = distribution
        fact = facts.get(row["fact_refs"][0], {})
        if (atom.get("judgment_kind") != "ranking" or set(atom.get("input_refs", [])) != refs
                or fact.get("ref") not in refs or fact["org_code"] != row["org_code"]):
            continue
        value = Decimal(fact["value"])
        lo, hi = bisect_left(values, value), bisect_right(values, value)
        counts[row["ref"]] = {"higher_count": len(values) - hi, "lower_count": lo,
                              "equal_count": hi - lo, **stats.get(fact["fact_id"], {})}
    rank_refs = {row["ref"] for row in rankings}

    def refreshed(item: dict) -> dict:
        if item["ref"] not in rank_refs:
            return item
        cleaned = item.copy()
        for field in (*RANK_COUNT_FIELDS, *RANK_VALUE_FIELDS):
            cleaned.pop(field, None)
        return {**cleaned, **counts.get(item["ref"], {})}

    return {**evidence, **{
        field: [refreshed(item) for item in evidence[field]]
        for field in ("observations", "evidence_items")
    }}


def _project_current_metric_evidence(evidence, withdrawn):
    """复核后只投影仍可使用的事实和完整依据链，旧事实引用不重新编号。"""
    atoms = evidence["evidence_items"]
    facts = [atom for atom in atoms if atom["type"] == "fact"]
    fact_ids = {fact["fact_id"] for fact in facts if fact["metric_code"] not in withdrawn}
    observations = {
        item["ref"]: item for item in evidence["observations"]
        if item.get("metric") not in withdrawn
        and set(item.get("fact_refs", [])) <= fact_ids
        and set(item.get("comparison_fact_refs", [])) <= fact_ids
    }
    kept = {
        atom["ref"]: atom for atom in atoms
        if atom.get("metric_code") not in withdrawn
        and set(atom.get("input_fact_refs", [])) <= fact_ids
        and atom["type"] != "gap"
        and (atom["type"] != "observation" or atom["ref"] in observations)
    }
    while dangling := {
        ref for ref, atom in kept.items() if set(atom.get("input_refs", [])) - kept.keys()
    }:
        for ref in dangling:
            del kept[ref]
    rows = [
        row for atom, row in zip(facts, evidence["rows"], strict=True)
        if atom["ref"] in kept
    ]
    dates = sorted({row["stat_date"] for row in rows if row["value_role"] == "分析时点"})
    notice = f"{'、'.join(withdrawn.values())}的正式口径或目录已变更，本轮无法复核相关数据和结论。"

    def unaffected(item):
        return not withdrawn.keys() & set(item.get("request", {}).get("metric_codes", []))

    return {
        **evidence,
        "evidence_items": list(kept.values()),
        "withdrawn_refs": sorted({atom["ref"] for atom in atoms} - kept.keys()),
        "observations": [item for ref, item in observations.items() if ref in kept],
        "metric_descriptors": [
            metric for metric in evidence["metric_descriptors"] if metric["code"] not in withdrawn
        ],
        "tasks": [task for task in evidence["tasks"] if unaffected(task)],
        "coverage_checks": [item for item in evidence.get("coverage_checks", []) if unaffected(item)],
        "empty_coverages": [item for item in evidence.get("empty_coverages", []) if unaffected(item)],
        "inquiry_issues": [*evidence.get("inquiry_issues", []), {
            "stage": "evidence", "status": "source_changed", "metric_codes": sorted(withdrawn),
        }],
        "rows": rows, "row_count": len(rows), "actual_dates": dates,
        "analysis_date": max(dates, default=None), "complete": False,
        # 旧缺口没有逐项身份，不能直接当成变更后的缺数证据。
        "gaps": [notice],
    }
