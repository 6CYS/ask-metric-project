"""基础业务功能对已登录用户开放，管理模块仅管理员可获授权，机构范围和会话归属由原有业务校验独立决定。"""

from typing import Literal, get_args

from pydantic import BaseModel, ConfigDict, Field, field_validator

Module = Literal["metrics", "orgs", "datasets", "query-runs", "llm", "knowledge", "evaluations"]
ALL_MODULES: tuple[Module, ...] = get_args(Module)
ADMIN_DEFAULTS: tuple[Module, ...] = ("query-runs", "knowledge", "evaluations")


class ModuleSelection(BaseModel):
    model_config = ConfigDict(extra="forbid")

    role_code: Literal["SYSTEM_ADMIN", "ADMIN", "USER"]
    modules: list[Module] = Field(max_length=len(ALL_MODULES))

    @field_validator("modules")
    @classmethod
    def unique_modules(cls, values: list[Module]) -> list[Module]:
        if len(values) != len(set(values)):
            raise ValueError("模块不能重复")
        return values


def effective_modules(role: str, grants: list[Module] | None = None) -> tuple[Module, ...]:
    if role == "SYSTEM_ADMIN":
        return ALL_MODULES
    # 旧版可能保存过普通用户的管理模块，读取时保留历史版本但不再授予操作权。
    if role != "ADMIN":
        return ()
    # 从未配置的账号按角色取默认值。显式保存空列表表示已收回全部可选模块。
    if grants is None:
        return ADMIN_DEFAULTS
    return tuple(name for name in ALL_MODULES if name in grants)
