import logging
import sys
from collections.abc import AsyncIterator
from contextlib import asynccontextmanager
from datetime import datetime
from pathlib import Path
from typing import NoReturn

from fastapi import FastAPI
from fastapi.responses import JSONResponse
from sqlalchemy import Engine, text
from sqlalchemy.exc import SQLAlchemyError

from app.api import (
    admin_allocations,
    admin_catalog,
    admin_connections,
    admin_counts,
    admin_listings,
    admin_login_attempts,
    admin_platform_ops,
    admin_platform_orders,
    admin_session,
    admin_static,
    admin_stock,
    catalog,
    catalog_changes,
    catalog_imports,
    counts,
    demo_resets,
    fulfilment,
    ops,
    platforms,
    reconciliation,
    reservations,
    sale_commits,
    sku_merges,
    stock_documents,
    stock_imports,
    stock_queries,
)
from app.api.catalog import format_timestamp
from app.api.errors import install_error_handlers
from app.api.requests import RequestMiddleware
from app.config import Settings
from app.db import make_engine
from app.domain.environment import DEMO, PRODUCTION, admin_enabled_error, health_payload
from app.domain.periodic import periodic_status
from app.domain.platform_auth import (
    ALERT_NOTIFY_JOB,
    INBOX_JOB,
    JOB_INTERVALS,
    OAUTH_STATE_PURGE_JOB,
    ORDER_PULL_JOB,
    PUBLISH_JOB,
    READBACK_JOB,
    RECONCILE_JOB,
    TOKEN_REFRESH_JOB,
)
from app.platforms.registry import build_adapters
from app.services.admin_auth import LOGIN_ATTEMPT_PURGE_JOB, purge_expired_login_attempts
from app.services.instance import instance_check_error
from app.services.periodic import PeriodicTask, stop_all
from app.services.platform_alerts import notify_round
from app.services.platform_config import UNCONFIGURED, load_platform_secrets
from app.services.platform_connections import purge_oauth_states, refresh_tokens
from app.services.platform_intake import InboxRunner
from app.services.platform_publish import PublishRunner, ReadbackRunner
from app.services.platform_pull import PullRunner
from app.services.platform_reconcile import ReconcileRunner
from app.services.reservations import sweep_expired_reservations
from app.services.security_events import purge_expired_security_events
from app.services.telegram import build_sender

SECURITY_EVENT_PURGE = "security-event-purge"
RESERVATION_EXPIRY = "reservation-expiry"
# 到期扫描每 30 秒一次，启动后首次等 30 秒（契约 5.6）。
RESERVATION_EXPIRY_INTERVAL = 30.0

_log = logging.getLogger("app.api")


def _purge_security_events(engine: Engine) -> None:
    """定时任务的一次运行：从连接池取一个连接，清理满 1 年的安全事件（契约 7.2）。"""
    with engine.connect() as connection:
        purge_expired_security_events(connection)


def _purge_login_attempts(engine: Engine) -> None:
    """作业 admin-login-attempt-purge 的一轮：从连接池取一个连接，清理满 90 天的登录尝试
    （docs/ADMIN_AUTH.md 第 6 节）。
    """
    with engine.connect() as connection:
        purge_expired_login_attempts(connection)


def _close_expired_reservations(engine: Engine) -> None:
    """定时任务的一次运行：关掉已到期的 active 预留（契约 5.2 第 4 条、5.6）。

    连接的取用、隔离级别的设置与复原都在 sweep_expired_reservations 里。
    """
    sweep_expired_reservations(engine)


def _refresh_platform_tokens(app: FastAPI, engine: Engine) -> str | None:
    """作业 platform-token-refresh 的一轮（契约 8.6 第 4 条）：适配器与主密钥在运行时从
    app.state 取；锁名里的数据库名取法同幂等锁名。返回 SKIPPED 时这一轮不记结果。
    """
    return refresh_tokens(
        engine,
        app.state.platform_adapters,
        app.state.platform_secrets,
        database=engine.url.database or "",
    )


def _purge_oauth_states(engine: Engine) -> None:
    """作业 platform-oauth-state-purge 的一轮：删过期满 1 天的授权 state。"""
    purge_oauth_states(engine)


def _pull_platform_orders(app: FastAPI, engine: Engine, runner: PullRunner) -> None:
    """作业 platform-order-pull 的一轮：适配器与主密钥在运行时从 app.state 取。"""
    runner.run_round(engine, app.state.platform_adapters, app.state.platform_secrets)


def _publish_platform_stock(
    app: FastAPI, engine: Engine, runner: PublishRunner, settings: Settings
) -> str | None:
    """作业 platform-publish 的一轮：取作业锁，锁名里的数据库名取法同令牌刷新；
    返回 SKIPPED 时这一轮不记结果。
    """
    return runner.run_round(
        engine,
        app.state.platform_adapters,
        app.state.platform_secrets,
        settings,
        database=engine.url.database or "",
    )


def _read_back_platform_stock(
    app: FastAPI, engine: Engine, runner: ReadbackRunner, settings: Settings
) -> None:
    """作业 platform-readback 的一轮：适配器与主密钥在运行时从 app.state 取。"""
    runner.run_round(engine, app.state.platform_adapters, app.state.platform_secrets, settings)


def _reconcile_platforms(
    app: FastAPI, engine: Engine, runner: ReconcileRunner, settings: Settings
) -> str | None:
    """作业 platform-reconcile 的一轮：取作业锁，锁名里的数据库名取法同令牌刷新；
    返回 SKIPPED 时这一轮不记结果。
    """
    return runner.run_round(
        engine,
        app.state.platform_adapters,
        app.state.platform_secrets,
        database=engine.url.database or "",
        settings=settings,
    )


def _notify_platform_alerts(app: FastAPI, engine: Engine) -> None:
    """作业 platform-alert-notify 的一轮：Telegram 的配置在运行时从 app.state 取，未配置时
    sender 为 None（只记警告、照常转超时待办）。
    """
    notify_round(engine, build_sender(app.state.platform_secrets))


def _optional_timestamp(value: datetime | None) -> str | None:
    return None if value is None else format_timestamp(value)


def _refuse_to_start(reason: str) -> NoReturn:
    """启动核对没过（契约 6.1）：标准错误写一行原因，进程以非 0 退出。

    uvicorn 以工厂方式加载时，SystemExit 从 create_app 传出去，进程以 1 退出、不打印堆栈。
    """
    sys.stderr.write(f"error: refusing to start: {reason}\n")
    raise SystemExit(1)


def create_app(
    settings: Settings | None = None, *, admin_static_dir: Path | None = None
) -> FastAPI:
    """admin_static_dir 仅供测试：后台页面的静态文件目录，默认为工作目录下的 admin_static。"""
    settings = settings or Settings()
    # Demo 实例不开后台（契约 6.1，Q-87）：连库之前判出。
    admin_error = admin_enabled_error(settings.env, settings.admin_enabled)
    if admin_error is not None:
        _refuse_to_start(admin_error)
    # 平台令牌的 secrets 文件只在后台开关为真时读（契约 8.6 第 6 条）；不合格拒绝启动，
    # 未配置照常启动，用到它们的功能各自处理。开关为假时不碰文件，三项都为 None。
    platform_secrets = UNCONFIGURED
    if settings.admin_enabled:
        try:
            platform_secrets = load_platform_secrets(settings)
        except ValueError as exc:
            # 消息只写键名，不带文件内容。
            _refuse_to_start(str(exc))
    # 连接串必填（契约 0.11）；建好引擎之后、构造应用之前做启动核对。
    if not settings.database_url:
        _refuse_to_start(f"CORE_DATABASE_URL is empty; CORE_ENV is {settings.env}")
    try:
        engine = make_engine(settings.database_url)
    except Exception:
        _refuse_to_start(f"database configuration is invalid; CORE_ENV is {settings.env}")
    error = instance_check_error(engine, settings.env)
    if error is not None:
        engine.dispose()
        _refuse_to_start(error)
    # 有效期只在启动时读，进程日志记下当前值（契约 5.6）。
    _log.info("reservation ttl: %d seconds", settings.reservation_ttl_seconds)
    # 只记是否已配置，不记内容。
    _log.info(
        "platform token key configured: %s; telegram alerts configured: %s",
        platform_secrets.token_key is not None,
        platform_secrets.telegram_token is not None,
    )

    # 收件箱与补拉作业各一个 Runner，跨轮（也跨 lifespan 换上的新任务）保留内存里的
    # 跳过集合与退避 memo（契约 8.6 第 4 条）。
    inbox_runner = InboxRunner()
    pull_runner = PullRunner()
    # 发布与读回不记状态，各一个 Runner 只为同样的写法。
    publish_runner = PublishRunner()
    readback_runner = ReadbackRunner()
    # 对账的 Runner 记着本进程试过的 manual 行，跨轮保留。
    reconcile_runner = ReconcileRunner()

    def make_periodic_tasks() -> dict[str, PeriodicTask]:
        tasks = {
            SECURITY_EVENT_PURGE: PeriodicTask(
                SECURITY_EVENT_PURGE, lambda: _purge_security_events(engine)
            ),
            RESERVATION_EXPIRY: PeriodicTask(
                RESERVATION_EXPIRY,
                lambda: _close_expired_reservations(engine),
                interval=RESERVATION_EXPIRY_INTERVAL,
                first_delay=RESERVATION_EXPIRY_INTERVAL,
            ),
        }
        # 平台作业只在后台开关为真时建（契约 8.6 第 4 条）；app 在下面构造，运行时才用到。
        if settings.admin_enabled:
            tasks[TOKEN_REFRESH_JOB] = PeriodicTask(
                TOKEN_REFRESH_JOB,
                lambda: _refresh_platform_tokens(app, engine),
                interval=JOB_INTERVALS[TOKEN_REFRESH_JOB].total_seconds(),
            )
            tasks[OAUTH_STATE_PURGE_JOB] = PeriodicTask(
                OAUTH_STATE_PURGE_JOB,
                lambda: _purge_oauth_states(engine),
                interval=JOB_INTERVALS[OAUTH_STATE_PURGE_JOB].total_seconds(),
            )
            tasks[INBOX_JOB] = PeriodicTask(
                INBOX_JOB,
                lambda: inbox_runner.run_round(engine, settings),
                interval=JOB_INTERVALS[INBOX_JOB].total_seconds(),
            )
            tasks[ORDER_PULL_JOB] = PeriodicTask(
                ORDER_PULL_JOB,
                lambda: _pull_platform_orders(app, engine, pull_runner),
                interval=JOB_INTERVALS[ORDER_PULL_JOB].total_seconds(),
            )
            tasks[PUBLISH_JOB] = PeriodicTask(
                PUBLISH_JOB,
                lambda: _publish_platform_stock(app, engine, publish_runner, settings),
                interval=JOB_INTERVALS[PUBLISH_JOB].total_seconds(),
            )
            tasks[READBACK_JOB] = PeriodicTask(
                READBACK_JOB,
                lambda: _read_back_platform_stock(app, engine, readback_runner, settings),
                interval=JOB_INTERVALS[READBACK_JOB].total_seconds(),
            )
            tasks[RECONCILE_JOB] = PeriodicTask(
                RECONCILE_JOB,
                lambda: _reconcile_platforms(app, engine, reconcile_runner, settings),
                interval=JOB_INTERVALS[RECONCILE_JOB].total_seconds(),
            )
            tasks[ALERT_NOTIFY_JOB] = PeriodicTask(
                ALERT_NOTIFY_JOB,
                lambda: _notify_platform_alerts(app, engine),
                interval=JOB_INTERVALS[ALERT_NOTIFY_JOB].total_seconds(),
            )
            # 间隔与首次等待用默认值，同安全事件的清理。
            tasks[LOGIN_ATTEMPT_PURGE_JOB] = PeriodicTask(
                LOGIN_ATTEMPT_PURGE_JOB, lambda: _purge_login_attempts(engine)
            )
        return tasks

    # 任务在这里就建好：没进入 lifespan 时就绪检查照样列出它们（alive 为 false，契约 8.5）。
    periodic_tasks = make_periodic_tasks()

    @asynccontextmanager
    async def lifespan(app: FastAPI) -> AsyncIterator[None]:
        # uvicorn 单进程运行：进入时启动全部定时任务，应用关闭时一并停止。
        tasks = list(periodic_tasks.values())
        try:
            for task in tasks:
                task.start()
            app.state.security_event_purge = periodic_tasks[SECURITY_EVENT_PURGE]
            app.state.reservation_expiry = periodic_tasks[RESERVATION_EXPIRY]
            yield
        finally:
            try:
                # 一次停掉全部任务，共用一个截止时间（契约 8.6 第 4 条）；没启动的任务直接算停下。
                stop_all(tasks)
            finally:
                # 线程只能启动一次：换上没启动的新任务，再次进入 lifespan 时启动它们。
                periodic_tasks.update(make_periodic_tasks())

    def periodic_payload() -> dict[str, object]:
        """就绪检查正文的 periodic（契约 8.5）：判定只用单调时钟，不碰数据库。"""
        states = sorted((task.state() for task in periodic_tasks.values()), key=lambda s: s.name)
        return {
            "status": periodic_status(state.stale for state in states),
            "tasks": [
                {
                    "name": state.name,
                    "alive": state.alive,
                    "last_success_at": _optional_timestamp(state.last_success_at),
                    "last_failure_at": _optional_timestamp(state.last_failure_at),
                    "stale": state.stale,
                }
                for state in states
            ],
        }

    app = FastAPI(
        title="Acuven Stock Core",
        docs_url=None,
        redoc_url=None,
        openapi_url=None,
        lifespan=lifespan,
    )
    # 鉴权、授权与之后的命令按请求从这里取连接（app.api.requests.request_connection）。
    app.state.engine = engine
    # 预留命令从这里取有效期（app.api.reservations）。
    app.state.reservation_ttl_seconds = settings.reservation_ttl_seconds
    # 后台开关：之后的后台登录、后台接口与平台任务按它挂路由与作业；/v1 仍只看 CORE_ENV。
    app.state.admin_enabled = settings.admin_enabled
    # 平台授权、令牌刷新与告警推送从这里取主密钥与 Telegram 配置；未配置的项为 None。
    app.state.platform_secrets = platform_secrets
    # 平台的接口与作业从这里取适配器（测试换成模拟平台）；开关为假时为空字典。
    app.state.platform_adapters = build_adapters(settings) if settings.admin_enabled else {}
    # 进入 lifespan 时设置。
    app.state.security_event_purge = None
    app.state.reservation_expiry = None
    app.add_middleware(RequestMiddleware)
    install_error_handlers(app)
    if settings.env == PRODUCTION:
        # 生产实例的 /v1 只挂不变量自查（契约 8.6 第 1 条、4.4）；别的 /v1 路径同不存在的
        # 路径一样 404、不鉴权。只看 CORE_ENV。
        app.include_router(ops.router)
    else:
        app.include_router(catalog.router)
        app.include_router(catalog_imports.router)
        app.include_router(catalog_changes.router)
        app.include_router(stock_queries.router)
        app.include_router(stock_imports.router)
        app.include_router(stock_documents.router)
        app.include_router(counts.router)
        app.include_router(sku_merges.router)
        app.include_router(reservations.router)
        app.include_router(sale_commits.router)
        app.include_router(fulfilment.router)
        app.include_router(reconciliation.router)
        app.include_router(ops.router)
    # Demo 重置只在 Demo 实例上存在；生产实例不挂，该路径同不存在的路径 404（契约 6.1）。
    if settings.env == DEMO:
        app.include_router(demo_resets.router)
    # 后台登录与后台接口只在后台开关为真时挂上；为假时同不存在的路径 404（契约 6.1）。
    if app.state.admin_enabled:
        app.include_router(admin_session.router)
        app.include_router(admin_allocations.router)
        app.include_router(admin_catalog.router)
        app.include_router(admin_connections.router)
        app.include_router(admin_counts.router)
        app.include_router(admin_listings.router)
        app.include_router(admin_login_attempts.router)
        app.include_router(admin_platform_ops.router)
        app.include_router(admin_platform_orders.router)
        app.include_router(admin_stock.router)
        # 平台授权回调与 webhook（契约 8.6 第 3 条），公网、不要求登录。
        app.include_router(platforms.router)
        # 后台页面（契约 8.6 第 2 条）：目录里没有 index.html 时记警告、不挂，/admin/ 下 404。
        static_dir = admin_static_dir or admin_static.default_directory()
        if admin_static.has_index(static_dir):
            app.include_router(admin_static.build_router(static_dir))
        else:
            _log.warning("admin pages: %s has no index.html; /admin/ is 404", static_dir)

    @app.get("/healthz")
    def healthz() -> dict[str, str]:
        """存活检查：不碰数据库，返回线上 commit 与环境标记。"""
        return health_payload(settings.git_sha, settings.env)

    @app.get("/readyz")
    def readyz() -> JSONResponse:
        """就绪检查：数据库能执行一条查询才算就绪；正文另带定时任务的状态，不影响状态码。"""
        try:
            with engine.connect() as conn:
                conn.execute(text("SELECT 1"))
        except SQLAlchemyError:
            body = {"status": "unavailable", "reason": "database_unreachable"}
            return JSONResponse(body | {"periodic": periodic_payload()}, 503)
        return JSONResponse({"status": "ok", "periodic": periodic_payload()})

    return app
