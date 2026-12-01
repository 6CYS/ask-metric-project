"""配置读写共用应用库；测试可注入专属仓库，不改变正式数据库连接设置。"""

import logging
from typing import TYPE_CHECKING

from fastapi import Request

if TYPE_CHECKING:
    from ask_metric.infrastructure.model.configuration import (
        ModelConfigRepository,
        PromptConfigRepository,
    )

from ask_metric.core.errors import ApplicationError
from ask_metric.infrastructure.configuration_repository import DatabaseConfigRepository
from ask_metric.infrastructure.db.session import get_app_engine


def shared_configuration(request: Request) -> DatabaseConfigRepository:
    repository = getattr(request.app.state, "shared_configuration_repository", None)
    return repository if repository is not None else DatabaseConfigRepository(get_app_engine())


def metric_semantics_document(request: Request) -> dict | None:
    from ask_metric.application.database_metric_semantics import read_metric_semantics

    if getattr(request.app.state.settings, "business_configuration_storage", "file") == "database":
        return read_metric_semantics(shared_configuration(request))[0]
    return None


def filter_registry_document(request: Request) -> dict:
    from ask_metric.application.analysis_filter import file_filter_registry
    from ask_metric.application.database_runtime_configuration import INQUIRY_TOPICS_RESOURCE

    if getattr(request.app.state.settings, "business_configuration_storage", "file") != "database":
        return file_filter_registry()
    try:
        return shared_configuration(request).read(INQUIRY_TOPICS_RESOURCE).document()
    except ValueError:
        logging.getLogger(__name__).warning("filter_registry_invalid")
        return {}
    except ApplicationError as error:
        if error.code not in {"CONFIG_NOT_INITIALIZED", "CONFIG_STORAGE_UNAVAILABLE"}:
            raise
        logging.getLogger(__name__).warning("filter_registry_unavailable code=%s", error.code)
        return {}


def business_topics_document(request: Request, *, optional: bool = False) -> dict | None:
    from ask_metric.application.database_runtime_configuration import read_business_topics

    if getattr(request.app.state.settings, "business_configuration_storage", "file") == "database":
        try:
            return read_business_topics(shared_configuration(request))
        except ApplicationError as error:
            if not optional or error.code not in {
                "CONFIG_NOT_INITIALIZED", "CONFIG_STORAGE_UNAVAILABLE", "TOPIC_CONFIG_INVALID",
            }:
                raise
            logging.getLogger(__name__).warning("business_topics_unavailable code=%s", error.code)
            # 空目录显式禁止使用其他环境的本地主题定义。
            return {}
    return None


def semantic_repository(request: Request):
    from ask_metric.application.database_runtime_configuration import (
        DatabaseSemanticConfigRepository,
    )
    from ask_metric.core.config import PROJECT_DIR
    from ask_metric.infrastructure.model.configuration import resolve_config_path
    from ask_metric.infrastructure.semantic.configuration import SemanticConfigRepository

    settings = request.app.state.settings
    if getattr(settings, "business_configuration_storage", "file") == "database":
        return DatabaseSemanticConfigRepository(shared_configuration(request))
    return SemanticConfigRepository(
        resolve_config_path(PROJECT_DIR, settings.semantic_config_path),
        store=settings._config_center,
    )


def model_repositories(
    request: Request,
    *,
    actor: str = "runtime",
) -> tuple["ModelConfigRepository", "PromptConfigRepository"]:
    from ask_metric.application.database_model_configuration import (
        DatabaseModelConfigRepository,
        DatabasePromptConfigRepository,
    )
    from ask_metric.core.config import PROJECT_DIR
    from ask_metric.infrastructure.config_center.nacos import require_config_store
    from ask_metric.infrastructure.model.configuration import (
        ModelConfigRepository,
        PromptConfigRepository,
        resolve_config_path,
    )
    from ask_metric.infrastructure.model.nacos_configuration import NacosModelConfigRepository

    settings = request.app.state.settings
    if getattr(settings, "business_configuration_storage", "file") == "database":
        repository = shared_configuration(request)
        prompts = DatabasePromptConfigRepository(repository)
        source = getattr(settings, "model_configuration_storage", "inherit")
        if source == "nacos":
            center = require_config_store(settings._config_center)
            return NacosModelConfigRepository(center), prompts
        if source == "file":
            return ModelConfigRepository(
                resolve_config_path(PROJECT_DIR, settings.model_config_path)
            ), prompts
        return DatabaseModelConfigRepository(repository, actor=actor), prompts
    return (
        ModelConfigRepository(
            resolve_config_path(PROJECT_DIR, settings.model_config_path),
            store=settings._config_center,
        ),
        PromptConfigRepository(
            resolve_config_path(PROJECT_DIR, settings.prompt_config_path),
            store=settings._config_center,
        ),
    )
