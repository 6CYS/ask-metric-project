import re
from collections.abc import Iterable
from typing import Annotated, Literal

from fastapi import APIRouter, Depends, HTTPException, Query, Request, status
from pydantic import BaseModel, Field, StringConstraints, field_validator
from sqlalchemy import RowMapping, Select, delete, func, insert, select
from sqlalchemy.exc import IntegrityError
from sqlalchemy.orm import load_only

from ask_metric.api.configuration import semantic_repository
from ask_metric.api.dependencies import get_model_service, require_actor
from ask_metric.application.catalog_search import (
    CatalogSearchHit,
    metric_embedding_scores,
    rank_organizations,
)
from ask_metric.application.catalog_search import (
    search_metrics as rank_metric_catalog,
)
from ask_metric.application.ports import (
    PermissionDeniedError,
    ScopedOrganizationPermissionService,
)
from ask_metric.application.query_run_details import QueryRunSqlDetail, read_query_run_sql
from ask_metric.application.requests import ActorContext
from ask_metric.application.result_repository import authorize_task_snapshot
from ask_metric.core.config import Settings
from ask_metric.domain.organization_scope import (
    OrganizationHierarchyNode,
    OrganizationHierarchySnapshot,
    OrganizationScopeError,
)
from ask_metric.domain.semantics import MetricCatalogItem
from ask_metric.infrastructure.db.models import (
    ChatConversation,
    Dataset,
    MetricSynonym,
    MetricTerm,
    OrgTerm,
    QueryRun,
    QueryTask,
)
from ask_metric.infrastructure.db.organization_scope import SqlAlchemyOrganizationScopeProvider
from ask_metric.infrastructure.db.unit_of_work import SqlAlchemyUnitOfWork

router = APIRouter(
    prefix="/api/v1/catalog", tags=["catalog"], dependencies=[Depends(require_actor)]
)


class MetricCatalogResponse(BaseModel):
    items: list[dict[str, object]] = Field(default_factory=list)


class OrganizationCatalogResponse(MetricCatalogResponse):
    hierarchy_levels: dict[str, str]


class MetricPayload(BaseModel):
    metric_code: str = Field(min_length=1, max_length=150)
    metric_name: str = Field(min_length=1, max_length=300)
    metric_explanation: str = ""
    description: str = ""
    unit: Annotated[str, StringConstraints(strip_whitespace=True, max_length=64)] | None = None
    synonyms: list[str] = Field(default_factory=list)
    enabled: bool = True


class OrganizationPayload(BaseModel):
    org_code: Annotated[str, StringConstraints(strip_whitespace=True, min_length=1, max_length=128)]
    org_name: Annotated[str, StringConstraints(strip_whitespace=True, min_length=1, max_length=255)]
    aliases: list[str] = Field(default_factory=list)
    enabled: bool = True
    parent_org_code: str | None = Field(default=None, max_length=128)
    hierarchy_level: str | None = Field(default=None, max_length=8)

    @field_validator("parent_org_code", "hierarchy_level", mode="before")
    @classmethod
    def normalize_optional_code(cls, value: object) -> object:
        if isinstance(value, str):
            return value.strip() or None
        return value


class DatasetPayload(BaseModel):
    name: str = Field(min_length=1, max_length=255)
    datasource_type: str = Field(default="mysql", min_length=1, max_length=64)
    schema_name: str = Field(default="business_metrics", min_length=1, max_length=128)
    table_name: str = Field(min_length=1, max_length=128)
    dialect: str = Field(default="mysql", min_length=1, max_length=64)
    enabled: bool = True


def get_uow() -> SqlAlchemyUnitOfWork:
    return SqlAlchemyUnitOfWork()


def get_overview_settings(request: Request) -> Settings:
    return request.app.state.settings


def get_overview_permissions(
    settings: Annotated[Settings, Depends(get_overview_settings)],
) -> ScopedOrganizationPermissionService:
    return ScopedOrganizationPermissionService(
        organization_scope_provider=SqlAlchemyOrganizationScopeProvider(),
        all_organization_org_codes=set(settings.all_organization_org_codes),
    )


@router.get("/overview")
def catalog_overview(
    catalog: Literal["metrics", "organizations"],
    uow: Annotated[SqlAlchemyUnitOfWork, Depends(get_uow)],
    actor: Annotated[ActorContext, Depends(require_actor)],
    permissions: Annotated[ScopedOrganizationPermissionService, Depends(get_overview_permissions)],
    settings: Annotated[Settings, Depends(get_overview_settings)],
    limit: int = Query(default=8, ge=1, le=20),
) -> dict[str, object]:
    """只返回有限目录摘要；机构先经过与查询相同的授权，再计数和取样。"""
    with uow:
        if catalog == "metrics":
            total = uow.session.scalar(
                select(func.count()).select_from(MetricTerm).where(MetricTerm.enabled.is_(True))
            ) or 0
            codes = list(dict.fromkeys(settings.catalog_overview_metric_codes))
            columns = [MetricTerm.metric_code, MetricTerm.metric_name]
            if codes and uow.metric_catalog.has_unit_column():
                columns.append(MetricTerm.unit)
            terms = uow.session.execute(select(*columns).where(
                MetricTerm.enabled.is_(True), MetricTerm.metric_code.in_(codes)
            )).mappings().all() if codes else []
            by_code = {term["metric_code"]: term for term in terms}
            examples = [
                {"name": by_code[code]["metric_name"], "unit": by_code[code].get("unit")}
                for code in codes if code in by_code
            ][:limit]
        else:
            codes = list(uow.session.scalars(
                select(OrgTerm.org_code).where(OrgTerm.enabled.is_(True))
            ))
            try:
                allowed = permissions.authorized_org_codes(
                    actor=actor, available_org_codes=set(codes),
                )
            except PermissionDeniedError as error:
                raise HTTPException(
                    status_code=403, detail="无法确认当前账号的机构查询范围"
                ) from error
            total = len(allowed)
            terms = uow.session.scalars(select(OrgTerm).where(
                OrgTerm.enabled.is_(True), OrgTerm.org_code.in_(allowed)
            ).order_by(OrgTerm.org_code).limit(limit)).all()
            examples = [{"name": term.org_name} for term in terms]
    return {
        "catalog": catalog, "total": total, "examples": examples, "examples_only": True,
        "data_availability": "目录存在不代表指定机构和日期有数据，需查询确认。",
    }


def _management_metric_query(uow: SqlAlchemyUnitOfWork) -> Select:
    query = select(
        MetricTerm.metric_code, MetricTerm.metric_name, MetricTerm.metric_explanation,
        MetricTerm.description, MetricTerm.unit, MetricTerm.enabled,
    )
    if uow.metric_catalog.has_source_structure():
        query = query.add_columns(
            MetricTerm.source_metric_code, MetricTerm.base_name, MetricTerm.value_basis,
        )
    return query


def _metric_response(term: RowMapping, synonyms: list[str]) -> dict[str, object]:
    return {
        **term, "synonyms": synonyms,
        "source_metric_code": term.get("source_metric_code"),
        "base_name": term.get("base_name"),
        "value_basis": term.get("value_basis"),
    }


@router.get("/metrics", response_model=MetricCatalogResponse)
def list_metrics(
    uow: Annotated[SqlAlchemyUnitOfWork, Depends(get_uow)],
    actor: Annotated[ActorContext, Depends(require_actor)],
    purpose: Literal["management", "chat", "knowledge", "view"] = "management",
) -> MetricCatalogResponse:
    if purpose not in ("chat", "view"):
        _require_module(actor, "knowledge" if purpose == "knowledge" else "metrics")
    with uow:
        assert uow.session is not None
        query = (
            _management_metric_query(uow)
            if purpose in ("management", "view")
            else select(MetricTerm.metric_code, MetricTerm.metric_name, MetricTerm.enabled)
        )
        if purpose in ("chat", "view"):
            query = query.where(MetricTerm.enabled.is_(True))
        elif purpose == "knowledge":
            query = query.add_columns(MetricTerm.unit)
        terms = uow.session.execute(
            query.order_by(MetricTerm.metric_code)
        ).mappings().all()
        aliases: dict[str, list[str]] = {}
        for code, alias in uow.session.execute(
            select(MetricSynonym.metric_code, MetricSynonym.synonym)
            .where(MetricSynonym.enabled.is_(True))
            .order_by(MetricSynonym.metric_code, MetricSynonym.weight.desc())
        ):
            aliases.setdefault(code, []).append(alias)
    return MetricCatalogResponse(
        items=[
            _metric_response(term, aliases.get(term["metric_code"], []))
            if purpose in ("management", "view")
            else {**term, "synonyms": aliases.get(term["metric_code"], [])}
            for term in terms
        ]
    )


@router.get("/metrics/overview")
def metric_catalog_overview(
    uow: Annotated[SqlAlchemyUnitOfWork, Depends(get_uow)],
) -> dict[str, object]:
    """只读启用目录的概览；示例跨目录分布取样，不调用模型或执行指标 SQL。"""
    with uow:
        items = uow.metric_catalog.list_enabled()
    groups: dict[str, list] = {}
    for item in sorted(items, key=lambda metric: metric.code):
        groups.setdefault(item.unit or "未标注单位", []).append(item)
    return {
        "total": len(items),
        "groups": [
            {"unit": unit, "count": len(metrics), "examples": [
                {"code": metrics[index].code, "name": metrics[index].name}
                for index in sorted({0, len(metrics) // 2, len(metrics) - 1})
            ]}
            for unit, metrics in sorted(groups.items())
        ],
    }


def _metric_hit_payload(hit: CatalogSearchHit, metric: MetricCatalogItem) -> dict[str, object]:
    return {
        "metric_code": hit.code,
        "metric_name": hit.name,
        "metric_explanation": metric.explanation,
        "description": metric.description,
        "unit": hit.unit,
        "synonyms": hit.aliases,
        "score": round(hit.score, 6),
        "match_type": hit.match_type,
    }


def _org_hit_payload(hit: CatalogSearchHit) -> dict[str, object]:
    return {
        "org_code": hit.code,
        "org_name": hit.name,
        "aliases": hit.aliases,
        "score": round(hit.score, 6),
        "match_type": hit.match_type,
    }


@router.get("/metrics/search")
def search_metric_catalog(
    request: Request,
    keyword: Annotated[str, Query(min_length=1, max_length=200)],
    uow: Annotated[SqlAlchemyUnitOfWork, Depends(get_uow)],
    limit: Annotated[int, Query(ge=1, le=50)] = 10,
) -> dict[str, object]:
    """指标目录检索：确定性命中计入 total，embedding top-k 只作语义近似推荐。

    目录与语义链路召回语料同源（启用指标），模型与向量缓存复用进程级装配；
    embedding 未启用时降级为纯词法结果。
    """
    matching = (
        semantic_repository(request)
        .load()
        .metric_matching
    )
    with uow:
        items = uow.metric_catalog.list_enabled()
    model_service = get_model_service(request)
    embedding_scores = metric_embedding_scores(
        keyword,
        items,
        model_service=model_service,
        catalog_vector_cache=None,
        is_embedding_enabled=model_service.is_enabled("embedding"),
        embedding_top_k=matching.embedding_top_k,
        batch_size=matching.embedding_batch_size,
        wait_seconds=matching.embedding_cache_wait_seconds,
    )
    result = rank_metric_catalog(keyword, items, embedding_scores=embedding_scores, limit=limit)
    by_code = {item.code: item for item in items}
    return {
        "total": result.total,
        "items": [_metric_hit_payload(hit, by_code[hit.code]) for hit in result.items],
        "semantic_suggestions": [
            _metric_hit_payload(hit, by_code[hit.code]) for hit in result.semantic_suggestions
        ],
    }


def _require_module(actor: ActorContext, name: str) -> None:
    if not actor.has_module(name):
        raise HTTPException(status_code=403, detail="未获得该模块权限")


def _normalized_synonyms(values: Iterable[str]) -> list[str]:
    return list(dict.fromkeys(value.strip() for value in values if value.strip()))


def _normalized_aliases(values: list[str]) -> list[str]:
    return list(dict.fromkeys(value.strip() for value in values if value.strip()))


def _commit_metric(uow: SqlAlchemyUnitOfWork, code: str, synonyms: list[str]) -> dict[str, object]:
    uow.flush()
    query = _management_metric_query(uow).where(MetricTerm.metric_code == code)
    result = _metric_response(uow.session.execute(query).mappings().one(), synonyms)
    uow.commit()
    return result


@router.post("/metrics", status_code=status.HTTP_201_CREATED)
def create_metric(
    payload: MetricPayload,
    uow: Annotated[SqlAlchemyUnitOfWork, Depends(get_uow)],
    actor: Annotated[ActorContext, Depends(require_actor)],
) -> dict[str, object]:
    _require_module(actor, "metrics")
    synonyms = _normalized_synonyms(payload.synonyms)
    with uow:
        if uow.session.execute(
            select(MetricTerm.id).where(MetricTerm.metric_code == payload.metric_code)
        ).scalar_one_or_none() is not None:
            raise HTTPException(status_code=409, detail="Metric already exists")
        # 显式写入维护字段，使尚无来源列的旧目录也能新增手工指标。
        uow.session.execute(insert(MetricTerm).values(
            metric_code=payload.metric_code,
            metric_name=payload.metric_name,
            metric_explanation=payload.metric_explanation,
            description=payload.description,
            unit=payload.unit or None,
            enabled=payload.enabled,
        ))
        for value in synonyms:
            uow.session.add(MetricSynonym(metric_code=payload.metric_code, synonym=value))
        return _commit_metric(uow, payload.metric_code, synonyms)


@router.put("/metrics/{metric_code}")
def update_metric(
    metric_code: str,
    payload: MetricPayload,
    uow: Annotated[SqlAlchemyUnitOfWork, Depends(get_uow)],
    actor: Annotated[ActorContext, Depends(require_actor)],
) -> dict[str, object]:
    _require_module(actor, "metrics")
    synonyms = _normalized_synonyms(payload.synonyms)
    with uow:
        term = uow.session.execute(
            select(MetricTerm).where(MetricTerm.metric_code == metric_code)
        ).scalar_one_or_none()
        if term is None:
            raise HTTPException(status_code=404, detail="Metric not found")
        term.metric_name = payload.metric_name
        term.metric_explanation = payload.metric_explanation
        term.description = payload.description
        if "unit" in payload.model_fields_set:
            term.unit = payload.unit or None
        term.enabled = payload.enabled
        active_synonyms = uow.session.scalars(
            select(MetricSynonym.synonym).where(
                MetricSynonym.metric_code == metric_code, MetricSynonym.enabled.is_(True),
            )
        )
        # 表单只回传启用词的文本。仅改单位等字段时，保留原来的权重和停用记录。
        if set(synonyms) != set(_normalized_synonyms(active_synonyms)):
            uow.session.execute(
                delete(MetricSynonym).where(MetricSynonym.metric_code == metric_code)
            )
            for value in synonyms:
                uow.session.add(MetricSynonym(metric_code=metric_code, synonym=value))
        return _commit_metric(uow, metric_code, synonyms)


@router.delete("/metrics/{metric_code}", status_code=status.HTTP_204_NO_CONTENT)
def delete_metric(
    metric_code: str,
    uow: Annotated[SqlAlchemyUnitOfWork, Depends(get_uow)],
    actor: Annotated[ActorContext, Depends(require_actor)],
) -> None:
    _require_module(actor, "metrics")
    with uow:
        term = uow.session.execute(
            select(MetricTerm).where(MetricTerm.metric_code == metric_code)
        ).scalar_one_or_none()
        if term is None:
            raise HTTPException(status_code=404, detail="Metric not found")
        term.enabled = False
        uow.commit()


def _queryable_org_codes(
    actor: ActorContext, permissions: ScopedOrganizationPermissionService,
) -> set[str]:
    try:
        return permissions.authorized_org_codes(actor=actor)
    except PermissionDeniedError as error:
        raise HTTPException(status_code=403, detail="无法确认当前账号的机构查询范围") from error


@router.get("/organizations", response_model=OrganizationCatalogResponse)
def list_organizations(
    actor: Annotated[ActorContext, Depends(require_actor)],
    uow: Annotated[SqlAlchemyUnitOfWork, Depends(get_uow)],
    settings: Annotated[Settings, Depends(get_overview_settings)],
    permissions: Annotated[ScopedOrganizationPermissionService, Depends(get_overview_permissions)],
    purpose: Literal["management", "chat", "view"] = "management",
) -> OrganizationCatalogResponse:
    query = select(OrgTerm).order_by(OrgTerm.org_code)
    # 只读目录展示全部启用机构，问数候选和检索仍按服务端数据授权过滤。
    if purpose == "management":
        _require_module(actor, "orgs")
    else:
        allowed = _queryable_org_codes(actor, permissions)
        query = query.where(OrgTerm.enabled.is_(True))
        if purpose == "chat":
            query = query.where(OrgTerm.org_code.in_(allowed))
    with uow:
        assert uow.session is not None
        organizations = list(uow.session.scalars(query))
    items = [_organization_response(item) for item in organizations]
    if purpose != "management":
        visible = {item.org_code for item in organizations}
        for row in items:
            if purpose == "view":
                row["can_query"] = row["org_code"] in allowed
            if row["parent_org_code"] not in visible:
                row["parent_org_code"] = None
            row.pop("created_at")
            row.pop("updated_at")
    return OrganizationCatalogResponse(
        items=items,
        hierarchy_levels=_organization_levels(settings),
    )


@router.get("/organizations/search")
def search_organization_catalog(
    actor: Annotated[ActorContext, Depends(require_actor)],
    permissions: Annotated[ScopedOrganizationPermissionService, Depends(get_overview_permissions)],
    keyword: Annotated[str, Query(min_length=1, max_length=200)],
    uow: Annotated[SqlAlchemyUnitOfWork, Depends(get_uow)],
    limit: Annotated[int, Query(ge=1, le=50)] = 10,
) -> dict[str, object]:
    """机构目录检索：只做确定性档位（exact/前缀/包含），不模糊匹配。

    编码确认要求精确性，无确定性命中时返回空，由调用方走语义链路兜底。
    """
    allowed = _queryable_org_codes(actor, permissions)
    with uow:
        items = uow.organization_catalog.list_enabled()
    result = rank_organizations(
        keyword, [item for item in items if item.code in allowed], limit=limit,
    )
    return {
        "total": result.total,
        "items": [_org_hit_payload(hit) for hit in result.items],
    }


def _organization_response(term: OrgTerm) -> dict[str, object]:
    return {
        "org_code": term.org_code,
        "org_name": term.org_name,
        "aliases": term.aliases or [],
        "enabled": term.enabled,
        "parent_org_code": term.parent_org_code,
        "hierarchy_level": term.hierarchy_level,
        "created_at": term.created_at,
        "updated_at": term.updated_at,
    }


def _organization_levels(settings: Settings) -> dict[str, str]:
    return {
        "root": settings.sit_org_head_office_hier_code,
        "legal_entity": settings.sit_org_legal_entity_hier_code,
        "branch": settings.sit_org_branch_hier_code,
    }


def _validate_organization_structure(
    term: OrgTerm, organizations: list[OrgTerm], settings: Settings,
) -> None:
    by_code = {item.org_code: item for item in organizations}
    nodes = tuple(OrganizationHierarchyNode(
        code=item.org_code, name=item.org_name, parent_code=item.parent_org_code,
        hierarchy_level=item.hierarchy_level,
    ) for item in organizations)
    if not term.enabled:
        descendants = OrganizationHierarchySnapshot(nodes).descendants_including(term.org_code)
        if any(by_code[code].enabled for code in descendants - {term.org_code}):
            raise HTTPException(409, "存在启用的下级机构，请先调整或停用下级机构。")
    levels = _organization_levels(settings)
    if term.hierarchy_level not in levels.values() and (term.enabled or term.hierarchy_level):
        raise HTTPException(422, "请选择有效的机构层级。")
    seen = {term.org_code}
    parent = term.parent_org_code
    while parent:
        if parent in seen:
            raise HTTPException(422, "上级机构不能是自身或下级机构。")
        seen.add(parent)
        ancestor = by_code.get(parent)
        if ancestor is None:
            raise HTTPException(422, "上级机构不存在，请重新选择。")
        if term.enabled and not ancestor.enabled:
            raise HTTPException(422, "启用机构的上级必须处于启用状态。")
        parent = ancestor.parent_org_code
    snapshot = OrganizationHierarchySnapshot(
        nodes=tuple(node for node in nodes if by_code[node.code].enabled),
        root_level=levels["root"], cohort_level=levels["legal_entity"],
    )
    try:
        snapshot.validated_root()
    except OrganizationScopeError as error:
        raise HTTPException(
            422, "机构层级不符合查询规则：须有唯一省级根，法人直属该根，其他机构上级链须完整。",
        ) from error


def _is_duplicate_organization_code(error: IntegrityError) -> bool:
    original = error.orig
    constraint = getattr(getattr(original, "diag", None), "constraint_name", None)
    if constraint == "org_terms_org_code_key":
        return True
    if getattr(original, "sqlite_errorname", None) == "SQLITE_CONSTRAINT_UNIQUE":
        return str(original) == "UNIQUE constraint failed: org_terms.org_code"
    args: tuple[object, ...] = getattr(original, "args", ())
    if len(args) < 2 or args[0] != 1062:
        return False
    key = re.search(r"for key '([^']+)'\s*$", str(args[1]))
    return key is not None and key.group(1).split(".")[-1] == "org_terms_org_code_key"


@router.post("/organizations", status_code=status.HTTP_201_CREATED)
def create_organization(
    payload: OrganizationPayload,
    uow: Annotated[SqlAlchemyUnitOfWork, Depends(get_uow)],
    actor: Annotated[ActorContext, Depends(require_actor)],
    settings: Annotated[Settings, Depends(get_overview_settings)],
) -> dict[str, object]:
    _require_module(actor, "orgs")
    try:
        with uow:
            # 结构写入按相同顺序锁定目录，避免并发调整上级形成环。
            organizations = list(uow.session.scalars(
                select(OrgTerm).order_by(OrgTerm.org_code).with_for_update()
            ))
            if any(item.org_code == payload.org_code for item in organizations):
                raise HTTPException(409, "机构编号已存在；已停用机构请直接重新启用。")
            term = OrgTerm(
                org_code=payload.org_code, org_name=payload.org_name,
                aliases=_normalized_aliases(payload.aliases), enabled=payload.enabled,
                parent_org_code=payload.parent_org_code, hierarchy_level=payload.hierarchy_level,
            )
            _validate_organization_structure(term, [*organizations, term], settings)
            uow.session.add(term)
            uow.commit()
            uow.session.refresh(term)
            return _organization_response(term)
    except IntegrityError as error:
        if _is_duplicate_organization_code(error):
            raise HTTPException(409, "机构编号已存在，请刷新目录后重试。") from error
        raise


@router.put("/organizations/{org_code}")
def update_organization(
    org_code: str,
    payload: OrganizationPayload,
    uow: Annotated[SqlAlchemyUnitOfWork, Depends(get_uow)],
    actor: Annotated[ActorContext, Depends(require_actor)],
    settings: Annotated[Settings, Depends(get_overview_settings)],
) -> dict[str, object]:
    _require_module(actor, "orgs")
    org_code = org_code.strip()
    if payload.org_code != org_code:
        raise HTTPException(status_code=400, detail="机构编号不可修改。")
    with uow:
        organizations = list(uow.session.scalars(
            select(OrgTerm).order_by(OrgTerm.org_code).with_for_update()
        ))
        term = next((item for item in organizations if item.org_code == org_code), None)
        if term is None:
            raise HTTPException(status_code=404, detail="机构不存在。")
        before = (term.parent_org_code, term.hierarchy_level, term.enabled)
        term.org_name = payload.org_name
        term.aliases = _normalized_aliases(payload.aliases)
        term.enabled = payload.enabled
        if "parent_org_code" in payload.model_fields_set:
            term.parent_org_code = payload.parent_org_code
        if "hierarchy_level" in payload.model_fields_set:
            term.hierarchy_level = payload.hierarchy_level
        if before != (term.parent_org_code, term.hierarchy_level, term.enabled):
            _validate_organization_structure(term, organizations, settings)
        uow.commit()
        uow.session.refresh(term)
        return _organization_response(term)


@router.delete("/organizations/{org_code}", status_code=status.HTTP_204_NO_CONTENT)
def delete_organization(
    org_code: str,
    uow: Annotated[SqlAlchemyUnitOfWork, Depends(get_uow)],
    actor: Annotated[ActorContext, Depends(require_actor)],
    settings: Annotated[Settings, Depends(get_overview_settings)],
) -> None:
    _require_module(actor, "orgs")
    with uow:
        organizations = list(uow.session.scalars(
            select(OrgTerm).order_by(OrgTerm.org_code).with_for_update()
        ))
        term = next((item for item in organizations if item.org_code == org_code.strip()), None)
        if term is None:
            raise HTTPException(status_code=404, detail="机构不存在。")
        if term.enabled:
            term.enabled = False
            _validate_organization_structure(term, organizations, settings)
        uow.commit()


@router.get("/datasets", response_model=MetricCatalogResponse)
def list_datasets(
    uow: Annotated[SqlAlchemyUnitOfWork, Depends(get_uow)],
    actor: Annotated[ActorContext, Depends(require_actor)],
) -> MetricCatalogResponse:
    _require_module(actor, "datasets")
    with uow:
        rows = list(uow.session.execute(select(Dataset).order_by(Dataset.id)).scalars())
    return MetricCatalogResponse(
        items=[_dataset_response(item) for item in rows]
    )


def _dataset_response(dataset: Dataset) -> dict[str, object]:
    return {
        "id": dataset.id,
        "name": dataset.name,
        "datasource_type": dataset.datasource_type,
        "schema_name": dataset.schema_name,
        "table_name": dataset.table_name,
        "dialect": dataset.dialect,
        "enabled": dataset.enabled,
    }


@router.post("/datasets", status_code=status.HTTP_201_CREATED)
def create_dataset(
    payload: DatasetPayload,
    uow: Annotated[SqlAlchemyUnitOfWork, Depends(get_uow)],
    actor: Annotated[ActorContext, Depends(require_actor)],
) -> dict[str, object]:
    _require_module(actor, "datasets")
    with uow:
        existing = uow.session.execute(
            select(Dataset.id).where(Dataset.name == payload.name)
        ).scalar_one_or_none()
        if existing is not None:
            raise HTTPException(status_code=409, detail="Dataset already exists")
        dataset = Dataset(**payload.model_dump())
        uow.session.add(dataset)
        uow.commit()
        uow.session.refresh(dataset)
        return _dataset_response(dataset)


@router.put("/datasets/{dataset_id}")
def update_dataset(
    dataset_id: int,
    payload: DatasetPayload,
    uow: Annotated[SqlAlchemyUnitOfWork, Depends(get_uow)],
    actor: Annotated[ActorContext, Depends(require_actor)],
) -> dict[str, object]:
    _require_module(actor, "datasets")
    with uow:
        dataset = uow.session.execute(
            select(Dataset).where(Dataset.id == dataset_id)
        ).scalar_one_or_none()
        if dataset is None:
            raise HTTPException(status_code=404, detail="Dataset not found")
        duplicate = uow.session.execute(
            select(Dataset.id).where(
                Dataset.name == payload.name,
                Dataset.id != dataset_id,
            )
        ).scalar_one_or_none()
        if duplicate is not None:
            raise HTTPException(status_code=409, detail="Dataset already exists")
        for field, value in payload.model_dump().items():
            setattr(dataset, field, value)
        uow.commit()
        uow.session.refresh(dataset)
        return _dataset_response(dataset)


@router.delete("/datasets/{dataset_id}", status_code=status.HTTP_204_NO_CONTENT)
def delete_dataset(
    dataset_id: int,
    uow: Annotated[SqlAlchemyUnitOfWork, Depends(get_uow)],
    actor: Annotated[ActorContext, Depends(require_actor)],
) -> None:
    _require_module(actor, "datasets")
    with uow:
        dataset = uow.session.execute(
            select(Dataset).where(Dataset.id == dataset_id)
        ).scalar_one_or_none()
        if dataset is None:
            raise HTTPException(status_code=404, detail="Dataset not found")
        dataset.enabled = False
        uow.commit()


class QueryRunPageResponse(MetricCatalogResponse):
    total: int
    page: int
    page_size: int


def _visible_log_tasks(actor: ActorContext):
    """列表、总数和详情仅限本人；管理员与同机构账号也不能跨账号读取。"""
    _require_module(actor, "query-runs")
    if not actor.user_id:
        raise HTTPException(status_code=403, detail="当前身份缺少账号标识，无法查看问数日志")
    return select(QueryTask.id).join(
        ChatConversation, ChatConversation.id == QueryTask.conversation_id
    ).where(ChatConversation.owner_user_id == actor.user_id)


def _latest_log_run_id(task_id):
    return (
        select(QueryRun.id)
        .where(QueryRun.task_id == task_id)
        .order_by(QueryRun.created_at.desc(), QueryRun.id.desc())
        .limit(1)
    )


@router.get("/query-runs", response_model=QueryRunPageResponse)
def list_query_runs(
    uow: Annotated[SqlAlchemyUnitOfWork, Depends(get_uow)],
    actor: Annotated[ActorContext, Depends(require_actor)],
    page: Annotated[int, Query(ge=1)] = 1,
    page_size: Annotated[int, Query(ge=1, le=100)] = 10,
) -> QueryRunPageResponse:
    visible = _visible_log_tasks(actor)
    with uow:
        total = uow.session.execute(
            select(func.count()).select_from(visible.subquery())
        ).scalar_one()
        page = min(page, max(1, (total + page_size - 1) // page_size))
        # 排序只携带 ID 和时间，避免 JSON 状态及结果进入数据库排序缓冲区。
        ids = list(uow.session.execute(
            visible.order_by(QueryTask.created_at.desc(), QueryTask.id.desc())
            .offset((page - 1) * page_size).limit(page_size)
        ).scalars())
        rows = []
        if ids:
            tasks = list(uow.session.execute(
                select(QueryTask).where(QueryTask.id.in_(ids)).options(load_only(
                    QueryTask.id, QueryTask.conversation_id, QueryTask.original_question,
                    QueryTask.intent, QueryTask.query_shape, QueryTask.status,
                    QueryTask.current_stage, QueryTask.error_code, QueryTask.error_message,
                    QueryTask.created_at, raiseload=True,
                ))
            ).scalars())
            tasks_by_id = {task.id: task for task in tasks}
            # 相关子查询只定位最新 ID；批量读取本页摘要，避免逐条往返数据库。
            latest = _latest_log_run_id(QueryTask.id).correlate(QueryTask).scalar_subquery()
            run_ids = dict(uow.session.execute(
                select(QueryTask.id, latest).select_from(QueryTask).where(QueryTask.id.in_(ids))
            ).all())
            runs = list(uow.session.execute(
                select(QueryRun).where(QueryRun.id.in_(
                    [run_id for run_id in run_ids.values() if run_id is not None]
                )).options(load_only(
                    QueryRun.id, QueryRun.intent, QueryRun.query_shape,
                    QueryRun.raw_org_text, QueryRun.matched_text,
                    QueryRun.matched_org_name, QueryRun.org_match_type,
                    QueryRun.status, QueryRun.failed_node, QueryRun.error_type,
                    QueryRun.error_message, QueryRun.retry_count, raiseload=True,
                ))
            ).scalars())
            runs_by_id = {run.id: run for run in runs}
            rows = [
                (tasks_by_id[task_id], runs_by_id.get(run_ids.get(task_id)))
                for task_id in ids if task_id in tasks_by_id
            ]
    return QueryRunPageResponse(
        total=total, page=page, page_size=page_size,
        items=[
            {
                "id": run.id if run is not None else task.id,
                "task_id": task.id,
                "conversation_id": task.conversation_id,
                "user_message": task.original_question,
                "intent": task.intent or (run.intent if run is not None else "pending"),
                "query_shape": task.query_shape or (run.query_shape if run is not None else None),
                "raw_org_text": run.raw_org_text if run is not None else None,
                "matched_text": run.matched_text if run is not None else None,
                "matched_org_name": run.matched_org_name if run is not None else None,
                "org_match_type": run.org_match_type if run is not None else None,
                "status": _task_log_status(task, run),
                "task_status": task.status,
                "current_stage": task.current_stage,
                "failed_node": run.failed_node if run is not None else None,
                "error_type": run.error_type if run is not None else None,
                "error_message": task.error_message
                or (run.error_message if run is not None else None),
                "error_code": task.error_code,
                "retry_count": run.retry_count if run is not None else 0,
                "created_at": task.created_at,
            }
            for task, run in rows
        ]
    )


@router.get("/query-runs/{task_id}/organizations")
def get_query_run_organizations(
    task_id: str,
    uow: Annotated[SqlAlchemyUnitOfWork, Depends(get_uow)],
    actor: Annotated[ActorContext, Depends(require_actor)],
    permissions: Annotated[ScopedOrganizationPermissionService, Depends(get_overview_permissions)],
) -> dict[str, object]:
    with uow:
        visible_id = uow.session.execute(
            _visible_log_tasks(actor).where(QueryTask.id == task_id)
        ).scalar_one_or_none()
        if visible_id is None:
            raise HTTPException(status_code=404, detail="Query task log was not found")
        state = uow.session.execute(
            select(QueryTask.state_json).where(QueryTask.id == visible_id)
        ).scalar_one() or {}
        run_id = uow.session.execute(_latest_log_run_id(task_id)).scalar_one_or_none()
        run = None
        if run_id is not None:
            run = uow.session.execute(
                select(QueryRun).where(QueryRun.id == run_id).options(load_only(
                    QueryRun.id, QueryRun.query_plan, QueryRun.raw_org_text,
                    QueryRun.matched_text, QueryRun.matched_org_name, raiseload=True,
                ))
            ).scalar_one()
        plan = (run.query_plan or {}) if run is not None else {}
        authorize_task_snapshot(actor, permissions, state, plan=plan)
        audit = plan.get("organization_audit") or {}
        orgs = (plan.get("dsl") or state.get("logical_dsl") or {}).get("orgs")
        raw = ",".join(orgs) if isinstance(orgs, list) else (
            run.raw_org_text if run is not None else None
        )
        names = audit.get("matched_names")
        # 旧日志从同次执行的结果证据恢复名称，不查询现今目录猜测历史匹配结果。
        artifact = state.get("result_artifact") or {}
        if names is None and run is not None and artifact.get("source_run_id") == run.id:
            rows = (artifact.get("result") or {}).get("rows", [])
            names = list(dict.fromkeys(
                str(row["org_name"]) for row in rows if row.get("org_name") is not None
            ))
        matched = ",".join(names) if isinstance(names, list) else (
            (run.matched_org_name or run.matched_text) if run is not None else None
        )
        incomplete = any(value and value.endswith("...") for value in (raw, matched))
        return {
            "raw_org_text": raw,
            "matched_org_name": matched,
            "notice": "历史记录仅保留了截断摘要，缺失部分无法恢复。" if incomplete else None,
        }


@router.get("/query-runs/{task_id}/sql", response_model=QueryRunSqlDetail)
def get_query_run_sql(
    task_id: str,
    uow: Annotated[SqlAlchemyUnitOfWork, Depends(get_uow)],
    actor: Annotated[ActorContext, Depends(require_actor)],
    permissions: Annotated[ScopedOrganizationPermissionService, Depends(get_overview_permissions)],
    run_id: Annotated[int | None, Query(ge=1)] = None,
    offset: Annotated[int, Query(ge=0)] = 0,
    limit: Annotated[int, Query(ge=1, le=100)] = 20,
) -> QueryRunSqlDetail:
    return read_query_run_sql(
        uow=uow, actor=actor, permissions=permissions,
        task_id=task_id, run_id=run_id, offset=offset, limit=limit,
    )


@router.get("/query-runs/{task_id}")
def get_query_run_detail(
    task_id: str,
    uow: Annotated[SqlAlchemyUnitOfWork, Depends(get_uow)],
    actor: Annotated[ActorContext, Depends(require_actor)],
    permissions: Annotated[ScopedOrganizationPermissionService, Depends(get_overview_permissions)],
) -> dict[str, object]:
    with uow:
        visible_id = uow.session.execute(
            _visible_log_tasks(actor).where(QueryTask.id == task_id)
        ).scalar_one_or_none()
        if visible_id is None:
            raise HTTPException(status_code=404, detail="Query task log was not found")
        # 仅用户打开详情时加载状态 JSON；任务主键查询无需对大字段排序。
        task = uow.session.execute(
            select(QueryTask).where(QueryTask.id == visible_id)
        ).scalar_one()
        run_id = uow.session.execute(_latest_log_run_id(task_id)).scalar_one_or_none()
        run = None
        if run_id is not None:
            run = uow.session.execute(
                select(QueryRun).where(QueryRun.id == run_id).options(
                    load_only(QueryRun.id, QueryRun.status, QueryRun.query_plan, raiseload=True)
                )
            ).scalar_one()
    authorize_task_snapshot(
        actor, permissions, task.state_json or {}, plan=run.query_plan if run else None,
    )
    return {
        "task_id": task.id,
        "user_message": task.original_question,
        "resolved_question": (task.state_json or {}).get("resolved_question"),
        "clarification_answers": (task.state_json or {}).get("clarification_answers", []),
        "status": _task_log_status(task, run),
        "task_status": task.status,
        "current_stage": task.current_stage,
        "timings_ms": (task.state_json or {}).get("timings_ms", {}),
        "trace": ((task.state_json or {}).get("debug") or {}).get("trace", []),
        "debug": (task.state_json or {}).get("debug", {}),
    }


def _task_log_status(task: QueryTask, run: QueryRun | None) -> str:
    if task.status == "SUCCEEDED":
        return "success"
    if task.status == "WAITING_USER":
        return "waiting_user"
    if task.status == "CANCELLED":
        return "cancelled"
    if task.status == "FAILED":
        return "unsupported" if run is not None and run.status == "unsupported" else "failed"
    return "running"
