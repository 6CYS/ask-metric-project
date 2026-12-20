from collections.abc import AsyncIterator
from contextlib import asynccontextmanager

import httpx
from fastapi import FastAPI, Request
from fastapi.exceptions import RequestValidationError
from fastapi.responses import JSONResponse

from .agent import ServiceError
from .audit import Audit, CallLog
from .cockpit.protocol import SCENE
from .cockpit.routes import router
from .config import Settings, load_settings
from .registry import registration


async def ready(client: httpx.AsyncClient) -> bool:
    try:
        response = await client.get("health/ready", timeout=5)
        return response.status_code == 200 and response.json() == {"status": "ready"}
    except (ValueError, httpx.HTTPError):
        return False


def create_app(
    settings: Settings | None = None, transport: httpx.AsyncBaseTransport | None = None
) -> FastAPI:
    audit = Audit()

    @asynccontextmanager
    async def lifespan(app: FastAPI) -> AsyncIterator[None]:
        cfg = settings or load_settings()
        app.state.cfg = cfg
        async with httpx.AsyncClient(
            base_url=cfg.agent_url.rstrip("/") + f"/internal/scenes/{SCENE}/",
            headers={"X-Ask-Scene-Key": cfg.agent_scene_key.get_secret_value()},
            timeout=httpx.Timeout(cfg.timeout_seconds, connect=5),
            transport=transport,
            trust_env=False,
            follow_redirects=False,
        ) as client:
            app.state.client = client
            if cfg.nacos_enabled and not await ready(client):
                raise RuntimeError("Agent 场景入口未就绪，停止服务注册")
            audit.start()
            try:
                async with registration(cfg):
                    yield
            finally:
                audit.listener.stop()

    app = FastAPI(
        title="智能问数场景服务",
        lifespan=lifespan,
        docs_url=None,
        redoc_url=None,
        openapi_url=None,
        redirect_slashes=False,
    )
    app.add_middleware(CallLog, audit=audit)
    app.include_router(router)

    @app.exception_handler(ServiceError)
    async def service_error(request: Request, exc: ServiceError) -> JSONResponse:
        data = {
            "code": exc.status,
            "message": exc.message,
            **({"errorCode": exc.code} if exc.code else {}),
        }
        return JSONResponse(data, status_code=exc.status)

    @app.exception_handler(RequestValidationError)
    async def invalid(request: Request, exc: RequestValidationError) -> JSONResponse:
        return await service_error(request, ServiceError(400, "请求参数不正确"))

    @app.exception_handler(httpx.HTTPError)
    async def unavailable(request: Request, exc: httpx.HTTPError) -> JSONResponse:
        status = 504 if isinstance(exc, httpx.TimeoutException) else 502
        return await service_error(request, ServiceError(status, "问数服务暂不可用"))

    @app.get("/health")
    @app.get("/cockpit/health")
    async def health() -> dict[str, object]:
        return {"status": "ok", "service": "ask-metric-scene", "port": app.state.cfg.port}

    @app.get("/health/ready")
    async def readiness() -> JSONResponse:
        if await ready(app.state.client):
            return JSONResponse({"status": "ready"})
        return JSONResponse({"status": "unavailable"}, status_code=503)

    return app


app = create_app()


if __name__ == "__main__":
    import uvicorn

    cfg = load_settings()
    uvicorn.run(app, host=cfg.host, port=cfg.port, access_log=False)
