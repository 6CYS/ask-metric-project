"""管理员维护业务知识；运行读取仍沿业务主题入口。"""

from typing import Annotated

from fastapi import APIRouter, Depends, Query, Request, Response
from pydantic import BaseModel, ConfigDict, Field, StrictBool
from sqlalchemy import select

from ask_metric.api.configuration import shared_configuration
from ask_metric.api.dependencies import require_actor
from ask_metric.application.business_knowledge import (
    BusinessKnowledgeStore,
    KnowledgeFields,
)
from ask_metric.application.database_business_knowledge import DatabaseBusinessKnowledgeStore
from ask_metric.application.knowledge_workbook import (
    MAX_WORKBOOK_BYTES,
    WorkbookKind,
    decode_workbook,
    encode_workbook,
)
from ask_metric.application.requests import ActorContext
from ask_metric.core.config import PROJECT_DIR
from ask_metric.core.errors import ApplicationError
from ask_metric.infrastructure.db.models import MetricTerm
from ask_metric.infrastructure.db.session import app_read_session
from ask_metric.infrastructure.model.configuration import resolve_config_path


def require_knowledge_admin(actor: Annotated[ActorContext, Depends(require_actor)]) -> None:
    if actor.role_code != "SYSTEM_ADMIN":
        raise ApplicationError(
            "BUSINESS_KNOWLEDGE_FORBIDDEN", "需要系统管理员权限。", status_code=403,
        )


router = APIRouter(prefix="/api/v1/catalog/business-knowledge", tags=["business-knowledge"],
                   dependencies=[Depends(require_knowledge_admin)])


class KnowledgeWrite(KnowledgeFields):
    revision: str = Field(pattern=r"^[a-f0-9]{64}$")


class KnowledgeToggle(BaseModel):
    model_config = ConfigDict(extra="forbid", str_strip_whitespace=True)
    enabled: StrictBool
    revision: str = Field(pattern=r"^[a-f0-9]{64}$")


def knowledge_store(request: Request, actor: ActorContext | None = None) -> BusinessKnowledgeStore:
    if getattr(request.app.state.settings, "business_configuration_storage", "file") == "database":
        return DatabaseBusinessKnowledgeStore(
            shared_configuration(request),
            actor=(actor.user_id or actor.subject) if actor else "system",
        )
    return BusinessKnowledgeStore(resolve_config_path(
        PROJECT_DIR, request.app.state.settings.business_knowledge_path,
    ))


@router.get("")
def list_knowledge(
    request: Request,
    metric_code: Annotated[str | None, Query(min_length=1, max_length=150)] = None,
) -> dict:
    return knowledge_store(request).read(metric_code=metric_code)


def missing_metric_codes(codes: set[str]) -> set[str]:
    if not codes:
        return set()
    ordered = sorted(codes)
    existing: set[str] = set()
    with app_read_session() as session:
        for offset in range(0, len(ordered), 500):
            existing.update(session.scalars(select(MetricTerm.metric_code).where(
                MetricTerm.metric_code.in_(ordered[offset:offset + 500]),
            )))
    return codes - existing


def validate_metric_links(fields: KnowledgeFields) -> None:
    codes = set(fields.metric_codes)
    if fields.report_layout is not None:
        for section in fields.report_layout.sections:
            codes.update(section.metric_codes)
    missing = missing_metric_codes(codes)
    if missing:
        raise ApplicationError(
            "BUSINESS_KNOWLEDGE_METRIC_NOT_FOUND",
            "关联指标不存在，请刷新指标目录后重新选择。", status_code=422,
        )


_XLSX = "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet"


@router.get("/workbook/{kind}", response_class=Response)
def export_workbook(kind: WorkbookKind, request: Request) -> Response:
    entries = knowledge_store(request).read()["items"]
    return Response(
        content=encode_workbook(kind, entries),
        media_type=_XLSX,
        headers={
            "Content-Disposition": f'attachment; filename="{kind}.xlsx"',
            "Cache-Control": "no-store",
        },
    )


async def workbook_bytes(request: Request) -> bytes:
    if request.headers.get("content-type", "").partition(";")[0].strip().lower() != _XLSX:
        raise ApplicationError("KNOWLEDGE_WORKBOOK_TYPE", "请选择 .xlsx 工作簿。", status_code=415)
    data = bytearray()
    async for chunk in request.stream():
        if len(chunk) + len(data) > MAX_WORKBOOK_BYTES:
            raise ApplicationError(
                "KNOWLEDGE_WORKBOOK_TOO_LARGE", "工作簿超过 4 MiB。", status_code=413,
            )
        data.extend(chunk)
    return bytes(data)


@router.post("/workbook/{kind}")
def import_workbook(
    kind: WorkbookKind,
    request: Request,
    data: Annotated[bytes, Depends(workbook_bytes)],
    actor: Annotated[ActorContext, Depends(require_actor)],
    revision: Annotated[str | None, Query(pattern=r"^[a-f0-9]{64}$")] = None,
) -> dict:
    rows = decode_workbook(kind, data)
    codes = set()
    for row in rows:
        codes.update(row.fields["metric_codes"])
        for section in (row.fields.get("report_layout") or {}).get("sections", []):
            codes.update(section["metric_codes"])
    return knowledge_store(request, actor).import_rows(
        kind, rows, revision=revision, missing_codes=missing_metric_codes(codes),
    )


@router.post("", status_code=201)
def create_knowledge(
    payload: KnowledgeWrite, request: Request,
    actor: Annotated[ActorContext, Depends(require_actor)],
) -> dict:
    fields = KnowledgeFields.model_validate(
        payload.model_dump(exclude={"revision"}, exclude_unset=True),
    )
    validate_metric_links(fields)
    return knowledge_store(request, actor).create(fields, payload.revision)


@router.put("/{entry_id}")
def update_knowledge(
    entry_id: str, payload: KnowledgeWrite, request: Request,
    actor: Annotated[ActorContext, Depends(require_actor)],
) -> dict:
    fields = KnowledgeFields.model_validate(
        payload.model_dump(exclude={"revision"}, exclude_unset=True),
    )
    validate_metric_links(fields)
    return knowledge_store(request, actor).update(entry_id, fields, payload.revision)


@router.patch("/{entry_id}/enabled")
def enable_knowledge(
    entry_id: str, payload: KnowledgeToggle, request: Request,
    actor: Annotated[ActorContext, Depends(require_actor)],
) -> dict:
    return knowledge_store(request, actor).set_enabled(entry_id, payload.enabled, payload.revision)
