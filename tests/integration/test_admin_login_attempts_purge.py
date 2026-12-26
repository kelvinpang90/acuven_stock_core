"""后台登录尝试满 90 天的定时清理（docs/ADMIN_AUTH.md 第 6 节，契约 8.6 第 4 条，CORE-TASK-167）。

清理函数在真 MySQL 上验证：在传给它的连接上用 SET TIMESTAMP 冻结数据库时间，测试结束时恢复。
冻结到 2001 年：别的测试按 2026 年或当前时间写的登录尝试都不满 90 天，不会被这里删掉。
造的租户、账号、会话与登录尝试（来源都登记在 World 上）在 finally 里删掉。
接入用后台开关为真、为假的生产应用看就绪检查（照 test_platform_jobs）。
"""

import logging
from collections.abc import Iterator
from datetime import datetime, timedelta

import pytest
from fastapi.testclient import TestClient
from sqlalchemy import Connection, Engine, event, func, insert, select, text
from sqlalchemy.exc import SQLAlchemyError

from app.db import Base
from app.models.admin_auth import AdminLoginAttempt
from app.services import admin_auth
from app.services.admin_auth import (
    LOGIN_ATTEMPT_PURGE_JOB,
    PURGE_BATCH_SIZE,
    purge_expired_login_attempts,
)
from tests.integration.test_admin_auth_service import (
    Account,
    World,
    account_row,
    cleanup,
    insert_session,
    keys_of,
    new_token,
    new_username,
    sessions_of,
)
from tests.integration.test_admin_session_api import BASE_URL, production_app
from tests.integration.test_platform_callback_api import BASE_TASKS, ready_tasks, task_names

NOW = datetime(2001, 3, 1, 12, 0, 0)
EXACTLY_NINETY_DAYS = datetime(2000, 12, 1, 12, 0, 0)
ONE_SECOND_SHORT = datetime(2000, 12, 1, 12, 0, 1)


# --- 夹具 ---


@pytest.fixture
def engine(migrated_engine: Engine) -> Engine:
    return migrated_engine


@pytest.fixture
def world(engine: Engine) -> Iterator[World]:
    built = World(engine)
    try:
        built.tenant_id = built.tenant()
        yield built
    finally:
        cleanup(engine, built)


@pytest.fixture
def connection(engine: Engine) -> Iterator[Connection]:
    """传给清理函数的连接；结束时恢复数据库时间，恢复不了就作废，不留给复用连接的测试。

    测试参数里写在 world 之后：先回滚这里没结束的事务，再删造的行，不会等它的行锁。
    """
    with engine.connect() as conn:
        try:
            yield conn
        finally:
            try:
                conn.rollback()
                conn.execute(text("SET TIMESTAMP = DEFAULT"))
                conn.commit()
            except SQLAlchemyError:
                conn.invalidate()


def freeze(conn: Connection, at: datetime) -> None:
    """冻结这个连接上的数据库时间（会话时区是 UTC），并结束这条语句隐式开的事务。"""
    conn.execute(text("SET TIMESTAMP = UNIX_TIMESTAMP(:at)"), {"at": at})
    assert conn.execute(text("SELECT CURRENT_TIMESTAMP(6)")).scalar_one() == at
    conn.commit()


def attempt_row(
    keys: tuple[str, str], occurred_at: datetime, account: Account | None = None
) -> dict:
    return {
        "occurred_at": occurred_at,
        "throttle_key": keys[0],
        "source_key": keys[1],
        "tenant_id": None if account is None else account.tenant_id,
        "admin_account_id": None if account is None else account.account_id,
        "outcome": "bad_password" if account is not None else "unknown_user",
    }


def add_attempt(
    conn: Connection, keys: tuple[str, str], occurred_at: datetime, account: Account | None = None
) -> int:
    row = attempt_row(keys, occurred_at, account)
    return conn.execute(insert(AdminLoginAttempt).values(row)).inserted_primary_key[0]


def attempt_ids(engine: Engine, keys: tuple[str, str]) -> set[int]:
    statement = select(AdminLoginAttempt.id).where(AdminLoginAttempt.source_key == keys[1])
    with engine.connect() as conn:
        return set(conn.execute(statement).scalars())


def other_table_counts(engine: Engine) -> dict[str, int]:
    with engine.connect() as conn:
        return {
            table.name: conn.execute(select(func.count()).select_from(table)).scalar_one()
            for table in Base.metadata.sorted_tables
            if table.name != AdminLoginAttempt.__tablename__
        }


# --- 清理函数 ---


def test_purge_deletes_attempts_exactly_ninety_days_old_and_older(
    engine: Engine, world: World, connection: Connection
):
    assert EXACTLY_NINETY_DAYS == NOW - timedelta(days=90)
    account = world.account()
    with engine.begin() as db:
        insert_session(db, account, new_token())
    account_before = account_row(engine, account)
    sessions_before = sessions_of(engine, account)
    assert len(sessions_before) == 1

    freeze(connection, NOW)
    known = keys_of(world.source(), account.username)
    unknown = keys_of(world.source(), new_username())
    with connection.begin():
        older = add_attempt(connection, known, datetime(2000, 6, 1, 8, 30), account)
        older_unknown = add_attempt(connection, unknown, datetime(2000, 1, 1))
        exactly = add_attempt(connection, known, EXACTLY_NINETY_DAYS, account)
        one_second_short = add_attempt(connection, known, ONE_SECOND_SHORT, account)
        fresh = add_attempt(connection, unknown, NOW)  # 刚写入：取冻结的数据库时间
    others_before = other_table_counts(engine)

    assert purge_expired_login_attempts(connection) == 3

    remaining = attempt_ids(engine, known) | attempt_ids(engine, unknown)
    assert remaining == {one_second_short, fresh}
    assert not remaining & {older, older_unknown, exactly}
    # 被删的尝试指向的账号与它的会话不受影响，别的表也一样。
    assert account_row(engine, account) == account_before
    assert sessions_of(engine, account) == sessions_before
    assert other_table_counts(engine) == others_before


def test_purge_deletes_in_batches_until_a_short_batch(
    engine: Engine, world: World, connection: Connection
):
    freeze(connection, NOW)
    keys = keys_of(world.source(), new_username())
    rows = [attempt_row(keys, datetime(2000, 1, 1)) for _ in range(2500)]
    with connection.begin():
        connection.execute(insert(AdminLoginAttempt), rows)
    assert len(attempt_ids(engine, keys)) == 2500

    batches: list[int] = []
    commits: list[None] = []

    def after_execute(conn, cursor, statement, parameters, context, executemany) -> None:
        if statement.lstrip().upper().startswith("DELETE"):
            batches.append(cursor.rowcount)

    def after_commit(conn) -> None:
        commits.append(None)

    event.listen(connection, "after_cursor_execute", after_execute)
    event.listen(connection, "commit", after_commit)
    try:
        assert purge_expired_login_attempts(connection) == 2500
    finally:
        event.remove(connection, "after_cursor_execute", after_execute)
        event.remove(connection, "commit", after_commit)

    # 每批一个短事务；满批之后还要再删一批，直到不足一批。
    assert PURGE_BATCH_SIZE == 1000
    assert batches == [1000, 1000, 500]
    assert len(commits) == 3
    assert attempt_ids(engine, keys) == set()


def test_purge_refuses_a_connection_with_an_open_transaction(
    engine: Engine, world: World, connection: Connection
):
    freeze(connection, NOW)
    keys = keys_of(world.source(), new_username())
    connection.begin()
    add_attempt(connection, keys, EXACTLY_NINETY_DAYS)
    with pytest.raises(SQLAlchemyError):
        purge_expired_login_attempts(connection)
    connection.rollback()
    assert attempt_ids(engine, keys) == set()


def test_purge_result_is_logged_to_app_api(
    connection: Connection, caplog: pytest.LogCaptureFixture
):
    # 冻结到很早的时间：没有登录尝试满 90 天，结果行记 0 条。
    freeze(connection, datetime(1990, 1, 1))
    assert purge_expired_login_attempts(connection) == 0

    [record] = [r for r in caplog.records if "purged" in r.getMessage()]
    assert record.name == "app.api" or record.name.startswith("app.api.")
    assert record.levelno == logging.INFO
    assert record.getMessage() == "purged 0 admin login attempts older than 90 days"
    assert logging.getLogger(admin_auth.__name__).handlers == []


# --- 接入 ---


def test_the_job_name():
    assert LOGIN_ATTEMPT_PURGE_JOB == "admin-login-attempt-purge"


def test_the_switch_on_lists_the_purge_and_runs_it_with_the_app(engine: Engine):
    app = production_app(engine, admin_enabled=True)
    try:
        client = TestClient(app, base_url=BASE_URL)
        # 没进入 lifespan 时也列出（alive 为 false）。
        assert LOGIN_ATTEMPT_PURGE_JOB in task_names(client)
        # 与现有任务一起启动、一起停止（首次等 60 秒，测试里不会自己跑）。
        with client:
            running = {task["name"]: task for task in ready_tasks(client)}
            assert running[LOGIN_ATTEMPT_PURGE_JOB]["alive"] is True
        stopped = {task["name"]: task for task in ready_tasks(client)}
        assert stopped[LOGIN_ATTEMPT_PURGE_JOB]["alive"] is False
    finally:
        app.state.engine.dispose()


def test_the_switch_off_does_not_list_the_purge(engine: Engine):
    app = production_app(engine, admin_enabled=False)
    try:
        client = TestClient(app, base_url=BASE_URL)
        names = task_names(client)
        assert names == BASE_TASKS
        assert LOGIN_ATTEMPT_PURGE_JOB not in names
    finally:
        app.state.engine.dispose()
