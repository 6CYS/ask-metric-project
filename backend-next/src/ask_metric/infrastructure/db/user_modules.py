"""用户授权使用应用库共享配置表，不依赖模型、知识配置的存储模式。"""

from hashlib import sha256

from pydantic import ValidationError
from sqlalchemy import and_, select
from sqlalchemy.exc import SQLAlchemyError
from sqlalchemy.orm import Session

from ask_metric.core.errors import ApplicationError
from ask_metric.domain.module_access import Module, ModuleSelection, effective_modules
from ask_metric.infrastructure.configuration_repository import (
    DatabaseConfigRepository,
    serialize_document,
)
from ask_metric.infrastructure.db.configuration import config_resources, config_versions
from ask_metric.infrastructure.db.models import AppUser

RESOURCE_TYPE = "user-modules"


def _key(user: AppUser) -> str:
    return f"{RESOURCE_TYPE}:{user.id}"


def _unavailable() -> ApplicationError:
    return ApplicationError(
        "USER_ACCESS_UNAVAILABLE",
        "用户授权配置不可用，请检查应用库配置。",
        status_code=503,
    )


class UserModuleRepository:
    def __init__(self, session: Session) -> None:
        self.session = session

    def for_user(self, user: AppUser) -> tuple[Module, ...]:
        return self.for_users([user])[user.id]

    def for_users(self, users: list[AppUser]) -> dict[str, tuple[Module, ...]]:
        result = {user.id: effective_modules(user.role_code) for user in users}
        # 超级管理员始终由账号角色识别，无需加载任何可选模块配置。
        accounts = {_key(user): user for user in users if user.role_code != "SYSTEM_ADMIN"}
        if not accounts:
            return result
        head, version = config_resources.c, config_versions.c
        # 只允许从未授权的账号缺省。已有版本头但正文缺失、串号或损坏时，禁止恢复默认权限。
        query = (
            select(head.resource_key, head.resource_type, head.revision, version.content)
            .select_from(
                config_resources.outerjoin(
                    config_versions,
                    and_(
                        version.id == head.current_version_id,
                        version.resource_key == head.resource_key,
                        version.version_number == head.version_number,
                        version.revision == head.revision,
                        version.format_version == 1,
                    ),
                )
            )
            .where(head.resource_key.in_(accounts.keys()))
        )
        try:
            for key, kind, revision, content in self.session.execute(query):
                if (
                    kind != RESOURCE_TYPE
                    or not isinstance(content, str)
                    or sha256(content.encode()).hexdigest() != revision
                ):
                    raise _unavailable()
                account = accounts[key]
                selection = ModuleSelection.model_validate_json(content)
                if selection.role_code != account.role_code:
                    raise _unavailable()
                result[account.id] = effective_modules(account.role_code, selection.modules)
        except (SQLAlchemyError, ValidationError) as error:
            raise _unavailable() from error
        return result

    def save(
        self,
        user: AppUser,
        modules: list[Module] | None,
        *,
        actor: str,
    ) -> tuple[Module, ...]:
        """调用方已锁定账号行。角色只由账号决定，配置中的角色仅用于核对。"""
        key = _key(user)
        selected = effective_modules(user.role_code, modules)
        content = serialize_document({"role_code": user.role_code, "modules": list(selected)})
        try:
            head = (
                self.session.execute(
                    select(config_resources)
                    .where(config_resources.c.resource_key == key)
                    .with_for_update()
                )
                .mappings()
                .first()
            )
            if head is not None:
                if head["resource_type"] != RESOURCE_TYPE:
                    raise _unavailable()
                if head["revision"] == sha256(content.encode()).hexdigest():
                    return self.for_user(user)
            DatabaseConfigRepository.append_version(
                self.session.connection(),
                key,
                content,
                actor=actor,
                previous_version=head["version_number"] if head else 0,
                resource_type=RESOURCE_TYPE,
            )
        except SQLAlchemyError as error:
            raise _unavailable() from error
        return selected
