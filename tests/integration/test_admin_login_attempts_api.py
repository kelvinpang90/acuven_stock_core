"""后台的登录记录列表（docs/ADMIN_AUTH.md 0.5 第 5.6 节 R1–R7，契约 §8.6 第 2 条，CORE-TASK-188）。

在真 MySQL 上跑；接口挂在后台开关为真的生产应用上（照 test_admin_session_api），
登录记录都经登录接口真实登录写出（锁定之前的失败照 test_admin_session_api 直接插入）。
来源用这个文件专用的地址：随机的 198.18.x.y（基准测试网段）与随机的 fdxx:… /64，
都登记在 World 上；认不出账号的行 tenant_id 为空、不随租户清理，
测试结束时在 finally 里按 source_key 与租户删掉（test_admin_auth_service 的 cleanup）。
列表里另有别的测试留下的 tenant_id 为空的行时，它们的 id 都比这里写出的小：
断言只看这里写出的行，它们在最前面。
"""

from collections.abc import Iterator
from datetime import datetime
from uuid import uuid4

import pytest
from fastapi.testclient import TestClient
from sqlalchemy import Engine, func, select, text, update

from app.api.catalog import format_timestamp
from app.domain.login_throttle import normalize_source
from app.models.admin_auth import OUTCOMES, AdminLoginAttempt
from app.services.admin_auth import disable_account, purge_expired_login_attempts, utc_now
from tests.integration.test_admin_auth_service import (
    PASSWORD,
    WRONG_PASSWORD,
    Account,
    World,
    cleanup,
    new_username,
)
from tests.integration.test_admin_platform_orders_api import invalid_parameter, security_events
from tests.integration.test_admin_session_api import (
    BASE_URL,
    detail_of,
    logged_in,
    login,
    production_app,
    seed_failures,
    with_cookie,
)
from tests.integration.test_api_auth import error_of

LOGIN_ATTEMPTS = "/api/v1/admin/login-attempts"
ITEM_KEYS = {"id", "occurred_at", "outcome", "username", "source_no", "same_source"}
# 清理作业按数据库时间删满 90 天的：把最早一条挪到 2000 年，在 2001 年的数据库时间上清理，
# 别的测试按当前时间写的登录尝试都不满 90 天（同 test_admin_login_attempts_purge）。
PURGED_AT = datetime(2000, 6, 1, 8, 30)
PURGE_NOW = datetime(2001, 3, 1, 12, 0, 0)


# --- 夹具 ---


@pytest.fixture
def engine(migrated_engine: Engine) -> Engine:
    return migrated_engine


@pytest.fixture
def client(engine: Engine) -> Iterator[TestClient]:
    app = production_app(engine, admin_enabled=True)
    try:
        yield TestClient(app, base_url=BASE_URL)
    finally:
        app.state.engine.dispose()


def _built(engine: Engine) -> Iterator[World]:
    built = World(engine)
    try:
        built.tenant_id = built.tenant()
        yield built
    finally:
        cleanup(engine, built)


@pytest.fixture
def world(engine: Engine) -> Iterator[World]:
    yield from _built(engine)


@pytest.fixture
def other(engine: Engine) -> Iterator[World]:
    """别的租户（R3）。"""
    yield from _built(engine)


# --- 来源与登录 ---


def dedicated_source(world: World) -> str:
    """这个文件专用的 IPv4 来源：随机的 198.18.x.y。"""
    raw = uuid4().bytes
    return world.register(f"198.18.{raw[0]}.{raw[1]}")


def dedicated_network(world: World) -> tuple[str, str, str]:
    """这个文件专用的 IPv6 /64（随机的 fdxx:…）里的三个地址。"""
    digits = uuid4().hex
    prefix = f"fd{digits[0:2]}:{digits[2:6]}:{digits[6:10]}:{digits[10:14]}"
    first, second, third = [world.register(f"{prefix}::{suffix}") for suffix in ("5", "9", "a:b:c")]
    return first, second, third


def sign_in(client: TestClient, source: str, account: Account) -> str:
    """用正确密码真实登录；返回会话令牌。"""
    _, token = logged_in(login(client, source, account.username))
    return token


def fail(client: TestClient, source: str, username: str, password: str = WRONG_PASSWORD) -> None:
    assert detail_of(login(client, source, username, password), 401) == "invalid_credentials"


def read(client: TestClient, token: str | None, address: str, /, **params):
    headers = {"X-Real-IP": address} | ({} if token is None else with_cookie(token))
    return client.get(LOGIN_ATTEMPTS, params=params, headers=headers)


def data_of(response) -> dict:
    assert response.status_code == 200, response.text
    body = response.json()
    assert body["request_id"] == response.headers["X-Request-ID"]
    data = body["data"]
    assert set(data) == {"items", "next_cursor"}
    assert all(set(item) == ITEM_KEYS for item in data["items"])
    return data


def listed(client: TestClient, token: str, address: str, /, **params) -> dict:
    return data_of(read(client, token, address, **params))


def ids_of(items: list[dict]) -> list[int]:
    return [item["id"] for item in items]


# --- 观察 ---


def rows_of(engine: Engine, world: World) -> list[dict]:
    """这个 World 登记的来源写出的全部登录尝试，按 id 升序。"""
    table = AdminLoginAttempt.__table__
    statement = (
        select(*table.columns)
        .where(AdminLoginAttempt.source_key.in_(sorted(world.source_keys)))
        .order_by(AdminLoginAttempt.id)
    )
    with engine.connect() as db:
        return [dict(row) for row in db.execute(statement).mappings()]


def attempt_total(engine: Engine) -> int:
    with engine.connect() as db:
        return db.execute(select(func.count()).select_from(AdminLoginAttempt)).scalar_one()


def assert_nothing_leaks(
    response, engine: Engine, worlds: list[World], sources: list[str], usernames: list[str]
) -> None:
    """R7：响应里没有两个摘要、来源地址（原文与规范化后的），也没有提交的不存在的用户名。"""
    body = response.text
    for world in worlds:
        for row in rows_of(engine, world):
            assert row["throttle_key"] not in body
            assert row["source_key"] not in body
        for key in world.source_keys:
            assert key not in body
    for source in sources:
        assert source not in body
        assert normalize_source(source) not in body
    for username in usernames:
        assert username not in body
        assert username.lower() not in body


def r1_logins(client: TestClient, world: World) -> tuple[Account, str, str, str]:
    """R1：一个来源先用不存在的用户名、再用错的密码、再用对的密码登录。
    返回账号、来源、不存在的用户名与会话令牌。
    """
    account = world.account()
    source = dedicated_source(world)
    unknown = new_username()
    fail(client, source, unknown)
    fail(client, source, account.username)
    token = sign_in(client, source, account)
    return account, source, unknown, token


# --- R1：最新在前、用户名、来源编号与同一来源 ---


def test_r1_one_source_lists_three_attempts_newest_first(client, engine, world):
    account, source, unknown, token = r1_logins(client, world)
    rows = rows_of(engine, world)
    assert [row["outcome"] for row in rows] == ["unknown_user", "bad_password", "success"]
    assert rows[0]["tenant_id"] is None

    response = read(client, token, source)
    data = data_of(response)
    items = data["items"][:3]
    assert ids_of(items) == [row["id"] for row in reversed(rows)]
    assert [(item["outcome"], item["username"]) for item in items] == [
        ("success", account.username),
        ("bad_password", account.username),
        ("unknown_user", None),
    ]
    earliest = rows[0]["id"]
    assert [item["source_no"] for item in items] == [earliest] * 3
    assert [item["same_source"] for item in items] == [True] * 3
    by_id = {row["id"]: row for row in rows}
    for item in items:
        assert item["occurred_at"] == format_timestamp(by_id[item["id"]]["occurred_at"])
        assert item["occurred_at"].endswith("Z")
    assert_nothing_leaks(response, engine, [world], [source], [unknown])


# --- R2：另一个来源 ---


def test_r2_another_source_has_another_number(client, engine, world):
    account, first_source, unknown, _ = r1_logins(client, world)
    second_source = dedicated_source(world)
    token = sign_in(client, second_source, account)
    rows = rows_of(engine, world)
    assert len(rows) == 4

    response = read(client, token, second_source)
    items = data_of(response)["items"][:4]
    assert ids_of(items) == [row["id"] for row in reversed(rows)]
    newest, *earlier = items
    assert newest["outcome"] == "success"
    assert newest["source_no"] == newest["id"]
    assert newest["same_source"] is True
    assert {item["source_no"] for item in earlier} == {rows[0]["id"]}
    assert newest["source_no"] != rows[0]["id"]
    assert [item["same_source"] for item in earlier] == [False] * 3

    # 同一个会话从第一个来源读：反过来。
    again = data_of(read(client, token, first_source))["items"][:4]
    assert [item["same_source"] for item in again] == [False, True, True, True]
    assert [item["source_no"] for item in again] == [item["source_no"] for item in items]
    assert_nothing_leaks(response, engine, [world], [first_source, second_source], [unknown])


# --- R3：别的租户 ---


def test_r3_another_tenants_attempts_are_not_listed(client, engine, world, other):
    source = dedicated_source(world)
    other.register(source)
    foreign = other.account()
    fail(client, source, foreign.username)
    sign_in(client, source, foreign)
    unknown = new_username()
    fail(client, source, unknown)
    account = world.account()
    token = sign_in(client, source, account)

    rows = rows_of(engine, world)
    assert [row["outcome"] for row in rows] == [
        "bad_password",
        "success",
        "unknown_user",
        "success",
    ]
    foreign_ids = {row["id"] for row in rows if row["tenant_id"] == other.tenant_id}
    assert len(foreign_ids) == 2
    unknown_id = next(row["id"] for row in rows if row["tenant_id"] is None)
    own_id = rows[-1]["id"]

    response = read(client, token, source)
    items = data_of(response)["items"]
    listed_ids = ids_of(items)
    assert not foreign_ids & set(listed_ids)
    assert listed_ids[:2] == [own_id, unknown_id]
    assert items[0]["username"] == account.username
    assert items[1]["username"] is None
    # 来源编号不限租户：最早一条是别的租户的，照样用它的 id。
    assert {items[0]["source_no"], items[1]["source_no"]} == {rows[0]["id"]}
    assert foreign.username not in response.text

    # 别的租户的管理员看到它自己的两条与认不出账号的那条，看不到这个租户的。
    foreign_token = sign_in(client, source, foreign)
    foreign_items = data_of(read(client, foreign_token, source))["items"]
    foreign_listed = ids_of(foreign_items)
    assert own_id not in foreign_listed
    assert unknown_id in foreign_listed
    assert foreign_ids <= set(foreign_listed)
    assert_nothing_leaks(response, engine, [world, other], [source], [unknown])


# --- R4：按结果筛 ---


def test_r4_each_outcome_lists_only_that_outcome(client, engine, world):
    source = dedicated_source(world)
    account = world.account()
    disabled = world.account()
    with engine.connect() as conn:
        assert disable_account(conn, username=disabled.username, now=utc_now())
    unknown = new_username()
    locked = new_username()

    fail(client, source, unknown)
    fail(client, source, account.username)
    # 停用账号用正确密码登录：先校验密码再看停用，记 disabled。
    fail(client, source, disabled.username, PASSWORD)
    # 这个来源与用户名满 10 条失败之后再登录：先判锁定，不要验证码，记 locked。
    seed_failures(engine, source, locked, 10)
    assert detail_of(login(client, source, locked), 429) == "login_locked"
    token = sign_in(client, source, account)

    rows = rows_of(engine, world)
    assert {row["outcome"] for row in rows} == set(OUTCOMES)
    for outcome in OUTCOMES:
        expected = sorted((row["id"] for row in rows if row["outcome"] == outcome), reverse=True)
        response = read(client, token, source, outcome=outcome)
        items = data_of(response)["items"]
        assert {item["outcome"] for item in items} == {outcome}
        # 这里写出的这一种都在最前面，别的几种一条也没有。
        assert ids_of(items)[: len(expected)] == expected
        assert_nothing_leaks(response, engine, [world], [source], [unknown, locked])

    locked_items = data_of(read(client, token, source, outcome="locked"))["items"]
    assert locked_items[0]["username"] is None
    disabled_items = data_of(read(client, token, source, outcome="disabled"))["items"]
    assert disabled_items[0]["username"] == disabled.username

    invalid_parameter(read(client, token, source, outcome="other"), "outcome")


# --- R5：最早一条被清理之后 ---


def test_r5_after_the_earliest_is_purged_the_rest_share_the_next_number(client, engine, world):
    _, source, unknown, token = r1_logins(client, world)
    rows = rows_of(engine, world)
    earliest, second, third = (row["id"] for row in rows)
    before = data_of(read(client, token, source))["items"][:3]
    assert {item["source_no"] for item in before} == {earliest}

    # 把最早一条挪到满 90 天之前（仍是最早的），在冻结的数据库时间上跑清理作业。
    with engine.begin() as db:
        db.execute(
            update(AdminLoginAttempt)
            .where(AdminLoginAttempt.id == earliest)
            .values(occurred_at=PURGED_AT)
        )
    with engine.connect() as conn:
        try:
            conn.execute(text("SET TIMESTAMP = UNIX_TIMESTAMP(:at)"), {"at": PURGE_NOW})
            conn.commit()
            assert purge_expired_login_attempts(conn) >= 1
        finally:
            conn.rollback()
            conn.execute(text("SET TIMESTAMP = DEFAULT"))
            conn.commit()
    assert [row["id"] for row in rows_of(engine, world)] == [second, third]

    response = read(client, token, source)
    items = data_of(response)["items"]
    assert earliest not in ids_of(items)
    assert ids_of(items)[:2] == [third, second]
    assert [item["source_no"] for item in items[:2]] == [second, second]
    assert_nothing_leaks(response, engine, [world], [source], [unknown])


# --- R6：没有会话 ---


def test_r6_signing_in_is_required(client, world):
    source = dedicated_source(world)
    assert detail_of(read(client, None, source), 401) == "not_authenticated"
    assert detail_of(read(client, "not-a-session", source), 401) == "not_authenticated"


# --- R7：响应不泄露摘要、来源与提交的用户名 ---


def test_r7_no_response_contains_digests_sources_or_unknown_usernames(client, engine, world):
    _, source, unknown, token = r1_logins(client, world)
    inside, _, reader = dedicated_network(world)
    another = new_username()
    fail(client, inside, another)
    sources = [source, inside, reader]
    responses = [
        read(client, token, source),
        read(client, token, reader),
        read(client, token, source, outcome="unknown_user"),
        read(client, token, source, limit="1"),
        read(client, token, source, outcome=unknown),
        read(client, token, source, after=source),
        read(client, token, source, **{source: unknown}),
        read(client, None, source),
    ]
    for response in responses:
        assert_nothing_leaks(response, engine, [world], sources, [unknown, another])


# --- IPv6 /64 ---


def test_two_ipv6_addresses_in_one_64_network_are_one_source(client, engine, world):
    first, second, reader = dedicated_network(world)
    account = world.account()
    unknown = new_username()
    fail(client, first, unknown)
    token = sign_in(client, second, account)
    elsewhere = dedicated_source(world)
    fail(client, elsewhere, account.username)
    rows = rows_of(engine, world)
    assert len({row["source_key"] for row in rows[:2]}) == 1

    response = read(client, token, reader)
    items = data_of(response)["items"][:3]
    assert ids_of(items) == [row["id"] for row in reversed(rows)]
    other_source, signed_in, unknown_user = items
    assert signed_in["source_no"] == unknown_user["source_no"] == rows[0]["id"]
    assert (signed_in["same_source"], unknown_user["same_source"]) == (True, True)
    assert other_source["source_no"] == other_source["id"] != rows[0]["id"]
    assert other_source["same_source"] is False
    assert_nothing_leaks(response, engine, [world], [first, second, reader, elsewhere], [unknown])


# --- 分页 ---


def test_pages_of_two_are_newest_first_without_repeats_or_gaps(client, engine, world):
    account, source, _, token = r1_logins(client, world)
    fail(client, source, new_username())
    sign_in(client, source, account)
    rows = rows_of(engine, world)
    expected = [row["id"] for row in reversed(rows)]
    assert len(expected) == 5

    seen: list[int] = []
    cursor = None
    pages = 0
    while len(seen) < len(expected):
        params = {"limit": "2"} if cursor is None else {"limit": "2", "after": cursor}
        data = listed(client, token, source, **params)
        page = ids_of(data["items"])
        assert 1 <= len(page) <= 2
        assert page == sorted(page, reverse=True)
        if data["next_cursor"] is not None:
            assert len(page) == 2
            assert data["next_cursor"] == str(page[-1])
        seen.extend(page)
        cursor = data["next_cursor"]
        pages += 1
        if cursor is None:
            break
    assert pages == 3
    assert len(seen) == len(set(seen))
    assert seen[: len(expected)] == expected

    # 游标不必是列出过的 id：取严格小于它的。
    after_newest = data_of(read(client, token, source, after=str(expected[0] + 1)))["items"]
    assert ids_of(after_newest)[:5] == expected
    after_oldest = data_of(read(client, token, source, after=str(expected[-1])))["items"]
    assert not set(ids_of(after_oldest)) & set(expected)


# --- 只读 ---


def test_reading_writes_nothing_and_records_no_security_event(client, engine, world):
    _, source, _, token = r1_logins(client, world)
    total = attempt_total(engine)
    responses = [
        read(client, token, source),
        read(client, token, source, outcome="other"),
        read(client, token, source, extra="1"),
    ]
    assert attempt_total(engine) == total
    for response in responses:
        assert security_events(engine, response) == []


# --- 参数 ---


def test_the_list_checks_its_parameters(client, engine, world):
    _, source, _, token = r1_logins(client, world)
    for outcome in ("", "other", "SUCCESS", " success", "success ", "captcha_required"):
        invalid_parameter(read(client, token, source, outcome=outcome), "outcome")
    for after in ("", "x", "0", "01", "-1", "+1", " 1", "1.0", "9223372036854775808"):
        invalid_parameter(read(client, token, source, after=after), "after")
    for limit in ("", "0", "101", "01", "x", "-1"):
        invalid_parameter(read(client, token, source, limit=limit), "limit")

    for name in ("username", "source", "occurred_at", "tenant_id"):
        unknown = read(client, token, source, **{name: "x"})
        assert error_of(unknown, 422)["code"] == "INVALID_REQUEST"
    headers = with_cookie(token) | {"X-Real-IP": source}
    for name, value in (("outcome", "success"), ("after", "5"), ("limit", "1")):
        twice = client.get(LOGIN_ATTEMPTS, params=[(name, value), (name, value)], headers=headers)
        error = error_of(twice, 422)
        assert error["code"] == "INVALID_REQUEST"
        assert error["details"] == {"parameter": name}


# --- 后台开关 ---


def test_the_path_does_not_exist_when_the_admin_switch_is_off(engine):
    app = production_app(engine, admin_enabled=False)
    try:
        client = TestClient(app, base_url=BASE_URL)
        response = client.get(LOGIN_ATTEMPTS)
    finally:
        app.state.engine.dispose()
    assert error_of(response, 404)["code"] == "NOT_FOUND"
