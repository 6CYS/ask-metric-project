"""仅转换本地配置读取错误，保留数据库与配置中心自身的错误契约。"""

import json
from collections.abc import Iterator
from contextlib import contextmanager

from pydantic import ValidationError

from ask_metric.core.errors import ApplicationError


@contextmanager
def config_file_errors(kind: str, label: str) -> Iterator[None]:
    # 路径、原始配置和校验输入不得进入 HTTP 回执或诊断记录。
    try:
        yield
    except FileNotFoundError:
        raise ApplicationError(
            f"{kind}_CONFIG_MISSING", f"{label}配置文件不存在，请检查配置路径。", status_code=503
        ) from None
    except OSError:
        raise ApplicationError(
            f"{kind}_CONFIG_UNREADABLE",
            f"无法读取{label}配置文件，请检查文件及读取权限。",
            status_code=503,
        ) from None
    except (UnicodeDecodeError, json.JSONDecodeError, ValidationError):
        raise ApplicationError(
            f"{kind}_CONFIG_INVALID", f"{label}配置格式不正确，请检查编码及字段。", status_code=503
        ) from None
