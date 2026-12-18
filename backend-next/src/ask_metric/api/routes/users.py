"""用户管理仅维护已有账号的角色和模块，不变更账号凭据或机构。"""

from typing import Annotated

from fastapi import APIRouter, Depends, HTTPException, Query, Response
from pydantic import Field
from sqlalchemy import func, or_, select
from sqlalchemy.orm import load_only

from ask_metric.api.dependencies import require_actor
from ask_metric.application.requests import ActorContext
from ask_metric.domain.module_access import Module, ModuleSelection
from ask_metric.domain.organization_access import HEAD_OFFICE
from ask_metric.infrastructure.db.models import AppUser, OrgTerm
from ask_metric.infrastructure.db.unit_of_work import SqlAlchemyUnitOfWork


def require_super_admin(
    actor: Annotated[ActorContext, Depends(require_actor)],
    response: Response,
) -> ActorContext:
    if actor.role_code != "SYSTEM_ADMIN" or not actor.user_id or actor.org_id != HEAD_OFFICE:
        raise HTTPException(403, "仅超级管理员可以管理用户")
    response.headers["Cache-Control"] = "no-store"
    return actor


router = APIRouter(prefix="/api/v1/users", tags=["users"])
SuperAdmin = Annotated[ActorContext, Depends(require_super_admin)]


class AccessUpdate(ModuleSelection):
    user_id: str = Field(min_length=1, max_length=128)


def _account(user: AppUser, org_name: str, modules: tuple[Module, ...]) -> dict:
    return {
        "id": user.id,
        "username": user.username,
        "display_name": user.display_name,
        "org_code": user.org_code,
        "org_name": org_name,
        "enabled": user.enabled,
        "role_code": user.role_code,
        "modules": modules,
        "can_be_super_admin": user.org_code == HEAD_OFFICE,
    }


@router.get("")
def list_users(
    actor: SuperAdmin,
    search: str = Query(default="", max_length=100),
    page: int = Query(default=1, ge=1, le=1000000),
    page_size: int = Query(default=15, ge=1, le=100),
) -> dict:
    statement = select(AppUser, OrgTerm.org_name).join(
        OrgTerm, OrgTerm.org_code == AppUser.org_code
    )
    if keyword := search.strip():
        statement = statement.where(
            or_(
                *(
                    column.icontains(keyword, autoescape=True)
                    for column in (
                        AppUser.username,
                        AppUser.display_name,
                        AppUser.org_code,
                        OrgTerm.org_name,
                    )
                )
            )
        )
    with SqlAlchemyUnitOfWork() as uow:
        assert uow.session is not None
        total = uow.session.scalar(statement.with_only_columns(func.count(AppUser.id))) or 0
        page = min(page, max(1, (total + page_size - 1) // page_size))
        rows = uow.session.execute(
            statement.options(
                load_only(
                    AppUser.id,
                    AppUser.username,
                    AppUser.display_name,
                    AppUser.org_code,
                    AppUser.role_code,
                    AppUser.enabled,
                )
            )
            .order_by(AppUser.username, AppUser.id)
            .offset((page - 1) * page_size)
            .limit(page_size)
        ).all()
        modules = uow.modules.for_users([user for user, _ in rows])
        return {
            "items": [_account(user, name, modules[user.id]) for user, name in rows],
            "page": page,
            "total": total,
            # 新设管理员由授权人逐项选择，存量未配置管理员保留原生效权限。
            "admin_defaults": [],
        }


@router.put("/access")
def update_access(payload: AccessUpdate, actor: SuperAdmin) -> dict:
    if actor.user_id == payload.user_id:
        raise HTTPException(403, "不能修改自己的角色或权限")
    if payload.role_code == "USER" and payload.modules:
        raise HTTPException(422, "普通用户不能分配管理权限")
    with SqlAlchemyUnitOfWork() as uow:
        assert uow.session is not None
        # 按相同顺序锁定双方，防止两个管理员并发降级彼此。
        accounts = {
            user.id: user
            for user in uow.session.scalars(
                select(AppUser)
                .where(AppUser.id.in_([actor.user_id, payload.user_id]))
                .order_by(AppUser.id)
                .with_for_update()
            )
        }
        caller = accounts.get(actor.user_id or "")
        if (
            not caller
            or not caller.enabled
            or caller.role_code != "SYSTEM_ADMIN"
            or caller.org_code != HEAD_OFFICE
        ):
            raise HTTPException(403, "超级管理员权限已失效")
        user = accounts.get(payload.user_id)
        if not user:
            raise HTTPException(404, "用户不存在")
        if payload.role_code == "SYSTEM_ADMIN" and user.org_code != HEAD_OFFICE:
            raise HTTPException(422, "仅总行账号可设为超级管理员")
        if user.role_code != payload.role_code:
            user.session_version += 1
        user.role_code = payload.role_code
        modules = uow.modules.save(user, payload.modules, actor=caller.id)
        org_name = uow.session.scalar(
            select(OrgTerm.org_name).where(
                OrgTerm.org_code == user.org_code,
            )
        )
        result = _account(user, org_name or user.org_code, modules)
        uow.commit()
        return result
