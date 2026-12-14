"""业务所需的接口约定及机构权限边界。

Protocol 中的 ... 表示只声明方法签名，不是待补的运行逻辑；实际实现由
api/dependencies.py 装配。这样固定响应测试可以替换模型和数据库而不联网。
"""

from typing import Any, Protocol

from ask_metric.application.requests import ActorContext
from ask_metric.domain.organization_access import can_query_all, valid_account_scope
from ask_metric.domain.organization_scope import OrganizationHierarchySnapshot


class ModelService(Protocol):
    def analyze(self, *, prompt: str, context: dict[str, Any]) -> dict[str, Any]: ...

    def embed(self, texts: list[str]) -> list[list[float]]: ...

    def rerank(
        self, *, query: str, documents: list[str], top_n: int | None = None
    ) -> list[dict[str, Any]]: ...


class MetricCatalog(Protocol):
    def search(self, text: str, *, limit: int = 20) -> list[dict[str, Any]]: ...

    def get_metadata_version(self) -> str: ...


class DataSourceAdapter(Protocol):
    def execute_readonly(
        self, *, sql: str, parameters: dict[str, Any]
    ) -> "DataSourceExecution": ...


class DataSourceExecution(Protocol):
    rows: list[dict[str, Any]]
    latency_ms: int


class QueryResultEnricher(Protocol):
    def enrich(self, rows: list[dict[str, Any]]) -> list[dict[str, Any]]: ...


class PermissionService(Protocol):
    def authorized_org_codes(
        self, *, actor: ActorContext, available_org_codes: set[str] | None = None,
        hierarchy_snapshot: OrganizationHierarchySnapshot | None = None,
        require_full_scope: bool = False,
    ) -> set[str]: ...

    def authorize_logical_dsl(
        self, *, actor: ActorContext, logical_dsl: dict[str, Any]
    ) -> dict[str, Any]: ...


class OrganizationScopeProvider(Protocol):
    def all_org_codes(self) -> set[str]: ...


class OrgHierarchyProvider(Protocol):
    """机构层级只读接口。

    实现按 org_terms 数据自动切换：恰好一个启用机构无上级（唯一根）时按真实
    parent_org_code（迁移 0004 起由目录同步在启用支行层级扩展后写入）返回直接
    下级；层级数据缺失或不完整（半同步窗口）时回退 v1 规则——省级汇总节点的
    直接下级=org_terms 全部启用机构（除自身），普通法人暂无下级数据。
    调用方契约不变。
    """

    def children_of(self, org_code: str) -> list[str]: ...

    def snapshot(self) -> OrganizationHierarchySnapshot: ...

    def root_code(self) -> str | None:
        """层级根节点编码：排名缺机构时的缺省范围；找不到返回 None 交澄清。"""
        ...


class ChannelAdapter(Protocol):
    channel: str

    def verify_request(self, headers: dict[str, str], body: bytes) -> None: ...

    def format_response(self, payload: dict[str, Any]) -> dict[str, Any]: ...


class NoopPermissionService:
    """Development boundary only; production must inject a trusted implementation."""

    def authorize_logical_dsl(
        self, *, actor: ActorContext, logical_dsl: dict[str, Any]
    ) -> dict[str, Any]:
        return logical_dsl

    def authorized_org_codes(
        self, *, actor: ActorContext, available_org_codes: set[str] | None = None,
        hierarchy_snapshot: OrganizationHierarchySnapshot | None = None,
        require_full_scope: bool = False,
    ) -> set[str]:
        return set(available_org_codes or ())


class PermissionDeniedError(ValueError):
    code = "ORG_SCOPE_FORBIDDEN"


class ScopedOrganizationPermissionService:
    """Trusted organization boundary resolved by the configured scope provider."""

    def __init__(
        self,
        *,
        organization_scope_provider: OrganizationScopeProvider | None = None,
        allow_unscoped_development: bool = False,
        all_organization_org_codes: set[str] | None = None,
    ) -> None:
        self.organization_scope_provider = organization_scope_provider
        self.allow_unscoped_development = allow_unscoped_development
        self.all_organization_org_codes = all_organization_org_codes or set()

    def authorized_org_codes(
        self, *, actor: ActorContext, available_org_codes: set[str] | None = None,
        hierarchy_snapshot: OrganizationHierarchySnapshot | None = None,
        require_full_scope: bool = False,
    ) -> set[str]:
        """显式机构与集合共用授权规则；集合使用同一目录快照，避免同步期间混读。"""
        available = available_org_codes
        if actor.trust_level == "development" and self.allow_unscoped_development:
            if available is None and hierarchy_snapshot is not None:
                return {node.code for node in hierarchy_snapshot.nodes}
            return set(available or ())
        if actor.trust_level != "authenticated" or not actor.org_id or not valid_account_scope(
            actor.org_id, actor.role_code
        ):
            raise PermissionDeniedError("账号角色或所属机构无效")
        if hierarchy_snapshot is not None:
            enabled = {node.code for node in hierarchy_snapshot.nodes}
        elif self.organization_scope_provider is not None:
            enabled = self.organization_scope_provider.all_org_codes()
        else:
            enabled = available if available is not None else {actor.org_id}
        if actor.org_id not in enabled:
            raise PermissionDeniedError("用户所属机构不存在或已停用")
        full = can_query_all(actor.org_id, self.all_organization_org_codes)
        if require_full_scope and not full:
            raise PermissionDeniedError("当前账号无权查询完整机构集合")
        allowed = enabled if full else {actor.org_id}
        return allowed if available is None else allowed & available

    def authorize_logical_dsl(
        self, *, actor: ActorContext, logical_dsl: dict[str, Any]
    ) -> dict[str, Any]:
        if actor.trust_level == "development" and self.allow_unscoped_development:
            return logical_dsl
        options = logical_dsl.get("options") or {}
        allowed = self.authorized_org_codes(
            actor=actor,
            require_full_scope=options.get("organization_scope") == "synchronized_catalog",
        )
        requested = list(logical_dsl.get("orgs") or [])
        # 业务查询和历史结果必须完整授权。只有目录浏览在展开前按授权集筛选。
        if not set(requested).issubset(allowed):
            raise PermissionDeniedError("当前账号无权查询所选机构")
        return {**logical_dsl, "orgs": requested or [actor.org_id]}
