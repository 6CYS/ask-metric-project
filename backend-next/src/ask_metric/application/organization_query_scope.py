"""基于正式层级和账号权限产生唯一机构集合，不执行指标 SQL。"""

import hashlib
import json
from collections.abc import Iterable, Sequence

from pydantic import TypeAdapter

from ask_metric.application.ports import (
    OrgHierarchyProvider,
    PermissionDeniedError,
    PermissionService,
)
from ask_metric.application.requests import ActorContext
from ask_metric.domain.organization_scope import (
    OrganizationHierarchyNode,
    OrganizationHierarchySnapshot,
    OrganizationScopeError,
    OrganizationScopeSpec,
)
from ask_metric.domain.semantics import OrganizationCatalogItem


def resolve_query_scope(
    *, scope: OrganizationScopeSpec | dict, actor: ActorContext,
    organizations: Sequence[OrganizationCatalogItem], permissions: PermissionService,
    hierarchy: OrgHierarchyProvider | None,
    snapshot: OrganizationHierarchySnapshot | None = None,
    expected_fingerprint: str | None = None,
) -> dict:
    scope = TypeAdapter(OrganizationScopeSpec).validate_python(scope)
    if snapshot is None:
        if hierarchy is None:
            raise OrganizationScopeError("CONFIGURATION_ERROR", "机构层级尚未提供可信快照")
        snapshot = hierarchy.snapshot()
    catalog = {item.code: item.name for item in organizations}
    by_code = {node.code: node for node in snapshot.nodes}
    try:
        allowed = permissions.authorized_org_codes(
            actor=actor, available_org_codes=set(by_code), hierarchy_snapshot=snapshot,
            require_full_scope=True,
        )
    except PermissionDeniedError as error:
        raise OrganizationScopeError("PERMISSION_DENIED", "无法确认当前账号的机构权限") from error
    # 全行比较不能裁剪成单个分行后仍按完整排名交付。
    if set(by_code) - allowed:
        raise OrganizationScopeError("PERMISSION_DENIED", "当前账号无权查询完整全行范围")
    codes, path_codes, excluded = snapshot.query_members(
        parent_code=scope.parent_code if scope.kind == "children_of" else None, allowed=allowed,
    )
    if not codes:
        raise OrganizationScopeError(
            "EMPTY_AUTHORIZED_SCOPE", "该机构范围内没有当前账号可查看的机构"
        )
    normalized = scope.model_dump()
    if scope.kind == "authorized_cohort" and scope.exclude_codes:
        omissions = set(scope.exclude_codes)
        if not omissions.issubset(codes):
            raise OrganizationScopeError(
                "SCOPE_EXCLUSION_UNRESOLVED", "待排除机构未能在当前授权集合内完整确认"
            )
        normalized["exclude_codes"] = sorted(omissions)
        codes = [code for code in codes if code not in omissions]
        if not codes:
            raise OrganizationScopeError("EMPTY_QUERY_SCOPE", "扣除指定机构后没有可查询的成员")
    if any(catalog.get(code) != by_code[code].name for code in path_codes):
        raise OrganizationScopeError("CONFIGURATION_ERROR", "机构目录正在变更，请稍后重新查询")
    fingerprint_data = {
        "root_level": snapshot.root_level, "cohort_level": snapshot.cohort_level,
        "scope": normalized, "codes": codes,
        "actor": {
            "subject": actor.subject, "tenant_id": actor.tenant_id,
            "org_id": actor.org_id, "role_code": actor.role_code, "trust_level": actor.trust_level,
        },
    }
    fingerprint = _fingerprint({
        **fingerprint_data, "definition": "query-organization-scope/v2",
        "catalog": _catalog_entries(by_code[code] for code in path_codes),
        **({"excluded": _catalog_entries(excluded)} if excluded else {}),
    })
    if not excluded and expected_fingerprint is not None and expected_fingerprint != fingerprint:
        # 仍接受升级前已保存、范围一致的计划。新计划只记录本次范围的指纹。
        legacy_fingerprint = _fingerprint({
            **fingerprint_data, "definition": "root-direct-legal-entities/v1",
            "authorized": sorted(allowed), "catalog": _catalog_entries(snapshot.nodes),
        })
        if legacy_fingerprint == expected_fingerprint:
            fingerprint = legacy_fingerprint
    return {
        "codes": codes, "names": [catalog[code] for code in codes],
        "scope": normalized, "scope_fingerprint": fingerprint,
        **({"scope_gap": snapshot.member_gap(excluded),
            "scope_gap_org_codes": sorted(node.code for node in excluded)} if excluded else {}),
    }


def _catalog_entries(
    nodes: Iterable[OrganizationHierarchyNode],
) -> list[tuple[str, str, str, str | None]]:
    return sorted(
        (node.code, node.name, node.parent_code or "", node.hierarchy_level) for node in nodes
    )


def _fingerprint(data: dict) -> str:
    return hashlib.sha256(json.dumps(
        data, ensure_ascii=False, sort_keys=True, separators=(",", ":"),
    ).encode()).hexdigest()
