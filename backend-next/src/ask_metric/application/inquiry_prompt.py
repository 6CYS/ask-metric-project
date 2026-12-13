"""问数的可编辑偏好独立于模型连接和固定工具协议，按请求绑定不可变版本。"""

from typing import Self

from pydantic import BaseModel, ConfigDict, Field, field_validator, model_validator

from ask_metric.core.errors import ApplicationError
from ask_metric.infrastructure.configuration_repository import (
    ConfigSnapshot,
    DatabaseConfigRepository,
    serialize_document,
)

RESOURCE = "inquiry-prompt"
BASELINE = "builtin-1"


class InquiryPrompt(BaseModel):
    model_config = ConfigDict(extra="forbid", str_strip_whitespace=True)

    behavior: str = Field(max_length=1200)
    style: str = Field(max_length=1200)

    @field_validator("behavior", "style")
    @classmethod
    def validate_variables(cls, text: str) -> str:
        remainder = text.replace("{calendar_date}", "")
        if "{" in remainder or "}" in remainder or "\x00" in text:
            raise ValueError("仅支持 {calendar_date}，不能使用其他变量或表达式")
        return text


class InquiryPromptChange(BaseModel):
    model_config = ConfigDict(extra="forbid")

    revision: str = Field(min_length=1, max_length=64)
    document: InquiryPrompt | None = None
    rollback_version_id: str | None = Field(default=None, min_length=1, max_length=36)

    @model_validator(mode="after")
    def check_action(self) -> Self:
        if (self.document is None) == (self.rollback_version_id is None):
            raise ValueError("只能发布新内容或回滚到一个历史版本")
        return self


def _document(snapshot: ConfigSnapshot) -> InquiryPrompt:
    try:
        return InquiryPrompt.model_validate_json(snapshot.content)
    except ValueError as error:
        raise ApplicationError(
            "INQUIRY_PROMPT_INVALID", "问数提示词配置无效，请核对版本。", status_code=503
        ) from error


def _item(snapshot: ConfigSnapshot) -> dict:
    return {
        "version_id": snapshot.id,
        "version_number": snapshot.version_number,
        "created_ms": snapshot.created_ms,
        "created_by": snapshot.created_by,
        "action": snapshot.action,
        "document": _document(snapshot).model_dump(),
    }


def _baseline() -> dict:
    return {
        "version_id": BASELINE,
        "version_number": 0,
        "document": InquiryPrompt(behavior="", style="").model_dump(),
    }


def runtime_prompt(repository: DatabaseConfigRepository, version_id: str) -> dict:
    # 未发布过的环境和旧操作只使用内置规范。缺失被绑定的版本时不得改用当前版本。
    if version_id == BASELINE:
        return _baseline()
    if version_id == "current":
        try:
            snapshot = repository.read(RESOURCE)
        except ApplicationError as error:
            if error.code != "CONFIG_NOT_INITIALIZED":
                raise
            return _baseline()
    else:
        snapshot = repository.version(RESOURCE, version_id)
    return {
        "version_id": snapshot.id,
        "version_number": snapshot.version_number,
        "document": _document(snapshot).model_dump(),
    }


def prompt_history(repository: DatabaseConfigRepository) -> dict:
    versions = repository.versions(RESOURCE, limit=30)
    if not versions:
        return {"current": _baseline(), "revision": BASELINE, "history": []}
    return {
        "current": _item(versions[0]),
        "revision": versions[0].revision,
        "history": [_item(snapshot) for snapshot in versions[1:]],
    }


def change_prompt(
    repository: DatabaseConfigRepository, body: InquiryPromptChange, actor: str
) -> dict:
    if body.document is not None:
        content = serialize_document(body.document.model_dump())
        if body.revision == BASELINE:
            repository.initialize(
                RESOURCE,
                RESOURCE,
                content,
                actor=actor,
                default_content=serialize_document(_baseline()["document"]),
            )
        else:
            repository.publish(RESOURCE, content, expected_revision=body.revision, actor=actor)
    elif body.rollback_version_id:
        source = repository.version(RESOURCE, body.rollback_version_id)
        _document(source)
        repository.publish(
            RESOURCE,
            source.content,
            expected_revision=body.revision,
            actor=actor,
            action="rollback",
            source_version_id=source.id,
        )
    return prompt_history(repository)
