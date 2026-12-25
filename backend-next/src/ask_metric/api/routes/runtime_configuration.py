"""仅暴露Agent实际需要的已知资源；不是按任意配置键读取的通用接口。"""

from typing import Annotated

from fastapi import APIRouter, Depends, Header, Request, Response
from pydantic import BaseModel, ConfigDict, SecretStr

from ask_metric.api.configuration import shared_configuration
from ask_metric.api.dependencies import require_actor
from ask_metric.api.routes.model_config import _require_config_read, _require_config_write
from ask_metric.application.agent_model_draft import validate_agent_draft
from ask_metric.application.agent_runtime_configuration import (
    AGENT_RUNTIME_RESOURCE,
    AgentRuntimeDocument,
)
from ask_metric.application.configuration_setup import (
    initialize_management_configuration,
    missing_resources,
)
from ask_metric.application.inquiry_prompt import (
    InquiryPromptChange,
    change_prompt,
    prompt_history,
    runtime_prompt,
)
from ask_metric.application.requests import ActorContext
from ask_metric.core.config import PROJECT_DIR, Settings
from ask_metric.core.errors import ApplicationError
from ask_metric.infrastructure.config_center.nacos import (
    AGENT_MODEL_DATA_ID,
    ConfigCenterConflict,
    ConfigCenterError,
    require_config_store,
)
from ask_metric.infrastructure.configuration_repository import serialize_document
from ask_metric.infrastructure.model.agent_credentials import (
    agent_key_status,
    read_agent_key,
    stage_agent_key,
)
from ask_metric.infrastructure.model.agent_probe import probe_agent_model, validate_agent_endpoint
from ask_metric.infrastructure.model.configuration import resolve_config_path
from ask_metric.infrastructure.model.file_agent_configuration import (
    publish_agent_model_file,
    read_agent_model_file,
)

router = APIRouter(
    prefix="/api/v1/runtime-config", tags=["runtime-config"], dependencies=[Depends(require_actor)]
)


def _require_database(request: Request) -> None:
    if request.app.state.settings.business_configuration_storage != "database":
        raise ApplicationError(
            "CONFIG_DATABASE_DISABLED", "配置数据库来源尚未启用", status_code=503
        )


@router.get("/status")
def configuration_status(
    request: Request,
    response: Response,
    actor: Annotated[ActorContext, Depends(require_actor)],
) -> dict:
    _require_config_read(actor)
    _require_database(request)
    response.headers["Cache-Control"] = "no-store"
    settings = request.app.state.settings
    return {
        "missing_resources": missing_resources(
            shared_configuration(request),
            models_in_database=settings.model_configuration_storage == "inherit",
        ),
        "write_enabled": bool(settings.model_admin_write_enabled),
        "write_token_required": bool(settings.model_admin_token_required),
    }


@router.post("/initialize")
def initialize_configuration(
    request: Request,
    actor: Annotated[ActorContext, Depends(require_actor)],
    admin_token: Annotated[str | None, Header(alias="X-Model-Admin-Token")] = None,
) -> dict:
    _require_config_write(request.app.state.settings, actor, admin_token)
    _require_database(request)
    repository = shared_configuration(request)
    models_in_database = request.app.state.settings.model_configuration_storage == "inherit"
    created = initialize_management_configuration(
        repository, actor=actor.user_id or actor.subject, models_in_database=models_in_database
    )
    return {
        "created_resources": created,
        "missing_resources": missing_resources(repository, models_in_database=models_in_database),
    }


@router.get("/agent-runtime")
@router.get("/agent-runtime/{version_id}")
def agent_runtime(
    request: Request,
    response: Response,
    actor: Annotated[ActorContext, Depends(require_actor)],
    version_id: str | None = None,
    management: bool = False,
    prompt_version: str | None = None,
) -> dict:
    response.headers["Cache-Control"] = "no-store"
    _require_database(request)
    if management:
        _require_config_read(actor)
    result = _agent_model(request, version_id)
    if management:
        return _management_snapshot(request.app.state.settings, result)
    # 普通模型管理及旧版调用不请求提示词，避免改变其契约。
    if prompt_version:
        result["inquiry_prompt"] = runtime_prompt(shared_configuration(request), prompt_version)
    return result


@router.get("/inquiry-prompt")
def inquiry_prompt(
    request: Request,
    response: Response,
    actor: Annotated[ActorContext, Depends(require_actor)],
) -> dict:
    _require_config_read(actor)
    _require_database(request)
    response.headers["Cache-Control"] = "no-store"
    return prompt_history(shared_configuration(request))


@router.put("/inquiry-prompt")
def update_inquiry_prompt(
    body: InquiryPromptChange,
    request: Request,
    actor: Annotated[ActorContext, Depends(require_actor)],
    admin_token: Annotated[str | None, Header(alias="X-Model-Admin-Token")] = None,
) -> dict:
    _require_config_write(request.app.state.settings, actor, admin_token)
    _require_database(request)
    return change_prompt(shared_configuration(request), body, actor.user_id or actor.subject)


def _agent_model(request: Request, version_id: str | None) -> dict:
    settings = request.app.state.settings
    if settings.model_configuration_storage == "file":
        file_document, revision = read_agent_model_file(
            resolve_config_path(PROJECT_DIR, settings.agent_model_config_path)
        )
        if version_id is not None and version_id != revision:
            raise ApplicationError(
                "CONFIG_VERSION_NOT_FOUND",
                "本轮绑定的 Agent 模型配置已变更，请重新发起本轮或测评。",
                status_code=409,
            )
        return {"version_id": revision, "revision": revision, "document": file_document}
    if settings.model_configuration_storage == "nacos":
        try:
            store = require_config_store(settings._config_center)
            raw, revision = store.read_json_with_revision(AGENT_MODEL_DATA_ID)
        except ConfigCenterError:
            raise ApplicationError(
                "AGENT_RUNTIME_UNAVAILABLE", "请核对 Nacos 中的 Agent 模型配置。", status_code=503
            ) from None
        if version_id is not None and version_id != revision:
            raise ApplicationError(
                "CONFIG_VERSION_NOT_FOUND",
                "本轮绑定的 Agent 模型配置已变更，请重新发起本轮或测评。",
                status_code=409,
            )
        try:
            document = AgentRuntimeDocument.model_validate(raw)
        except ValueError:
            raise ApplicationError(
                "AGENT_RUNTIME_INVALID", "Nacos 中的 Agent 模型配置无效。", status_code=503
            ) from None
        return {
            "version_id": revision,
            "revision": revision,
            "document": document.model_dump(mode="json"),
        }
    repository = shared_configuration(request)
    snapshot = (
        repository.version(AGENT_RUNTIME_RESOURCE, version_id)
        if version_id
        else repository.read(AGENT_RUNTIME_RESOURCE)
    )
    try:
        document = AgentRuntimeDocument.model_validate(snapshot.document())
    except ValueError as error:
        raise ApplicationError(
            "AGENT_RUNTIME_INVALID", "数据库Agent运行配置无效", status_code=503
        ) from error
    return {
        "version_id": snapshot.id,
        "revision": snapshot.revision,
        "document": document.model_dump(mode="json"),
    }


def _management_snapshot(settings: Settings, snapshot: dict) -> dict:
    storage = settings.model_configuration_storage
    return {
        **snapshot,
        "storage": "database" if storage == "inherit" else storage,
        "api_key_configured": agent_key_status(
            settings, snapshot["document"]["model"]["apiKeyEnv"]
        ),
    }


class AgentRuntimeWrite(BaseModel):
    model_config = ConfigDict(extra="forbid")
    revision: str
    document: AgentRuntimeDocument
    api_key: SecretStr | None = None


def _prepare_agent_draft(
    request: Request, body: AgentRuntimeWrite, actor: ActorContext, admin_token: str | None
) -> str:
    _require_config_write(request.app.state.settings, actor, admin_token)
    _require_database(request)
    if not body.revision:
        raise ApplicationError(
            "CONFIG_VERSION_REQUIRED", "请刷新后以当前模型配置版本操作。", status_code=409
        )
    current = _agent_model(request, None)
    if body.revision != current["revision"]:
        raise ApplicationError(
            "CONFIG_VERSION_CONFLICT", "配置已被更新，请刷新后重新编辑。", status_code=409
        )
    new_key = body.api_key.get_secret_value().strip() if body.api_key is not None else ""
    validate_agent_draft(
        body.document, AgentRuntimeDocument.model_validate(current["document"]), new_key
    )
    validate_agent_endpoint(body.document.model.baseUrl)
    return new_key


@router.post("/agent-runtime/test")
def test_agent_runtime(
    body: AgentRuntimeWrite,
    request: Request,
    actor: Annotated[ActorContext, Depends(require_actor)],
    admin_token: Annotated[str | None, Header(alias="X-Model-Admin-Token")] = None,
) -> dict:
    key = _prepare_agent_draft(request, body, actor, admin_token)
    if not key:
        key = read_agent_key(request.app.state.settings, body.document.model.apiKeyEnv) or ""
    if not key:
        raise ApplicationError(
            "AGENT_CREDENTIAL_REQUIRED",
            "后端无法读取当前 Agent 的启动密钥，请填写 API Key 后再测试。",
            status_code=422,
        )
    return probe_agent_model(body.document, key)


@router.put("/agent-runtime")
def update_agent_runtime(
    body: AgentRuntimeWrite,
    request: Request,
    actor: Annotated[ActorContext, Depends(require_actor)],
    admin_token: Annotated[str | None, Header(alias="X-Model-Admin-Token")] = None,
) -> dict:
    new_key = _prepare_agent_draft(request, body, actor, admin_token)
    settings = request.app.state.settings
    if new_key:
        body.document.model.apiKeyEnv = stage_agent_key(settings, new_key)
    return _management_snapshot(settings, _publish_agent_model(request, actor, body))


def _publish_agent_model(request: Request, actor: ActorContext, body: AgentRuntimeWrite) -> dict:
    settings = request.app.state.settings
    if settings.model_configuration_storage == "file":
        document = body.document.model_dump(mode="json")
        revision = publish_agent_model_file(
            resolve_config_path(PROJECT_DIR, settings.agent_model_config_path),
            document,
            expected_revision=body.revision,
        )
        return {"version_id": revision, "revision": revision, "document": document}
    if settings.model_configuration_storage == "nacos":
        document = body.document.model_dump(mode="json")
        try:
            store = require_config_store(settings._config_center)
            revision = store.publish_json(
                AGENT_MODEL_DATA_ID, document, expected_revision=body.revision
            )
        except ConfigCenterConflict:
            raise ApplicationError(
                "CONFIG_VERSION_CONFLICT", "配置已被更新，请刷新后重新编辑。", status_code=409
            ) from None
        except ConfigCenterError:
            raise ApplicationError(
                "AGENT_RUNTIME_PUBLISH_FAILED", "Nacos Agent 模型配置发布未确认。", status_code=503
            ) from None
        return {"version_id": revision, "revision": revision, "document": document}
    snapshot = shared_configuration(request).publish(
        AGENT_RUNTIME_RESOURCE,
        serialize_document(body.document.model_dump(mode="json")),
        expected_revision=body.revision,
        actor=actor.user_id or actor.subject,
    )
    return {
        "version_id": snapshot.id,
        "revision": snapshot.revision,
        "document": snapshot.document(),
    }
