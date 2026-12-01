"""先读取最小引导参数，再加载并完整校验 Nacos 配置，最后创建业务资源。"""

from __future__ import annotations

import os
import re
from pathlib import Path
from typing import Literal

from dotenv import dotenv_values
from pydantic import Field
from pydantic_settings import BaseSettings, SettingsConfigDict

from ask_metric.core.config import PROJECT_DIR, Settings
from ask_metric.core.config_crypto import decrypt_config_value, load_config_sm4_key
from ask_metric.infrastructure.config_center.nacos import (
    AGENT_MODEL_DATA_ID,
    DATASOURCE_DATA_ID,
    MODEL_DATA_ID,
    PROMPTS_DATA_ID,
    RUNTIME_DATA_ID,
    SECURITY_DATA_ID,
    SEMANTIC_DATA_ID,
    ConfigCenterError,
    DocumentSnapshot,
    NacosConfigStore,
    require_config_store,
)

# 节点身份、监听和本地状态路径是启动引导项；业务参数只从 Nacos 读取。
NODE_FIELDS = {
    "tz",
    "host",
    "port",
    "app_node_code",
    "app_idc",
    "app_unit",
    "log_directory",
    "config_history_dir",
    "backend_next_allow_schema_changes",
    "backend_next_allow_non_test_database",
    "business_configuration_storage",
    "model_configuration_storage",
}
FILE_FIELDS = {
    "model_config_path",
    "agent_model_config_path",
    "prompt_config_path",
    "semantic_config_path",
    "model_secret_env_path",
}
# 机构映射影响账号的授权范围，仅接受安全文档中的声明。
SECURITY_ONLY_FIELDS = {"sso_org_code_mapping"}
SENSITIVE_FIELDS = {
    "app_database_url", "query_database_url", "metric_catalog_database_url",
    "org_catalog_database_url", "jwt_secret", "sm2_private_key", "model_admin_token",
    "trusted_proxy_token", "model_chat_api_key", "model_embedding_api_key", "model_rerank_api_key",
}


class BootstrapSettings(BaseSettings):
    nacos_config_enabled: bool = False
    nacos_config_group: str = "ASK_METRIC_CONFIG"
    nacos_prompt_data_id: Literal[
        "sznsznws_backend_prompts.json", "sznsznws_backend_prompts_query_only.json"
    ] = "sznsznws_backend_prompts.json"
    nacos_server_addr: str = ""
    nacos_namespace: str = "public"
    nacos_username: str = ""
    nacos_password: str = Field(default="", repr=False)
    nacos_request_timeout_ms: int = Field(default=5000, gt=0)
    ask_metric_config_sm4_key_file: Path | None = None
    model_config = SettingsConfigDict(
        env_file=PROJECT_DIR / ".env",
        env_file_encoding="utf-8",
        extra="ignore",
    )


class CenterSettings(Settings):
    @classmethod
    def settings_customise_sources(
        cls, settings_cls, init_settings, env_settings, dotenv_settings, file_secret_settings
    ):
        # 旧环境中的业务参数不得覆盖或补齐配置中心，避免检查与运行不一致。
        return (init_settings,)


def load_settings(*, validate_business_configuration: bool = True) -> Settings:
    bootstrap = BootstrapSettings()
    if not bootstrap.nacos_config_enabled:
        return Settings()
    key = (
        load_config_sm4_key(environ={}, key_file=bootstrap.ask_metric_config_sm4_key_file)
        if bootstrap.ask_metric_config_sm4_key_file
        else None
    )
    bootstrap.nacos_password = decrypt_config_value(bootstrap.nacos_password, key)
    store = NacosConfigStore(bootstrap)
    local = {
        k.lower(): v
        for k, v in dotenv_values(PROJECT_DIR / ".env", interpolate=False).items()
        if v is not None
    }
    local.update({k.lower(): v for k, v in os.environ.items()})
    database = local.get("business_configuration_storage") == "database"
    nacos_models = local.get("model_configuration_storage") == "nacos"
    from ask_metric.infrastructure.model.configuration import ModelConfigRepository

    try:
        model = {}
        if not database or nacos_models:
            repository = ModelConfigRepository(Path("unused"), store=store)
            try:
                model = repository.read_document()
                if validate_business_configuration:
                    repository.load()
            except (ConfigCenterError, ValueError, KeyError, TypeError):
                if validate_business_configuration:
                    raise
                # 业务资源按请求校验；管理登录只依赖已验证的安全和数据源引导参数。
                model = {}
    except (ConfigCenterError, ValueError, KeyError, TypeError):
        raise ConfigCenterError("Nacos 模型配置校验失败") from None
    merged = merge_business_documents(store, model, database_configuration=database)
    validate_sensitive_fields(merged, model, key)
    for name in Settings.model_fields:
        if name.startswith("nacos_") or name in NODE_FIELDS:
            if name in local:
                merged[name] = local[name]
    merged.update(bootstrap.model_dump())
    # 模型地址/密钥由凭据解析器读取，Settings 不接收未知字段。
    values = {k: v for k, v in merged.items() if k in Settings.model_fields}
    try:
        result = CenterSettings(**values)
    except ValueError as exc:
        errors = getattr(exc, "errors", None)
        fields = (
            [".".join(map(str, e["loc"])) for e in errors(include_input=False)]
            if callable(errors)
            else []
        )
        raise ConfigCenterError("Nacos 运行配置校验失败：" + ", ".join(fields)) from None
    store.settings = result
    result._config_center = store
    if validate_business_configuration:
        validate_resources(result)
    return result


def _model_references(model, *, keys_only: bool = False) -> set[str]:
    # 仅检查文档中的引用名称及已有密文完整性，不解析停用角色的凭据。
    raw = model if isinstance(model, dict) else model.model_dump(mode="json")
    endpoints = raw.get("models", {})
    # 引导只提取可识别的安全引用；业务正文格式错误留给模型管理/调用接口报告。
    if not isinstance(endpoints, dict):
        return set()
    fields = ("api_key_env",) if keys_only else ("base_url_env", "api_key_env")
    return {
        value
        for endpoint in endpoints.values() if isinstance(endpoint, dict)
        for field in fields
        if isinstance(value := endpoint.get(field), str) and value
    }


def merge_business_documents(store, model, *, database_configuration: bool = False) -> dict:
    """启动和离线加密共用字段校验，阻止拼写错误及节点参数混入。"""
    model_reference_fields = {value.lower() for value in _model_references(model)}
    model_reference_fields.update(
        f"model_{role}_{suffix}"
        for role in ("chat", "embedding", "rerank")
        for suffix in ("api_key", "base_url")
    )
    merged = {}
    for data_id in (RUNTIME_DATA_ID, DATASOURCE_DATA_ID, SECURITY_DATA_ID):
        for name, value in store.read_json(data_id).items():
            name = name.lower()
            if name in SECURITY_ONLY_FIELDS and data_id != SECURITY_DATA_ID:
                raise ConfigCenterError(
                    f"请从 {data_id} 移除字段 {name}，该字段只能在 {SECURITY_DATA_ID} 设置"
                )
            if name in merged:
                raise ConfigCenterError(f"配置字段重复：{name}")
            if name in FILE_FIELDS or name.startswith("ask_metric_config_sm4_key"):
                raise ConfigCenterError(f"配置中心不接受文件路径或主密钥：{name}")
            if name.startswith("nacos_") or name in NODE_FIELDS:
                raise ConfigCenterError(f"节点引导参数不能在配置中心设置：{name}")
            database_secret = (database_configuration and data_id == SECURITY_DATA_ID
                               and re.fullmatch(r"model_[a-z0-9_]+", name))
            if (name not in Settings.model_fields and name not in model_reference_fields
                    and not database_secret):
                raise ConfigCenterError(f"未知配置字段：{name}")
            merged[name] = value
    # 数据库连接必须明确给出，不允许连接本地开发默认库。
    for name in ("app_env", "app_database_url"):
        if not merged.get(name):
            raise ConfigCenterError(f"配置中心缺少必填字段：{name}")
    return merged


def validate_resources(settings: Settings) -> None:
    from ask_metric.infrastructure.model.configuration import (
        ModelConfigRepository,
        PromptConfigRepository,
    )
    from ask_metric.infrastructure.semantic.configuration import SemanticConfigRepository

    if settings.business_configuration_storage == "database":
        from sqlalchemy import create_engine

        from ask_metric.application.agent_runtime_configuration import AgentRuntimeDocument
        from ask_metric.application.database_model_configuration import (
            DatabaseModelConfigRepository,
            DatabasePromptConfigRepository,
        )
        from ask_metric.core.errors import ApplicationError
        from ask_metric.infrastructure.configuration_repository import DatabaseConfigRepository

        # 引导阶段不能调用缓存的 get_app_engine（它会递归加载 Settings），也不能自动建表。
        engine = create_engine(settings.app_database_url, pool_pre_ping=True)
        try:
            repository = DatabaseConfigRepository(engine)
            if settings.model_configuration_storage == "nacos":
                center = require_config_store(settings._config_center)
                ModelConfigRepository(
                    settings.model_config_path, store=center
                ).load()
                AgentRuntimeDocument.model_validate(center.read_json(AGENT_MODEL_DATA_ID))
            else:
                DatabaseModelConfigRepository(repository).load()
            DatabasePromptConfigRepository(repository).load()
        except (ApplicationError, ValueError, KeyError):
            message = (
                "Nacos 模型或应用库提示词校验失败"
                if settings.model_configuration_storage == "nacos"
                else "数据库模型或提示词配置校验失败"
            )
            raise ConfigCenterError(message) from None
        finally:
            engine.dispose()
        return
    remote = settings._config_center
    data_ids: tuple[str, ...] = (MODEL_DATA_ID, PROMPTS_DATA_ID)
    if settings.business_configuration_storage != "database":
        data_ids += (SEMANTIC_DATA_ID,)
    store = DocumentSnapshot(
        {
            name: remote.read_json(name)
            for name in data_ids
        }
    )
    try:
        ModelConfigRepository(settings.model_config_path, store=store).load()
        PromptConfigRepository(settings.prompt_config_path, store=store).load()
        if settings.business_configuration_storage != "database":
            SemanticConfigRepository(settings.semantic_config_path, store=store).load()
    except (ValueError, KeyError, OSError):
        raise ConfigCenterError("Nacos 模型、提示词或语义配置校验失败") from None


def sensitive_config_fields(values: dict, model) -> set[str]:
    sensitive = SENSITIVE_FIELDS | {
        name.lower() for name in _model_references(model, keys_only=True)
    }
    # 数据库模式的模型引用启动后才可读取；安全文档中自定义 MODEL_* 引用同样必须为密文。
    sensitive.update(name for name in values
                     if name not in Settings.model_fields
                     and re.fullmatch(r"model_[a-z0-9_]+", name))
    return sensitive


def validate_sensitive_fields(values: dict, model, key) -> None:
    from ask_metric.core.config_crypto import is_encrypted_config_value

    for name in sensitive_config_fields(values, model):
        value = values.get(name)
        if value:
            if not is_encrypted_config_value(value):
                raise ConfigCenterError(f"Nacos 敏感配置必须使用 SM4 密文：{name}")
            try:
                decrypt_config_value(value, key)
            except ValueError:
                raise ConfigCenterError(f"Nacos 敏感配置解密失败：{name}") from None
