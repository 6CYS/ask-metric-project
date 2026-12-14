"""共用 Excel 归档检查，知识与指标关系沿用各自的业务错误码。"""

from collections.abc import Iterator
from contextlib import contextmanager
from io import BytesIO
from typing import Any
from zipfile import ZipFile

import openpyxl  # type: ignore[import-untyped]

from ask_metric.core.errors import ApplicationError

MAX_WORKBOOK_BYTES = 4 * 1024 * 1024


@contextmanager
def open_workbook(data: bytes, error_code: str) -> Iterator[Any]:
    def invalid(message: str) -> ApplicationError:
        return ApplicationError(error_code, message, status_code=422)

    try:
        if len(data) > MAX_WORKBOOK_BYTES:
            raise invalid("Excel 文件大小超过 4 MiB。")
        with ZipFile(BytesIO(data)) as archive:
            parts = archive.infolist()
            if len(parts) > 256 or sum(item.file_size for item in parts) > 32 * 1024 * 1024:
                raise invalid("Excel 文件解压后过大，请减少文件内容。")
            for item in parts:
                name = item.filename.lower()
                if name.startswith(("xl/externallinks/", "xl/embeddings/")) or "vbaproject" in name:
                    raise invalid("请使用不含宏、嵌入对象或外部工作簿引用的 xlsx 文件。")
        book = openpyxl.load_workbook(
            BytesIO(data), read_only=True, data_only=False, keep_links=False
        )
        try:
            yield book
        finally:
            book.close()
    except ApplicationError:
        raise
    except Exception as error:
        # openpyxl 按行读取时也可能抛出 XML、ZIP、类型等多类异常。
        raise invalid("无法读取 Excel 文件，请使用完整的 .xlsx 导出模板。") from error
