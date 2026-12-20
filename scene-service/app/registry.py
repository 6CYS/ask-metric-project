"""仅在显式启用时注册临时实例，心跳交给与问数后端相同的 Nacos SDK。"""

import logging
from collections.abc import AsyncIterator
from contextlib import asynccontextmanager
from typing import Any

from .config import ROOT, Settings


async def naming_client(cfg: Settings) -> Any:
    from v2.nacos import ClientConfigBuilder, NacosNamingService

    builder = (
        ClientConfigBuilder()
        .server_address(cfg.nacos_server_addr)
        .namespace_id(cfg.nacos_namespace)
        .timeout_ms(5000)
        .cache_dir(str(ROOT / "logs/nacos-cache"))
        .log_dir(str(ROOT / "logs/nacos"))
        .log_level(logging.WARNING)
    )
    if cfg.nacos_username:
        builder.username(cfg.nacos_username)
    if cfg.nacos_password.get_secret_value():
        builder.password(cfg.nacos_password.get_secret_value())
    return await NacosNamingService.create_naming_service(builder.build())


@asynccontextmanager
async def registration(cfg: Settings) -> AsyncIterator[None]:
    if not cfg.nacos_enabled:
        yield
        return

    from v2.nacos import DeregisterInstanceParam, RegisterInstanceParam

    client = await naming_client(cfg)
    instance: dict[str, Any] = {
        "service_name": cfg.nacos_service_name,
        "group_name": cfg.nacos_group,
        "ip": cfg.nacos_instance_ip,
        "port": cfg.port,
        "ephemeral": True,
    }
    try:
        ok = await client.register_instance(
            RegisterInstanceParam(
                **instance, metadata={"protocol": "http", "healthPath": "/health/ready"}
            )
        )
        if not ok:
            raise RuntimeError("Nacos 注册未成功")
        try:
            yield
        finally:
            if not await client.deregister_instance(DeregisterInstanceParam(**instance)):
                logging.getLogger(__name__).warning("Nacos 注销未确认")
    finally:
        try:
            await client.shutdown()
        except TypeError as exc:
            # 与后端一致，SDK 2.0.11 在关闭 gRPC 后等待同步 stop() 的返回值。
            if "NoneType" not in str(exc):
                raise
