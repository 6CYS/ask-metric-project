"""可执行机构范围与启用机构的层级快照。"""

import re
import unicodedata
from dataclasses import dataclass
from typing import Annotated, Literal

from pydantic import (
    BaseModel,
    ConfigDict,
    Field,
    SerializerFunctionWrapHandler,
    StringConstraints,
    model_serializer,
)

from ask_metric.core.errors import ApplicationError

# 集合原文必须完整表达量词或授权范围；不能只凭“农商行”后缀扩大具体机构。
_COHORT_BANK = r"(?:农村商业银行|农商银行|农商行|银行|行)"
_COHORT_QUANTIFIER = r"(?:各家|各个|各|所有|全部|每家|每个)"
_COHORT_AREA = r"(?:全省|省内|全辖|辖内)"
_COHORT_ACCESS = (
    r"(?:(?:我|当前|本)?(?:账号|账户|用户)?"
    r"(?:有权限查看|有权查看|权限范围内|权限内|可查看|能查看|可见)的?)"
)
_COHORT_SOURCE = re.compile(
    rf"(?:在)?(?:"
    rf"{_COHORT_ACCESS}(?:{_COHORT_AREA})?(?:的)?(?:{_COHORT_QUANTIFIER})?"
    rf"|{_COHORT_AREA}(?:的)?(?:{_COHORT_QUANTIFIER})?"
    rf"|{_COHORT_QUANTIFIER}"
    rf"){_COHORT_BANK}(?:范围内)?"
)


def is_authorized_cohort_source(cohort: str, source_text: str) -> bool:
    """正式集合的受控原文语法；业务接口与验收桩共享同一判定。"""
    normalized = re.sub(r"\s+", "", unicodedata.normalize("NFKC", source_text))
    return cohort == "rural_commercial_banks" and _COHORT_SOURCE.fullmatch(normalized) is not None


def cohort_source_candidate(question: str) -> str | None:
    """仅定位原文中唯一的正式集合名称，供调用方纠正摘录；不据此选择查询范围。"""
    names = {match.group() for match in _COHORT_SOURCE.finditer(question)}
    return names.pop() if len(names) == 1 else None


OrganizationCode = Annotated[
    str, StringConstraints(strip_whitespace=True, min_length=1, max_length=128)
]


class AuthorizedCohortScope(BaseModel):
    model_config = ConfigDict(extra="forbid")
    kind: Literal["authorized_cohort"]
    cohort: Literal["rural_commercial_banks"]
    exclude_codes: list[OrganizationCode] = Field(default_factory=list, max_length=100)

    @model_serializer(mode="wrap")
    def serialize_scope(self, serializer: SerializerFunctionWrapHandler) -> dict:
        # 旧回执与幂等键按完整请求签名，无排除条件时保持原序列化形态。
        result = serializer(self)
        if not self.exclude_codes:
            result.pop("exclude_codes", None)
        return result


class ChildrenOfScope(BaseModel):
    model_config = ConfigDict(extra="forbid")
    kind: Literal["children_of"]
    parent_code: OrganizationCode


OrganizationScopeSpec = Annotated[
    AuthorizedCohortScope | ChildrenOfScope, Field(discriminator="kind")
]


class OrganizationScopeError(ApplicationError):
    def __init__(self, code: str, message: str) -> None:
        super().__init__(
            code, message,
            status_code=403 if code in {"PERMISSION_DENIED", "EMPTY_AUTHORIZED_SCOPE"} else 409,
        )


@dataclass(frozen=True)
class OrganizationHierarchyNode:
    code: str
    name: str
    parent_code: str | None
    hierarchy_level: str | None


@dataclass(frozen=True)
class OrganizationHierarchySnapshot:
    """同一读取得到的目录与授权层级；新查询不使用旧的名称推断回退。"""

    nodes: tuple[OrganizationHierarchyNode, ...]
    root_level: str = "1"
    cohort_level: str = "3"

    def query_members(
        self, *, parent_code: str | None, allowed: set[str],
    ) -> tuple[list[str], set[str], list[OrganizationHierarchyNode]]:
        """只校验本次集合及其父链。未参与的目录记录不能阻断查询。"""
        by_code = {node.code: node for node in self.nodes}
        if parent_code is None:
            roots = [node for node in self.nodes if node.hierarchy_level == self.root_level]
            if self.root_level == self.cohort_level or len(roots) != 1:
                raise _invalid_hierarchy()
            parent = roots[0]
            # 法人标记与根的直属关系应当一致，两者任一命中均须核验。
            members = [
                node for node in self.nodes if node.code in allowed
                and (node.hierarchy_level == self.cohort_level or node.parent_code == parent.code)
            ]
        else:
            parent = by_code.get(parent_code)
            if parent is None or parent_code not in allowed:
                raise OrganizationScopeError("PERMISSION_DENIED", "指定机构范围不可用")
            members = [
                node for node in self.nodes
                if node.code in allowed and node.parent_code == parent_code
            ]

        validated: set[str] = set()
        def validate_path(node: OrganizationHierarchyNode) -> None:
            path: set[str] = set()
            while node.code not in validated:
                if node.code in path or not node.hierarchy_level:
                    raise _invalid_hierarchy()
                path.add(node.code)
                if node.hierarchy_level == self.root_level:
                    if node.parent_code:
                        raise _invalid_hierarchy()
                    break
                ancestor = by_code.get(node.parent_code) if node.parent_code else None
                if ancestor is None or (
                    (ancestor.hierarchy_level == self.root_level)
                    != (node.hierarchy_level == self.cohort_level)
                ):
                    raise _invalid_hierarchy()
                node = ancestor
            validated.update(path)

        validate_path(parent)
        codes, excluded = [], []
        for node in members:
            try:
                if parent_code is None and node.parent_code != parent.code:
                    raise _invalid_hierarchy()
                validate_path(node)
            except OrganizationScopeError:
                excluded.append(node)
            else:
                codes.append(node.code)
        return sorted(codes), validated, excluded

    @staticmethod
    def member_gap(excluded: list[OrganizationHierarchyNode]) -> str:
        names = "、".join(f"{node.name}（{node.code}）" for node in sorted(
            excluded, key=lambda item: item.code,
        ))
        return f"{names}的机构层级配置异常，未纳入本次集合，无法确认完整范围的排名。"

    def validated_root(self) -> str:
        def invalid() -> None:
            raise _invalid_hierarchy()

        by_code = {node.code: node for node in self.nodes}
        if not by_code or len(by_code) != len(self.nodes):
            invalid()
        if self.root_level == self.cohort_level:
            invalid()
        if any(not node.code or not node.name or not node.hierarchy_level for node in self.nodes):
            invalid()
        roots = [node.code for node in self.nodes if not node.parent_code]
        if len(roots) != 1:
            invalid()
        root = roots[0]
        if by_code[root].hierarchy_level != self.root_level:
            invalid()
        for node in self.nodes:
            if node.code != root and node.hierarchy_level == self.root_level:
                invalid()
            if node.code != root and node.parent_code not in by_code:
                invalid()
            # 法人行集合必须与省级根的直接下级一致，禁止支行混排或中间层猜测。
            if (node.parent_code == root) != (node.hierarchy_level == self.cohort_level):
                invalid()
            seen: set[str] = set()
            current = node.code
            while current != root:
                if current in seen or current not in by_code:
                    invalid()
                seen.add(current)
                current = by_code[current].parent_code or ""
        return root

    def descendants_including(self, org_code: str) -> set[str]:
        enabled = {node.code for node in self.nodes}
        if org_code not in enabled:
            return set()
        allowed = {org_code}
        frontier = {org_code}
        while frontier:
            frontier = {
                node.code for node in self.nodes if node.parent_code in frontier
            } - allowed
            allowed.update(frontier)
        return allowed


def _invalid_hierarchy() -> OrganizationScopeError:
    return OrganizationScopeError(
        "CONFIGURATION_ERROR", "机构层级配置不完整或不一致，暂时无法确定查询范围"
    )
