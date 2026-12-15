"""依赖装配入口：将配置、模型、权限及数据库实现交给各业务服务。

路由中的 Depends(get_xxx) 由 FastAPI 调用；这里主要创建服务，不执行用户查询。
身份来自认证依赖，模型连接和目录缓存则复用 app.state 中的进程级资源。
"""

from datetime import timedelta
from typing import Annotated

from fastapi import Depends, Request
from fastapi.security import HTTPAuthorizationCredentials, HTTPBearer

from ask_metric.api.configuration import (
    business_topics_document,
    metric_semantics_document,
    semantic_repository,
)
from ask_metric.application.actor_provider import ActorProvider, ContextActorProvider
from ask_metric.application.auth_service import AuthenticatedUser, AuthenticationService
from ask_metric.application.metric_candidates import metric_candidate_index
from ask_metric.application.metric_semantics import MetricSemantics
from ask_metric.application.ports import ScopedOrganizationPermissionService
from ask_metric.application.query_execution_service import QueryExecutionApplicationService
from ask_metric.application.requests import ActorContext
from ask_metric.application.result_enrichment import CatalogResultEnricher
from ask_metric.application.task_service import QueryTaskApplicationService
from ask_metric.core.config import PROJECT_DIR, Settings
from ask_metric.core.errors import ApplicationError
from ask_metric.core.security import AuthenticationError, decode_access_token
from ask_metric.domain.query_execution import QueryPlanner
from ask_metric.domain.semantics import MetricCatalogItem
from ask_metric.infrastructure.db.org_hierarchy import SqlAlchemyOrgHierarchyProvider
from ask_metric.infrastructure.db.organization_scope import SqlAlchemyOrganizationScopeProvider
from ask_metric.infrastructure.db.session import (
    get_app_session_factory,
    get_query_engine,
)
from ask_metric.infrastructure.db.unit_of_work import SqlAlchemyUnitOfWork
from ask_metric.infrastructure.model.configuration import (
    resolve_config_path,
)
from ask_metric.infrastructure.model.provider import (
    ConfigurableModelService,
    credential_resolver_from_env_file,
)
from ask_metric.infrastructure.query.factory import create_data_source_adapter
from ask_metric.infrastructure.query.sql_builder import sql_builder_from_settings

bearer_scheme = HTTPBearer(auto_error=False)


def warm_metric_index() -> list[MetricCatalogItem]:
    """按当前启用目录建好指标识别索引（含由同义词推导的别名）；目录未变化时直接命中缓存。"""
    with SqlAlchemyUnitOfWork() as uow:
        items = uow.metric_catalog.list_enabled()
    # 先读目录再释放数据库会话；建索引是纯内存计算，不占用数据库连接。
    metric_candidate_index(items)
    return items


def initialize_query_catalog(request: Request) -> None:
    """旧入口仅为调用兼容保留；禁止借此恢复目录扫描和向量预热。"""
    return None


def get_authentication_service(request: Request) -> AuthenticationService:
    return AuthenticationService(request.app.state.settings, SqlAlchemyUnitOfWork)


def require_user(
    request: Request,
    credentials: Annotated[HTTPAuthorizationCredentials | None, Depends(bearer_scheme)],
) -> AuthenticatedUser:
    """验证令牌后再核对当前账号，防止停用账号或旧登录凭证继续访问。"""
    if credentials is None or credentials.scheme.lower() != "bearer":
        raise AuthenticationError("AUTH_TOKEN_INVALID", "请先登录")
    return verified_user(request, credentials.credentials)


def verified_user(request: Request, token: str) -> AuthenticatedUser:
    """使用同一份账号和授权完成会话校验及响应，避免复查时读到另一个版本。"""
    settings: Settings = request.app.state.settings
    claims = decode_access_token(token, settings)
    user_id = str(claims.get("sub") or "")
    user = get_authentication_service(request).get_user(user_id)
    if user is None:
        raise AuthenticationError("AUTH_TOKEN_INVALID", "账号或所属机构已失效，请联系管理员")
    if user.session_version != claims.get("session_version"):
        raise AuthenticationError(
            "AUTH_SESSION_REPLACED", "账号已在其他位置重新登录，请重新认证"
        )
    if any(
        claims.get(key) != value
        for key, value in {
            "username": user.username,
            "org_code": user.org_code,
            "role_code": user.role_code,
        }.items()
    ):
        raise AuthenticationError("AUTH_TOKEN_INVALID", "登录凭证无效，请重新登录")
    return user


def require_actor(user: Annotated[AuthenticatedUser, Depends(require_user)]) -> ActorContext:
    return ActorContext(
        subject=user.username,
        user_id=user.id,
        org_id=user.org_code,
        role_code=user.role_code,
        modules=user.modules,
        authentication_method="local_jwt",
        trust_level="authenticated",
    )


def authenticate_access_token(request: Request, token: str) -> ActorContext:
    return require_actor(verified_user(request, token))


def get_actor_provider(actor: Annotated[ActorContext, Depends(require_actor)]) -> ActorProvider:
    # Annotated 的第一个参数是类型，Depends 告诉框架如何取得已验证的身份。
    return ContextActorProvider(actor)


def _running_stale_after(settings: Settings) -> timedelta:
    # 查询受语句超时约束；再留 5 分钟给结果处理和应用库落库，超过即视为执行中断。
    # 执行回收与只读回查共用该时限，两处判定不能不一致。
    return timedelta(milliseconds=settings.query_statement_timeout_ms) + timedelta(minutes=5)


def get_query_task_service(request: Request) -> QueryTaskApplicationService:
    settings: Settings = request.app.state.settings
    return QueryTaskApplicationService(
        running_stale_after=_running_stale_after(settings),
        semantic_config_repository=semantic_repository(request),
        # 追问来源的权限复核与执行链使用同一机构边界
        permission_service=ScopedOrganizationPermissionService(
            organization_scope_provider=SqlAlchemyOrganizationScopeProvider(),
            all_organization_org_codes=set(settings.all_organization_org_codes),
            allow_unscoped_development=settings.app_env.lower() in {"development", "test"},
        ),
    )


def get_model_service(request: Request) -> ConfigurableModelService:
    from ask_metric.api.configuration import model_repositories

    settings: Settings = request.app.state.settings
    models, prompts = model_repositories(request)
    return ConfigurableModelService(
        model_config_repository=models,
        prompt_config_repository=prompts,
        credential_resolver=credential_resolver_from_env_file(
            resolve_config_path(PROJECT_DIR, settings.model_secret_env_path),
            store=settings._config_center,
        ),
        client=request.app.state.model_http_client,
        max_concurrency=settings.model_max_concurrency,
        concurrency_wait_seconds=settings.model_concurrency_wait_seconds,
        semaphore=request.app.state.model_semaphore,
    )


def get_query_execution_service(request: Request) -> QueryExecutionApplicationService:
    settings: Settings = request.app.state.settings
    source_options = ({"session_init_statements": settings.query_session_init_statements}
                      if settings.query_database_dialect == "inceptor" else {})
    data_source = create_data_source_adapter(
        settings.query_database_dialect, get_query_engine(),
        statement_timeout_ms=settings.query_statement_timeout_ms, **source_options,
    )

    def validate_current_actor(actor: ActorContext) -> None:
        # 长查询发布前再次核对账号、角色和登录版本，不能只复用请求开始时的身份。
        if actor.authentication_method == "local_jwt":
            authorization = request.headers.get("authorization", "")
            scheme, _, token = authorization.partition(" ")
            if scheme.lower() != "bearer" or not token:
                raise AuthenticationError("AUTH_TOKEN_INVALID", "请重新登录后查询")
            current = authenticate_access_token(request, token)
            if current != actor:
                raise AuthenticationError("AUTH_TOKEN_INVALID", "账号权限已变化，请重新登录")

    def percentage_metadata(catalog, codes, actor):
        # 百分比的源数值编码与分析报告共用一份受治理配置，缺失时普通查值仍可交付原数。
        try:
            extensions = metric_semantics_document(request)
        except ApplicationError as exc:
            if exc.code not in {
                "CONFIG_NOT_INITIALIZED", "CONFIG_STORAGE_UNAVAILABLE", "ANALYSIS_CONFIGURATION_ERROR",
            }:
                raise
            extensions = {}
        semantics = MetricSemantics(
            catalog, secret=settings.jwt_secret, actor_id=actor.subject,
            topics=business_topics_document(request, optional=True), extensions_document=extensions,
            semantics_path=resolve_config_path(PROJECT_DIR, settings.analysis_semantics_path),
            optional_extensions=True,
            fact_percent_rule=settings.fact_percent_rule,
        )
        metadata = {}
        for code in codes:
            descriptor = semantics.descriptor(code)
            encoding = descriptor.get("value_encoding")
            if encoding:
                metadata[code] = {"unit": descriptor["unit"], "value_encoding": encoding}
                role = (descriptor.get("analysis_hint") or {}).get("comparison_role")
                if role:
                    metadata[code]["comparison_role"] = role
        return metadata

    return QueryExecutionApplicationService(
        planner=QueryPlanner(
            dialect=settings.query_database_dialect,
            max_limit=settings.query_result_limit,
        ),
        sql_builder=sql_builder_from_settings(settings),
        actor_validator=validate_current_actor,
        percentage_metadata=percentage_metadata,
        running_stale_after=_running_stale_after(settings),
        data_source=data_source,
        permission_service=ScopedOrganizationPermissionService(
            organization_scope_provider=SqlAlchemyOrganizationScopeProvider(),
            all_organization_org_codes=set(settings.all_organization_org_codes),
            allow_unscoped_development=settings.app_env.lower() in {"development", "test"},
        ),
        # 机构层级只读应用库元数据；排名下级扩展仍受机构权限交集约束。
        org_hierarchy_provider=SqlAlchemyOrgHierarchyProvider(
            root_level=settings.sit_org_head_office_hier_code,
            cohort_level=settings.sit_org_legal_entity_hier_code,
        ),
        organization_scope_provider=SqlAlchemyOrganizationScopeProvider(),
        model_service=get_model_service(request),
        result_enricher=(
            CatalogResultEnricher(get_app_session_factory())
            if settings.query_database_dialect == "inceptor"
            else None
        ),
    )
