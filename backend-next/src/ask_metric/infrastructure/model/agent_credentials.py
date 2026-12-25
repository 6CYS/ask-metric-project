"""Agent 凭据只新增独立密文。模型版本发布成功后才切换引用，历史请求仍可解析原密钥。"""

import os
from pathlib import Path
from uuid import uuid4

from ask_metric.core.config import Settings
from ask_metric.core.config_crypto import (
    ConfigCryptoError,
    decrypt_config_value,
    encrypt_config_value,
    is_encrypted_config_value,
    load_config_sm4_key,
)
from ask_metric.core.errors import ApplicationError
from ask_metric.infrastructure.config_center.nacos import (
    AGENT_SECURITY_DATA_ID,
    ConfigCenterConflict,
    ConfigCenterError,
    require_config_store,
)

LEGACY_KEY = "AGENT_MODEL_API_KEY"


def _master_key(settings: Settings) -> bytes:
    path = settings.ask_metric_config_sm4_key_file
    try:
        key = load_config_sm4_key(environ={}, key_file=path) if path else load_config_sm4_key()
    except ConfigCryptoError:
        key = None
    if key is None:
        raise ApplicationError(
            "CONFIG_ENCRYPTION_KEY_REQUIRED",
            "请先为后端和 Agent 配置一致的 SM4 主密钥。",
            status_code=503,
        )
    return key


def _directory(settings: Settings) -> Path:
    path = settings.ask_metric_agent_credential_dir
    if path is None and settings.ask_metric_config_sm4_key_file:
        path = settings.ask_metric_config_sm4_key_file.parent / "agent-model-credentials"
    if path is None or not path.is_absolute():
        raise ApplicationError(
            "AGENT_CREDENTIAL_DIRECTORY_REQUIRED",
            "请为后端和 Agent 配置共享凭据目录 ASK_METRIC_AGENT_CREDENTIAL_DIR 的绝对路径。",
            status_code=503,
        )
    return path


def _unavailable() -> ApplicationError:
    return ApplicationError(
        "AGENT_CREDENTIAL_UNAVAILABLE",
        "无法读取问数模型密钥，请核对安全配置和 SM4 主密钥。",
        status_code=503,
    )


def read_agent_key(settings: Settings, reference: str) -> str | None:
    """只接收已验证的当前模型引用，不允许调用方指定任意配置名。"""
    try:
        if settings._config_center is not None:
            store = require_config_store(settings._config_center)
            document = store.read_json(AGENT_SECURITY_DATA_ID)
            entries = [v for k, v in document.items() if k.upper() == reference]
            if not entries:
                return None
            if len(entries) != 1 or not isinstance(entries[0], str):
                raise _unavailable()
            encrypted = entries[0]
        elif reference == LEGACY_KEY:
            # 旧版单体部署的凭据仅对 Agent 启动进程可见。
            return None
        else:
            encrypted = (_directory(settings) / f"{reference}.key").read_text("ascii").strip()
        if not is_encrypted_config_value(encrypted):
            raise _unavailable()
        return decrypt_config_value(encrypted, _master_key(settings))
    except (ConfigCenterError, ConfigCryptoError, OSError, UnicodeError):
        raise _unavailable() from None


def agent_key_status(settings: Settings, reference: str) -> bool | None:
    if settings._config_center is None and reference == LEGACY_KEY:
        return None
    try:
        return bool(read_agent_key(settings, reference))
    except ApplicationError:
        # 安全配置损坏时保留管理员修复入口，不能误报为未配置。
        return None


def stage_agent_key(settings: Settings, secret: str) -> str:
    reference = f"{LEGACY_KEY}_{uuid4().hex.upper()}"
    encrypted = encrypt_config_value(secret, _master_key(settings))
    try:
        if settings._config_center is not None:
            store = require_config_store(settings._config_center)
            document, revision = store.read_json_with_revision(AGENT_SECURITY_DATA_ID)
            if any(k.upper() == reference for k in document):
                raise ConfigCenterConflict
            store.publish_json(
                AGENT_SECURITY_DATA_ID,
                {**document, reference: encrypted},
                expected_revision=revision,
            )
        else:
            directory = _directory(settings)
            directory.mkdir(mode=0o700, parents=True, exist_ok=True)
            path = directory / f"{reference}.key"
            # 文件名不复用；完整写入并关闭后，才允许发布配置引用。
            fd = os.open(path, os.O_CREAT | os.O_EXCL | os.O_WRONLY, 0o600)
            with os.fdopen(fd, "w", encoding="ascii") as stream:
                stream.write(encrypted)
                stream.flush()
                os.fsync(stream.fileno())
    except ConfigCenterConflict:
        raise ApplicationError(
            "CONFIG_VERSION_CONFLICT", "安全配置已更新，请刷新后再试。", status_code=409
        ) from None
    except (ConfigCenterError, OSError):
        raise ApplicationError(
            "AGENT_CREDENTIAL_PUBLISH_FAILED",
            "问数密钥保存未确认，请核对安全配置写入权限。模型配置未切换。",
            status_code=503,
        ) from None
    return reference
