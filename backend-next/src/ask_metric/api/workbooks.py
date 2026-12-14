"""管理端工作簿的上传边界，鉴权由所属路由先执行。"""

from fastapi import Request

from ask_metric.application.workbook_io import MAX_WORKBOOK_BYTES
from ask_metric.core.errors import ApplicationError

XLSX = "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet"


async def read_workbook_bytes(request: Request, code: str) -> bytes:
    if request.headers.get("content-type", "").partition(";")[0].strip().lower() != XLSX:
        raise ApplicationError(f"{code}_TYPE", "请选择 .xlsx 工作簿。", status_code=415)
    data = bytearray()
    async for chunk in request.stream():
        if len(chunk) + len(data) > MAX_WORKBOOK_BYTES:
            raise ApplicationError(f"{code}_TOO_LARGE", "工作簿超过 4 MiB。", status_code=413)
        data.extend(chunk)
    return bytes(data)
