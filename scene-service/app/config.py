"""配置只从随包默认值和运行环境加载。校验错误不回显原始配置。"""

import os
from ipaddress import ip_address
from pathlib import Path
from typing import Self
from urllib.parse import urlsplit

import yaml
from pydantic import BaseModel, ConfigDict, Field, SecretStr, model_validator

ROOT = Path(__file__).resolve().parents[1]


class Settings(BaseModel):
    model_config = ConfigDict(extra="forbid", hide_input_in_errors=True, frozen=True)
    host: str
    port: int = Field(ge=1, le=65535)
    agent_url: str
    timeout_seconds: int = Field(gt=0)
    cockpit_access_key: SecretStr
    agent_scene_key: SecretStr
    nacos_enabled: bool
    nacos_server_addr: str = ""
    nacos_instance_ip: str = ""
    nacos_namespace: str
    nacos_group: str
    nacos_service_name: str
    nacos_username: str = ""
    nacos_password: SecretStr = SecretStr("")

    @model_validator(mode="after")
    def validate_settings(self) -> Self:
        url = urlsplit(self.agent_url)
        if (
            not url.hostname
            or url.scheme not in ("http", "https")
            or url.username
            or url.password
            or url.query
            or url.fragment
        ):
            raise ValueError("Agent 内部地址不合法")
        key = self.agent_scene_key.get_secret_value()
        access = self.cockpit_access_key.get_secret_value()
        if (
            not access
            or not 32 <= len(key) <= 256
            or key == access
            or not all(33 <= ord(c) <= 126 for c in key + access)
        ):
            raise ValueError("请分别配置驾驶舱和内部服务凭据，内部凭据长度 32–256")
        if self.nacos_enabled:
            if not self.nacos_server_addr or not self.nacos_service_name:
                raise ValueError("启用注册时必须配置 Nacos 地址和服务名")
            ip = ip_address(self.nacos_instance_ip)
            if (
                ip.is_unspecified
                or ip.is_loopback
                or self.host in ("127.0.0.1", "localhost", "::1")
            ):
                raise ValueError("请配置 Gateway 可达的监听与注册地址")
        return self


def load_settings() -> Settings:
    raw = yaml.safe_load((ROOT / "config/default.yaml").read_text(encoding="utf-8"))
    for k in Settings.model_fields:
        name = k.upper() if k in ("cockpit_access_key", "agent_scene_key") else f"SCENE_{k.upper()}"
        if name in os.environ:
            raw[k] = os.environ[name]
    return Settings.model_validate(raw)
