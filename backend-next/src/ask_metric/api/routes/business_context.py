"""业务字段事实接口：复用启用目录与权限，禁止调用自然语言模型或执行指标 SQL。"""

from datetime import date, datetime
from typing import Annotated, Literal
from zoneinfo import ZoneInfo

from fastapi import APIRouter, Depends, HTTPException
from pydantic import (
    BaseModel,
    ConfigDict,
    Field,
    StringConstraints,
    model_validator,
)

from ask_metric.api.dependencies import require_actor
from ask_metric.api.routes.catalogs import get_overview_permissions, get_overview_settings, get_uow
from ask_metric.application.field_resolution import (
    OrganizationMember,
    OrganizationSource,
    organization_result,
    resolve_catalog_field,
    resolve_date_field,
    resolve_organization_members,
    source_calendar_constraints,
    source_organization_codes,
)
from ask_metric.application.goal_facts import inspect_goal
from ask_metric.application.metric_candidates import metric_candidate_index
from ask_metric.application.organization_query_scope import resolve_query_scope
from ask_metric.application.ports import PermissionDeniedError, ScopedOrganizationPermissionService
from ask_metric.application.requests import ActorContext
from ask_metric.core.config import Settings
from ask_metric.domain.basic_query import BasicQuerySpec
from ask_metric.domain.organization_scope import (
    AuthorizedCohortScope,
    ChildrenOfScope,
    OrganizationScopeError,
    cohort_source_candidate,
    is_authorized_cohort_source,
)
from ask_metric.infrastructure.db.org_hierarchy import SqlAlchemyOrgHierarchyProvider
from ask_metric.infrastructure.db.unit_of_work import SqlAlchemyUnitOfWork

router = APIRouter(prefix="/api/v1/business-context", tags=["business-context"])
# 与语义提议的businessText边界一致，完整多指标表达不能被单名称的旧长度限制截断。
RawName = Annotated[str, StringConstraints(strip_whitespace=True, min_length=1, max_length=4000)]


class SuggestedOrganization(BaseModel):
    """agent-service 模型推断的机构建议；code/name 至少其一，服务端独立复核。"""
    model_config = ConfigDict(extra="forbid")
    code: Annotated[str, StringConstraints(strip_whitespace=True, max_length=255)] | None = None
    name: Annotated[str, StringConstraints(strip_whitespace=True, max_length=255)] | None = None
    excerpt: str | None = Field(default=None, max_length=4000)

    @model_validator(mode="after")
    def code_or_name_required(self) -> "SuggestedOrganization":
        if not (self.code or self.name):
            raise ValueError("suggested 元素的 code/name 至少其一为非空字符串")
        return self


class ModelCalendarValue(BaseModel):
    """模型直接换算的日期值；字符串原样接收，由 validate_calendar_value 复核，不做隐式日期转换。"""
    model_config = ConfigDict(extra="forbid")
    start: str = Field(min_length=1, max_length=64)
    end: str = Field(min_length=1, max_length=64)
    dates: list[str] | None = Field(default=None, max_length=100)


CalendarUnit = Literal["day", "week", "month", "quarter", "year"]


class CalendarWindow(BaseModel):
    model_config = ConfigDict(extra="forbid", strict=True)
    unit: CalendarUnit
    count: int = Field(ge=1, le=3660)
    include_current: bool = True
    end: str | None = Field(default=None, max_length=10)


class CalendarShift(BaseModel):
    model_config = ConfigDict(extra="forbid", strict=True)
    unit: CalendarUnit
    shift: int = Field(ge=-3660, le=3660)
    # 基期由 Agent 从已重新鉴权的历史目标绑定，模型不能填写。
    base: ModelCalendarValue


class ResolveFieldRequest(BaseModel):
    model_config = ConfigDict(extra="forbid")
    entity: Literal["metric", "organization", "date"]
    raw_values: list[RawName] = Field(default_factory=list, max_length=100)
    suggested: list[SuggestedOrganization] | None = Field(default=None, max_length=100)
    reference_year: int | None = Field(default=None, ge=1, le=9999)
    business_date: date | None = None
    source_question: str | None = Field(default=None, min_length=1, max_length=8000)
    model_value: ModelCalendarValue | CalendarWindow | CalendarShift | None = None

    @model_validator(mode="after")
    def raw_values_or_suggested_required(self) -> "ResolveFieldRequest":
        # 建议通道只属于机构；指标/日期仍须有原值，避免空指标被误标为 resolved。
        if self.entity != "organization" and not self.raw_values:
            raise ValueError("metric/date 必须提供非空 raw_values")
        if not self.raw_values and not self.suggested:
            raise ValueError("raw_values 与 suggested 至少其一非空")
        return self


class MetricMentionsRequest(BaseModel):
    model_config = ConfigDict(extra="forbid")
    question: str = Field(min_length=1, max_length=8000)


class HistoricalGoalSource(BaseModel):
    model_config = ConfigDict(extra="forbid")
    spec: BasicQuerySpec


class HistoricalGoalContext(BaseModel):
    model_config = ConfigDict(extra="forbid")
    conversation_id: str = Field(min_length=1, max_length=128)
    session_id: str = Field(min_length=1, max_length=128)
    sources: list[HistoricalGoalSource] = Field(min_length=1, max_length=100)


class InspectGoalRequest(MetricMentionsRequest):
    business_date: date
    reference_year: int | None = Field(default=None, ge=1, le=9999)
    history: HistoricalGoalContext | None = None


@router.post("/inspect-goal")
def inspect_business_goal(
    payload: InspectGoalRequest,
    actor: Annotated[ActorContext, Depends(require_actor)],
    uow: Annotated[SqlAlchemyUnitOfWork, Depends(get_uow)],
    permissions: Annotated[ScopedOrganizationPermissionService, Depends(get_overview_permissions)],
) -> dict:
    with uow:
        metrics = uow.metric_catalog.list_enabled()
        organizations = uow.organization_catalog.list_enabled()
        if payload.history:
            if uow.conversations.get_owned(payload.history.conversation_id, actor.user_id) is None:
                raise HTTPException(status_code=404, detail="历史任务会话不可读取")
    visible = _authorized_organization_items(organizations, actor=actor, permissions=permissions)
    return inspect_goal(
        payload.question, payload.business_date, metrics, visible,
        reference_year=payload.reference_year,
    )


class ResolveCohortRequest(AuthorizedCohortScope):
    source_text: RawName
    verify_source: bool = False
    source_question: str | None = Field(default=None, min_length=1, max_length=8000)


class ResolveChildrenRequest(BaseModel):
    model_config = ConfigDict(extra="forbid")
    kind: Literal["children_of"]
    parent_name: RawName
    source_text: RawName


ResolveScopeRequest = Annotated[
    ResolveCohortRequest | ResolveChildrenRequest, Field(discriminator="kind")
]


def get_scope_hierarchy(
    settings: Annotated[Settings, Depends(get_overview_settings)],
) -> SqlAlchemyOrgHierarchyProvider:
    return SqlAlchemyOrgHierarchyProvider(
        root_level=settings.sit_org_head_office_hier_code,
        cohort_level=settings.sit_org_legal_entity_hier_code,
    )


@router.post("/resolve-scope")
def resolve_scope(
    payload: ResolveScopeRequest,
    actor: Annotated[ActorContext, Depends(require_actor)],
    uow: Annotated[SqlAlchemyUnitOfWork, Depends(get_uow)],
    permissions: Annotated[ScopedOrganizationPermissionService, Depends(get_overview_permissions)],
    hierarchy: Annotated[SqlAlchemyOrgHierarchyProvider, Depends(get_scope_hierarchy)],
) -> dict:
    """模型声明范围类型；Agent 绑定原文，后端按正式层级和当前权限解析成员。"""
    metadata = {}
    if isinstance(payload, ResolveCohortRequest) and payload.verify_source:
        if (
            (payload.source_question and payload.source_text not in payload.source_question)
            or not is_authorized_cohort_source(payload.cohort, payload.source_text)
        ):
            candidate = cohort_source_candidate(payload.source_question or "")
            return {
                "status": "needs_confirmation",
                **({"metadata": {"cohort_source_candidate": candidate}} if candidate else {}),
            }
        metadata = {"cohort_source_verified": True}
    with uow:
        organizations = uow.organization_catalog.list_enabled()
        snapshot = hierarchy.snapshot()
    try:
        if payload.kind == "authorized_cohort":
            scope = AuthorizedCohortScope(kind=payload.kind, cohort=payload.cohort,
                                          exclude_codes=payload.exclude_codes)
        else:
            allowed = permissions.authorized_org_codes(
                actor=actor, available_org_codes={node.code for node in snapshot.nodes},
                hierarchy_snapshot=snapshot, require_full_scope=True,
            )
            parent = resolve_catalog_field(
                "organization", [payload.parent_name],
                [item for item in organizations if item.code in allowed],
            )
            if parent["status"] != "resolved":
                return parent
            scope = ChildrenOfScope(kind=payload.kind, parent_code=parent["value"]["codes"][0])
        value = resolve_query_scope(
            scope=scope, actor=actor, organizations=organizations,
            permissions=permissions, hierarchy=hierarchy, snapshot=snapshot,
        )
        return {
            "status": "resolved", "value": value, **({"metadata": metadata} if metadata else {}),
        }
    except PermissionDeniedError as error:
        raise OrganizationScopeError("PERMISSION_DENIED", "无法确认当前账号的机构权限") from error


@router.post("/metric-mentions")
def metric_mentions(
    payload: MetricMentionsRequest,
    actor: Annotated[ActorContext, Depends(require_actor)],
    uow: Annotated[SqlAlchemyUnitOfWork, Depends(get_uow)],
    include_fuzzy_candidates: bool = True,
) -> dict:
    """对完整原文匹配启用目录，不调用模型、不执行指标 SQL。取数权限仍在执行层校验。"""
    with uow:
        items = uow.metric_catalog.list_enabled()
    return {"mentions": metric_candidate_index(items).mentions(
        payload.question, include_fuzzy_candidates=include_fuzzy_candidates,
    )}


def _authorized_organization_items(
    items: list,
    *,
    actor: ActorContext,
    permissions: ScopedOrganizationPermissionService,
) -> list:
    """机构目录按当前账号权限过滤；resolve-field 与 org-catalog 共用同一规则。"""
    if not items:
        return items
    try:
        allowed = permissions.authorized_org_codes(
            actor=actor, available_org_codes={item.code for item in items},
        )
    except PermissionDeniedError as error:
        raise HTTPException(status_code=403, detail="无权解析机构范围") from error
    return [item for item in items if item.code in allowed]


@router.get("/org-catalog")
def org_catalog(
    actor: Annotated[ActorContext, Depends(require_actor)],
    uow: Annotated[SqlAlchemyUnitOfWork, Depends(get_uow)],
    permissions: Annotated[ScopedOrganizationPermissionService, Depends(get_overview_permissions)],
) -> dict:
    """供 agent-service 注入模型上下文的机构目录；别名已合并派生短称。"""
    with uow:
        items = _authorized_organization_items(
            uow.organization_catalog.list_enabled(), actor=actor, permissions=permissions,
        )
    return {"items": [
        {"code": item.code, "name": item.name, "aliases": list(item.aliases)}
        for item in items
    ]}


def _project_organization_members(
    members: list[OrganizationMember],
    candidates: list[dict],
    raw_values: list[str],
    allowed: set[str],
    source: OrganizationSource,
) -> list[dict]:
    """完整命中仍整批鉴权。混合结果仅保留当前账号可见的身份、候选及其依据。"""
    visible = [hit for hit in candidates if hit["code"] in allowed]
    visible_indices = {hit["metadata"]["rawValueIndex"] for hit in visible}
    complete = all(m["status"] == "resolved" for m in members)
    for index, member in enumerate(members):
        if member["status"] == "resolved":
            if member["code"] in allowed:
                continue
            if complete:
                raise OrganizationScopeError("PERMISSION_DENIED", "当前账号无权查询所选机构")
            # 不向下游传播模型补出的隐藏编码或正式名，只保留用户确实输入的原称。
            raw = raw_values[index] if raw_values else ""
            if source.question and not source.contains(raw):
                raw = ""
        elif index in visible_indices:
            continue
        else:
            raw = member["rawValue"]
        members[index] = OrganizationMember(rawValueIndex=index, rawValue=raw, status="not_found")
    return visible


def _ground_suggestions(
    members: list[OrganizationMember],
    candidates: list[dict],
    suggested: list[dict],
    source: OrganizationSource,
    all_items: list,
    items: list,
) -> bool:
    """纯建议输入按自己的原文摘录核对。不能借用同一批其他建议的机构依据。"""
    visible = {item.code: item for item in items}
    needs_confirmation = False
    for member, hint in zip(members, suggested, strict=True):
        if member["status"] != "resolved":
            continue
        excerpt = hint.get("excerpt") or ""
        grounded = []
        if source.contains(excerpt):
            grounded = source_organization_codes(excerpt, all_items, allow_typo=True)
        if grounded == [member["code"]]:
            member["source_excerpt"] = excerpt
            continue
        if len(suggested) == 1 and len(grounded) == 1 and grounded[0] in visible:
            # 保留单条建议与原话冲突时按唯一原文身份纠正的行为。
            item = visible[grounded[0]]
            member["code"] = item.code
            member["name"] = item.name
            member.pop("from_suggestion", None)
            member["match_kind"] = "corrected"
            member["source_excerpt"] = excerpt
            continue
        index = member["rawValueIndex"]
        for code in dict.fromkeys([*grounded, member["code"]]):
            if code in visible:
                candidates.append({
                    "code": code, "value": visible[code].name, "preferred": code in grounded,
                    "metadata": {"rawValueIndex": index},
                })
        members[index] = OrganizationMember(
            rawValueIndex=index, rawValue=member["rawValue"], status="needs_confirmation",
        )
        needs_confirmation = True
    return needs_confirmation


def _bind_organization_sources(
    members: list[OrganizationMember],
    raw_values: list[str],
    source: OrganizationSource,
    all_items: list,
    allowed: set[str],
    metadata: dict,
) -> None:
    # 保留原问整体覆盖，但它只用于检查遗漏，不能证明各槽位的来源。
    codes = sorted(source.codes & allowed)
    for raw in raw_values:
        if source.contains(raw):
            codes.extend(source_organization_codes(raw, all_items, allow_typo=True))
    source_codes = list(dict.fromkeys(code for code in codes if code in allowed))
    metadata["source_codes"] = source_codes
    if not raw_values:
        return
    for member in members:
        raw = member["rawValue"]
        if member.get("match_kind") == "exact":
            terms = source.excerpts.get(member["code"], set())
            if raw in terms:
                member["source_excerpt"] = raw
            elif terms:
                # 这些摘录已各自唯一指向同一编码，多个登记别名不会造成身份歧义。
                member["source_excerpt"] = min(
                    terms, key=lambda s: (source.question.index(s), -len(s)),
                )
        elif source.contains(raw):
            member["source_excerpt"] = raw

    pending = {m["source_excerpt"] for m in members
               if m["status"] != "resolved" and m.get("source_excerpt")}
    nested = source.only_in_pending(pending) & allowed
    if nested:
        metadata["pending_source_codes"] = sorted(nested)

    # 模型预先纠错、原值均非原话时，仅回查缺少依据的成员，不覆盖已匹配的简称。
    if (any(m["status"] != "resolved" for m in members)
            or any(raw in source.question for raw in raw_values)):
        return
    missing = {m["code"] for m in members} - set(source_codes)
    if not missing:
        return
    by_code = source.typo_excerpts(all_items, missing)
    if by_code.keys() != missing or any(len(values) != 1 for values in by_code.values()):
        return
    for member in members:
        if member["code"] in by_code:
            member["match_kind"] = "corrected"
            member["source_excerpt"] = next(iter(by_code[member["code"]]))
            metadata.setdefault("rawExcerpt", member["source_excerpt"])
    metadata.update(
        extractedRawValues=[m.get("source_excerpt", m["rawValue"]) for m in members],
        hint_source_bound=True, source_codes=[*source_codes, *sorted(missing)],
    )


def _resolve_organization_field(
    raw_values: list[str],
    *,
    suggested: list[dict] | None,
    source_question: str | None,
    all_items: list,
    items: list,
    unavailable_references: frozenset[str] = frozenset(),
    source_items: list | None = None,
) -> dict:
    """resolve-field 的机构解析、来源摘录和权限投影。"""
    submitted_raw_values = list(raw_values)
    raw_values = list(raw_values)
    source = OrganizationSource(source_question or "", source_items or all_items,
                                unavailable_references)
    allowed = {item.code for item in items}
    hint_source_bound = False
    if raw_values and suggested and source_question:
        for hint in suggested:
            excerpt = hint.get("excerpt")
            if not isinstance(excerpt, str) or not source.is_whole_excerpt(excerpt):
                continue
            identity = resolve_catalog_field("organization", [], all_items, suggested=[hint])
            if identity["status"] != "resolved":
                continue
            hinted = set(identity["value"]["codes"])
            if hinted <= source.codes or not hinted <= allowed:
                continue
            # 正式名没有独立依据时还原该项原话，错字与无法绑定的自称也走同一解析流程。
            for index, raw in enumerate(raw_values):
                if raw in source_question or raw in unavailable_references:
                    continue
                literal = resolve_catalog_field("organization", [raw], all_items)
                if (literal["status"] == "resolved"
                        and set(literal["value"]["codes"]) == hinted):
                    # 仅回到该建议绑定的用户原片段；全句其他目标不能替这个槽位选机构。
                    raw_values[index] = excerpt
                    hint_source_bound = True
    members, candidates = resolve_organization_members(
        raw_values, all_items, suggested=suggested, unavailable_references=unavailable_references,
    )
    candidates = _project_organization_members(
        members, candidates, submitted_raw_values, allowed, source,
    )
    metadata: dict = {}
    if unavailable_references and (
        not raw_values or any(raw in unavailable_references for raw in raw_values)
    ):
        metadata["reason"] = "account_organization_unavailable"
    if hint_source_bound:
        metadata.update(
            hint_source_bound=True, extractedRawValues=[m["rawValue"] for m in members],
        )
    if source_question:
        _bind_organization_sources(
            members, raw_values, source, all_items, allowed, metadata,
        )
        if hint_source_bound:
            # 命中依据仍是用户摘录，输入值和位置保留调用方提交的名称。
            for member, submitted in zip(members, submitted_raw_values, strict=True):
                if member["rawValue"] and member["rawValue"] != submitted:
                    member["rawValue"] = submitted
        if suggested and not submitted_raw_values and _ground_suggestions(
            members, candidates, suggested, source, all_items, items,
        ):
            metadata["reason"] = "model_suggestion_requires_confirmation"
    result = organization_result(members, candidates)
    result["metadata"].update(metadata)
    return result


@router.post("/resolve-field")
def resolve_field(
    payload: ResolveFieldRequest,
    actor: Annotated[ActorContext, Depends(require_actor)],
    uow: Annotated[SqlAlchemyUnitOfWork, Depends(get_uow)],
    permissions: Annotated[ScopedOrganizationPermissionService, Depends(get_overview_permissions)],
    include_source_calendar: bool = True,
) -> dict:
    if payload.entity == "date":
        if len(payload.raw_values) != 1:
            return {"status": "invalid"}
        today = payload.business_date or datetime.now(ZoneInfo("Asia/Shanghai")).date()
        result = resolve_date_field(
            payload.raw_values[0], today, reference_year=payload.reference_year,
            source_question=payload.source_question,
            model_value=(
                payload.model_value.model_dump(exclude_none=True)
                if payload.model_value is not None else None
            ),
        )
        # 目标日期已解析时可省去整句扫描。失败时保留原问日历供纠正。
        if payload.source_question and (include_source_calendar or result["status"] != "resolved"):
            adopted = result.get("value") if result.get("metadata", {}).get(
                "resolution_source") in ("model", "window", "shift") else None
            result["metadata"] = {**result.get("metadata", {}),
                                  "source_calendar": source_calendar_constraints(
                                      payload.source_question, today,
                                      reference_year=payload.reference_year, adopted=adopted)}
        return result
    if payload.entity == "metric":
        with uow:
            items = uow.metric_catalog.list_enabled()
        return resolve_catalog_field("metric", list(payload.raw_values), items)
    with uow:
        all_items = uow.organization_catalog.list_enabled()
        items = _authorized_organization_items(all_items, actor=actor, permissions=permissions)
    # “我行”是认证账号的机构指代，不进入字符/拼音模糊推荐；别名仅在本次请求生效。
    self_references = frozenset({"我行", "本行", "我们行", "我们银行"})
    unavailable: frozenset[str] = frozenset()
    references = set(payload.raw_values)
    for hint in payload.suggested or []:
        if hint.name:
            references.add(hint.name)
        if hint.excerpt and hint.excerpt in (payload.source_question or ""):
            references.add(hint.excerpt)
    source_items = None
    if references & self_references or payload.source_question:
        member = next((item for item in items if item.code == actor.org_id), None)
        if member is None:
            unavailable = self_references
        else:
            # 模型可能直接提交账号编码或正式名。原问始终识别认证自称，
            # 但未提交自称时，不把这些临时别名加入纠错、近似候选。
            source_items = [
                item.model_copy(update={"aliases": [*item.aliases, *sorted(self_references)]})
                if item.code == member.code else item for item in all_items
            ]
            if references & self_references:
                all_items = source_items
    suggested = (
        [entry.model_dump(exclude_none=True) for entry in payload.suggested]
        if payload.suggested else None
    )
    return _resolve_organization_field(
        list(payload.raw_values), suggested=suggested, source_question=payload.source_question,
        all_items=all_items, items=items, unavailable_references=unavailable,
        source_items=source_items,
    )
