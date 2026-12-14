from sqlalchemy import select
from sqlalchemy.orm import Session, sessionmaker

from ask_metric.infrastructure.db.models import OrgTerm
from ask_metric.infrastructure.db.session import app_read_session


class SqlAlchemyOrganizationScopeProvider:
    """读取当前启用的机构，机构上下级关系不授予数据权限。"""

    def __init__(self, session_factory: sessionmaker[Session] | None = None) -> None:
        self.session_factory = session_factory

    def all_org_codes(self) -> set[str]:
        with app_read_session(self.session_factory) as session:
            return set(session.scalars(
                select(OrgTerm.org_code).where(OrgTerm.enabled.is_(True))
            ))
