"""两级机构的数据范围与管理角色约束，机构层级只用于选取业务对象。"""

from collections.abc import Collection

HEAD_OFFICE = "320000000"
ADMIN_ORG_MESSAGE = "超级管理员仅允许归属于总行，请联系管理员核对所属机构及角色。"


def valid_account_scope(org_code: str | None, role: str) -> bool:
    return bool(org_code) and (
        role in ("USER", "ADMIN") or (role == "SYSTEM_ADMIN" and org_code == HEAD_OFFICE)
    )


def can_query_all(org_code: str | None, configured: Collection[str]) -> bool:
    # 总行配置缺失或混入其他机构时，整项授权失效，保留总行管理员修复入口。
    return org_code == HEAD_OFFICE and len(configured) == 1 and HEAD_OFFICE in configured
