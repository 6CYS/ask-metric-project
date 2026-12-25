"""单体部署的 Agent 模型 JSON。仅保存密钥引用，密文与模型参数分开存放。"""

import hashlib
import os
from pathlib import Path
from tempfile import NamedTemporaryFile
from threading import Lock

from ask_metric.application.agent_runtime_configuration import AgentRuntimeDocument
from ask_metric.core.errors import ApplicationError
from ask_metric.infrastructure.configuration_repository import serialize_document

_publish_lock = Lock()


def read_agent_model_file(path: Path) -> tuple[dict, str]:
    try:
        raw = path.read_bytes()
    except OSError:
        raise ApplicationError(
            "AGENT_RUNTIME_UNAVAILABLE", "请核对单体部署的 Agent 模型 JSON 文件。", status_code=503
        ) from None
    try:
        document = AgentRuntimeDocument.model_validate_json(raw)
    except ValueError:
        raise ApplicationError(
            "AGENT_RUNTIME_INVALID", "Agent 模型 JSON 配置无效。", status_code=503
        ) from None
    return document.model_dump(mode="json"), hashlib.sha256(raw).hexdigest()


def publish_agent_model_file(path: Path, document: dict, *, expected_revision: str) -> str:
    # 单后端进程串行比较版本，原子替换让并发读始终看到完整文档。
    with _publish_lock:
        _, current_revision = read_agent_model_file(path)
        if current_revision != expected_revision:
            raise ApplicationError(
                "CONFIG_VERSION_CONFLICT", "配置已被更新，请刷新后重新编辑。", status_code=409
            )
        raw = serialize_document(document).encode("utf-8")
        temp: Path | None = None
        try:
            with NamedTemporaryFile(dir=path.parent, delete=False) as stream:
                temp = Path(stream.name)
                stream.write(raw)
            os.replace(temp, path)
        except OSError:
            raise ApplicationError(
                "AGENT_RUNTIME_PUBLISH_FAILED", "Agent 模型 JSON 保存失败。", status_code=503
            ) from None
        finally:
            if temp is not None:
                temp.unlink(missing_ok=True)
        return hashlib.sha256(raw).hexdigest()
