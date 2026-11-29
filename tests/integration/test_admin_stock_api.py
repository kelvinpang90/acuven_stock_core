"""后台的期初导入、池切 live、收货、不可售调整与更正接口
（契约 §8.6 第 2 条、§6.2 第 6 条、§6.3–§6.5、§6.7，0.22）。

在真 MySQL 上跑；接口挂在后台开关为真的生产应用上（照 test_admin_session_api），
真实登录取得会话 cookie 与 CSRF 令牌。数据用 platform_fixtures 建：本租户与别的租户各一个
create_world（live 的池、一个 platform 入口与一个 backoffice 入口），两边各登录一个管理员；
期初导入与池切 live 的测试先把池改回 initializing。
测试结束时在 finally 里 purge_tenant 删掉两个租户的全部行。
"""

from collections.abc import Iterator
from dataclasses import dataclass
from uuid import uuid4

import pytest
from fastapi.testclient import TestClient
from sqlalchemy import Engine, select, update

from app.models.inventory import LedgerEntry, SalesChannel, StockDocument, StockImport, StockPool
from app.models.service_auth import SecurityEvent
from app.services.security_events import CROSS_TENANT
from tests.integration.platform_fixtures import (
    PlatformWorld,
    add_sku,
    create_world,
    purge_tenant,
)
from tests.integration.test_admin_auth_service import Account, World
from tests.integration.test_admin_session_api import (
    BASE_URL,
    logged_in,
    login,
    production_app,
    with_cookie,
)
from tests.integration.test_api_auth import error_of

ADMIN = "/api/v1/admin"
IMPORTS = f"{ADMIN}/stock-imports"
RECEIPTS = f"{ADMIN}/receipts"
ADJUSTMENTS = f"{ADMIN}/unavailable-adjustments"
CORRECTIONS = f"{ADMIN}/corrections"
STOCK_ADMIN = "stock_admin"


def import_path(import_id: str) -> str:
    return f"{IMPORTS}/{import_id}"


def confirm_path(import_id: str) -> str:
    return f"{IMPORTS}/{import_id}/confirm"


def go_live_path(pool_id: str) -> str:
    return f"{ADMIN}/pools/{pool_id}/go-live"


# --- 夹具与造数据 ---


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


@dataclass(frozen=True)
class Setup:
    world: PlatformWorld  # 本租户
    other: PlatformWorld  # 别的租户


@pytest.fixture
def setup(engine: Engine) -> Iterator[Setup]:
    tenant_ids: list[str] = []
    try:
        world = create_world(engine)
        tenant_ids.append(world.tenant_id)
        other = create_world(engine)
        tenant_ids.append(other.tenant_id)
        yield Setup(world, other)
    finally:
        for tenant_id in tenant_ids:
            purge_tenant(engine, tenant_id)


@dataclass(frozen=True)
class SignedIn:
    """真实登录得到的会话令牌与 CSRF 令牌。"""

    account: Account
    token: str
    csrf: str

    def headers(self, key: str) -> dict[str, str]:
        return with_cookie(self.token, **{"X-CSRF-Token": self.csrf, "Idempotency-Key": key})


def sign_in(client: TestClient, engine: Engine, tenant_id: str) -> SignedIn:
    """这个租户的新管理员，经登录接口真实登录；账号、会话与登录尝试随租户 purge。

    请求都显式带 cookie：登录后清掉客户端记下的 cookie，两个管理员不互相串。
    """
    accounts = World(engine, tenant_id=tenant_id)
    account = accounts.account()
    body, token = logged_in(login(client, accounts.source(), account.username))
    client.cookies.clear()
    return SignedIn(account, token, body["csrf_token"])


@pytest.fixture
def admin(client: TestClient, engine: Engine, setup: Setup) -> SignedIn:
    return sign_in(client, engine, setup.world.tenant_id)


@pytest.fixture
def other_admin(client: TestClient, engine: Engine, setup: Setup) -> SignedIn:
    return sign_in(client, engine, setup.other.tenant_id)


def new_key() -> str:
    return f"backoffice:stock:{uuid4().hex}"


def new_ref() -> str:
    return f"ref-{uuid4().hex}"


def initializing(engine: Engine, world: PlatformWorld) -> None:
    """把池改回 initializing（went_live 四列一并清空），提交。"""
    with engine.begin() as db:
        db.execute(
            update(StockPool)
            .where(StockPool.pool_id == world.pool_id)
            .values(
                status="initializing",
                went_live_at=None,
                went_live_credential_id=None,
                went_live_actor_ref=None,
                went_live_request_id=None,
            )
        )


def drop_backoffice(engine: Engine, world: PlatformWorld) -> None:
    """停用池的 backoffice 入口，池不再有 active 的后台入口，提交。"""
    with engine.begin() as db:
        channel = SalesChannel.channel_id == world.backoffice_channel_id
        db.execute(update(SalesChannel).where(channel).values(status="inactive"))


def line(sku_id: str, quantity: int, line_ref: str = "A") -> dict:
    return {"line_ref": line_ref, "sku_id": sku_id, "quantity": quantity}


def receipt_body(world: PlatformWorld, lines: list, ref: str | None = None) -> dict:
    return {"pool_id": world.pool_id, "receipt_ref": ref or new_ref(), "lines": lines}


def adjustment_body(world: PlatformWorld, action: str, lines: list) -> dict:
    return {
        "pool_id": world.pool_id,
        "adjustment_ref": new_ref(),
        "action": action,
        "reason_code": "damaged",
        "lines": lines,
    }


def preview_body(world: PlatformWorld, sku_id: str, quantity: int) -> dict:
    return {"pool_id": world.pool_id, "rows": [{"sku_id": sku_id, "quantity": quantity}]}


# --- 请求与观察 ---


def post(
    client: TestClient, admin: SignedIn, path: str, body: object = None, key: str | None = None
):
    headers = admin.headers(key or new_key())
    if body is None:
        return client.post(path, headers=headers)
    return client.post(path, json=body, headers=headers)


def get(client: TestClient, admin: SignedIn, path: str):
    return client.get(path, headers=with_cookie(admin.token))


def data_of(response, status: int = 200) -> dict:
    assert response.status_code == status, response.text
    body = response.json()
    assert body["request_id"] == response.headers["X-Request-ID"]
    return body["data"]


def entries(engine: Engine, tenant_id: str) -> list[dict]:
    statement = select(*LedgerEntry.__table__.columns).where(LedgerEntry.tenant_id == tenant_id)
    with engine.connect() as db:
        return [dict(row) for row in db.execute(statement).mappings()]


def entry_of(engine: Engine, entry_id: str) -> dict:
    statement = select(*LedgerEntry.__table__.columns).where(LedgerEntry.entry_id == entry_id)
    with engine.connect() as db:
        return dict(db.execute(statement).mappings().one())


def documents(engine: Engine, tenant_id: str) -> list[dict]:
    statement = select(*StockDocument.__table__.columns).where(StockDocument.tenant_id == tenant_id)
    with engine.connect() as db:
        return [dict(row) for row in db.execute(statement).mappings()]


def document_of(engine: Engine, document_id: str) -> dict:
    statement = select(*StockDocument.__table__.columns).where(
        StockDocument.document_id == document_id
    )
    with engine.connect() as db:
        return dict(db.execute(statement).mappings().one())


def stored_import(engine: Engine, import_id: str) -> dict:
    statement = select(*StockImport.__table__.columns).where(StockImport.import_id == import_id)
    with engine.connect() as db:
        return dict(db.execute(statement).mappings().one())


def stored_pool(engine: Engine, pool_id: str) -> dict:
    statement = select(*StockPool.__table__.columns).where(StockPool.pool_id == pool_id)
    with engine.connect() as db:
        return dict(db.execute(statement).mappings().one())


def event_types(engine: Engine, response) -> list[str]:
    statement = select(SecurityEvent.event_type).where(
        SecurityEvent.request_id == response.headers["X-Request-ID"]
    )
    with engine.connect() as db:
        return list(db.execute(statement).scalars())


def assert_by_admin(row: dict, world: PlatformWorld, admin: SignedIn) -> None:
    """流水与单据：入口是池的 backoffice 入口，主体是管理员的主体，
    操作者是 (账号 ID, stock_admin)。
    """
    assert row["channel_id"] == world.backoffice_channel_id
    assert row["credential_id"] == admin.account.credential_id
    assert row["actor_ref"] == admin.account.account_id
    assert row["actor_role"] == STOCK_ADMIN


def receive(
    client: TestClient, admin: SignedIn, world: PlatformWorld, sku_id: str, quantity: int
) -> dict:
    """经后台收一笔货，返回 201 的数据。"""
    body = receipt_body(world, [line(sku_id, quantity)])
    return data_of(post(client, admin, RECEIPTS, body), 201)


# --- 期初导入 ---


def test_preview_view_and_confirm_record_the_admin(client, engine, setup, admin):
    world = setup.world
    initializing(engine, world)
    sku_id = add_sku(engine, world.tenant_id)

    preview = data_of(post(client, admin, IMPORTS, preview_body(world, sku_id, 5)), 201)
    import_id = preview["import_id"]
    assert preview["pool_id"] == world.pool_id
    assert preview["status"] == "previewed"
    assert [row["result"] for row in preview["rows"]] == ["ok"]
    saved = stored_import(engine, import_id)
    assert saved["credential_id"] == admin.account.credential_id
    assert saved["actor_ref"] == admin.account.account_id
    assert entries(engine, world.tenant_id) == []

    assert data_of(get(client, admin, import_path(import_id))) == preview

    key = new_key()
    response = post(client, admin, confirm_path(import_id), key=key)
    assert data_of(response)["status"] == "confirmed"
    [entry] = entries(engine, world.tenant_id)
    assert entry["entry_type"] == "OPENING_BALANCE"
    assert (entry["sku_id"], entry["stock_balance_delta"]) == (sku_id, 5)
    assert entry["source_ref"] == import_id
    assert_by_admin(entry, world, admin)
    saved = stored_import(engine, import_id)
    assert saved["confirmed_credential_id"] == admin.account.credential_id
    assert saved["confirmed_actor_ref"] == admin.account.account_id

    replay = post(client, admin, confirm_path(import_id), key=key)
    assert replay.status_code == 200
    assert replay.headers["Idempotency-Replayed"] == "true"
    assert replay.json() == response.json()
    assert len(entries(engine, world.tenant_id)) == 1


def test_preview_on_a_live_pool_is_rejected_as_in_v1(client, engine, setup, admin):
    world = setup.world
    sku_id = add_sku(engine, world.tenant_id)
    response = post(client, admin, IMPORTS, preview_body(world, sku_id, 5))
    assert error_of(response, 409)["code"] == "POOL_ALREADY_LIVE"
    assert entries(engine, world.tenant_id) == []


def test_preview_replays_with_the_same_key(client, engine, setup, admin):
    world = setup.world
    initializing(engine, world)
    sku_id = add_sku(engine, world.tenant_id)
    body = preview_body(world, sku_id, 5)
    key = new_key()

    response = post(client, admin, IMPORTS, body, key)
    data = data_of(response, 201)
    replay = post(client, admin, IMPORTS, body, key)
    assert replay.status_code == 201
    assert replay.headers["Idempotency-Replayed"] == "true"
    assert replay.json() == response.json()
    assert stored_import(engine, data["import_id"])["status"] == "previewed"


def test_confirm_after_go_live_is_rejected_as_in_v1(client, engine, setup, admin):
    world = setup.world
    initializing(engine, world)
    sku_id = add_sku(engine, world.tenant_id)
    preview = data_of(post(client, admin, IMPORTS, preview_body(world, sku_id, 5)), 201)
    data_of(post(client, admin, go_live_path(world.pool_id)))

    response = post(client, admin, confirm_path(preview["import_id"]))
    error = error_of(response, 409)
    assert error["code"] == "POOL_ALREADY_LIVE"
    assert error["details"] == {"pool_status": "live"}
    assert stored_import(engine, preview["import_id"])["status"] == "previewed"
    assert entries(engine, world.tenant_id) == []


# --- 池切 live ---


def test_go_live_records_the_admin(client, engine, setup, admin):
    world = setup.world
    initializing(engine, world)

    key = new_key()
    response = post(client, admin, go_live_path(world.pool_id), key=key)
    data = data_of(response)
    assert (data["pool_id"], data["status"]) == (world.pool_id, "live")
    pool = stored_pool(engine, world.pool_id)
    assert pool["status"] == "live"
    assert pool["went_live_credential_id"] == admin.account.credential_id
    assert pool["went_live_actor_ref"] == admin.account.account_id

    replay = post(client, admin, go_live_path(world.pool_id), key=key)
    assert replay.headers["Idempotency-Replayed"] == "true"
    assert replay.status_code == response.status_code
    assert replay.json() == response.json()


def test_go_live_with_a_body_is_422(client, engine, setup, admin):
    world = setup.world
    initializing(engine, world)
    response = post(client, admin, go_live_path(world.pool_id), {"x": 1})
    assert error_of(response, 422)["code"] == "INVALID_REQUEST"
    assert stored_pool(engine, world.pool_id)["status"] == "initializing"


# --- 收货 ---


def test_receipt_is_booked_on_the_backoffice_channel(client, engine, setup, admin):
    world = setup.world
    sku_id = add_sku(engine, world.tenant_id)
    body = receipt_body(world, [line(sku_id, 7)])
    key = new_key()

    response = post(client, admin, RECEIPTS, body, key)
    data = data_of(response, 201)
    assert data["receipt_ref"] == body["receipt_ref"]
    [booked] = data["lines"]
    assert (booked["sku_id"], booked["stock_balance"]) == (sku_id, 7)
    [entry] = entries(engine, world.tenant_id)
    assert entry["entry_type"] == "RECEIPT"
    assert entry["entry_id"] == booked["entry_id"]
    assert entry["idempotency_key"] == key
    assert_by_admin(entry, world, admin)
    [document] = documents(engine, world.tenant_id)
    assert document["document_type"] == "receipt"
    assert_by_admin(document, world, admin)

    replay = post(client, admin, RECEIPTS, body, key)
    assert replay.status_code == 201
    assert replay.headers["Idempotency-Replayed"] == "true"
    assert replay.json() == response.json()
    assert len(entries(engine, world.tenant_id)) == 1


def test_receipt_on_an_initializing_pool_is_rejected_as_in_v1(client, engine, setup, admin):
    world = setup.world
    initializing(engine, world)
    sku_id = add_sku(engine, world.tenant_id)
    response = post(client, admin, RECEIPTS, receipt_body(world, [line(sku_id, 1)]))
    error = error_of(response, 409)
    assert error["code"] == "POOL_NOT_LIVE"
    assert error["details"] == {"pool_status": "initializing"}
    assert entries(engine, world.tenant_id) == []
    assert documents(engine, world.tenant_id) == []


# --- 不可售调整 ---


@pytest.mark.parametrize(
    ("action", "quantity", "entry_type"),
    [
        ("mark_unavailable", 3, "MARK_UNAVAILABLE"),
        ("restore_available", 1, "RESTORE_AVAILABLE"),
        ("write_off", 2, "WRITE_OFF"),
    ],
)
def test_adjustments_assert_stock_admin(client, engine, setup, admin, action, quantity, entry_type):
    world = setup.world
    sku_id = add_sku(engine, world.tenant_id)
    receive(client, admin, world, sku_id, 10)
    if action != "mark_unavailable":
        body = adjustment_body(world, "mark_unavailable", [line(sku_id, 3)])
        data_of(post(client, admin, ADJUSTMENTS, body), 201)

    body = adjustment_body(world, action, [line(sku_id, quantity)])
    data = data_of(post(client, admin, ADJUSTMENTS, body), 201)
    assert data["action"] == action
    entry = entry_of(engine, data["lines"][0]["entry_id"])
    assert entry["entry_type"] == entry_type
    assert_by_admin(entry, world, admin)
    assert_by_admin(document_of(engine, data["document_id"]), world, admin)


def test_adjustment_replays_with_the_same_key(client, engine, setup, admin):
    world = setup.world
    sku_id = add_sku(engine, world.tenant_id)
    receive(client, admin, world, sku_id, 5)
    body = adjustment_body(world, "mark_unavailable", [line(sku_id, 2)])
    key = new_key()

    response = post(client, admin, ADJUSTMENTS, body, key)
    data_of(response, 201)
    replay = post(client, admin, ADJUSTMENTS, body, key)
    assert replay.status_code == 201
    assert replay.headers["Idempotency-Replayed"] == "true"
    assert replay.json() == response.json()
    assert len(entries(engine, world.tenant_id)) == 2


def test_adjustment_with_an_unknown_action_is_422(client, engine, setup, admin):
    world = setup.world
    sku_id = add_sku(engine, world.tenant_id)
    body = adjustment_body(world, "discard", [line(sku_id, 1)])
    response = post(client, admin, ADJUSTMENTS, body)
    assert error_of(response, 422)["code"] == "INVALID_REQUEST"
    assert entries(engine, world.tenant_id) == []


def test_adjustment_over_the_limit_is_rejected_as_in_v1(client, engine, setup, admin):
    world = setup.world
    sku_id = add_sku(engine, world.tenant_id)
    receive(client, admin, world, sku_id, 2)
    body = adjustment_body(world, "restore_available", [line(sku_id, 1)])
    response = post(client, admin, ADJUSTMENTS, body)
    assert error_of(response, 409)["code"] == "QUANTITY_EXCEEDS_UNAVAILABLE"
    assert len(entries(engine, world.tenant_id)) == 1


# --- 更正 ---


def test_correction_reverses_a_receipt_on_the_backoffice_channel(client, engine, setup, admin):
    world = setup.world
    sku_id = add_sku(engine, world.tenant_id)
    receipt = receive(client, admin, world, sku_id, 4)
    original = receipt["lines"][0]["entry_id"]
    body = {"entry_id": original, "reason_code": "typo"}
    key = new_key()

    response = post(client, admin, CORRECTIONS, body, key)
    data = data_of(response, 201)
    assert data["corrected_entry_id"] == original
    correction = entry_of(engine, data["entry"]["entry_id"])
    assert correction["entry_type"] == "CORRECTION"
    assert correction["corrects_entry_id"] == original
    assert (correction["stock_balance_delta"], correction["stock_balance_after"]) == (-4, 0)
    assert_by_admin(correction, world, admin)
    assert_by_admin(document_of(engine, data["document_id"]), world, admin)

    replay = post(client, admin, CORRECTIONS, body, key)
    assert replay.status_code == 201
    assert replay.headers["Idempotency-Replayed"] == "true"
    assert replay.json() == response.json()
    assert len(entries(engine, world.tenant_id)) == 2


def test_missing_entry_is_404(client, engine, setup, admin):
    response = post(client, admin, CORRECTIONS, {"entry_id": "ent_missing", "reason_code": "typo"})
    assert error_of(response, 404)["code"] == "ENTRY_NOT_FOUND"
    assert entries(engine, setup.world.tenant_id) == []


# --- 别的租户 ---


def test_another_tenants_pool_looks_missing(client, engine, setup, admin):
    world, other = setup.world, setup.other
    sku_id = add_sku(engine, world.tenant_id)
    initializing(engine, other)
    for path, body in (
        (IMPORTS, preview_body(other, sku_id, 1)),
        (go_live_path(other.pool_id), None),
        (RECEIPTS, receipt_body(other, [line(sku_id, 1)])),
        (ADJUSTMENTS, adjustment_body(other, "mark_unavailable", [line(sku_id, 1)])),
    ):
        response = post(client, admin, path, body)
        error = error_of(response, 404)
        assert error["code"] == "POOL_NOT_FOUND", path
        assert event_types(engine, response) == [CROSS_TENANT], path
    assert stored_pool(engine, other.pool_id)["status"] == "initializing"
    for tenant_id in (world.tenant_id, other.tenant_id):
        assert entries(engine, tenant_id) == []
        assert documents(engine, tenant_id) == []


def test_another_tenants_import_and_entry_look_missing(client, engine, setup, admin, other_admin):
    world, other = setup.world, setup.other
    initializing(engine, other)
    other_sku = add_sku(engine, other.tenant_id)
    preview = data_of(post(client, other_admin, IMPORTS, preview_body(other, other_sku, 3)), 201)
    import_id = preview["import_id"]

    viewed = get(client, admin, import_path(import_id))
    missing = get(client, admin, import_path("simp_missing"))
    assert error_of(viewed, 404) == error_of(missing, 404)
    assert error_of(viewed, 404)["code"] == "STOCK_IMPORT_NOT_FOUND"
    assert event_types(engine, viewed) == [CROSS_TENANT]

    confirmed = post(client, admin, confirm_path(import_id))
    assert error_of(confirmed, 404)["code"] == "STOCK_IMPORT_NOT_FOUND"
    assert event_types(engine, confirmed) == [CROSS_TENANT]
    assert stored_import(engine, import_id)["status"] == "previewed"

    # 别的租户的池切 live、收货，再拿它的流水来更正。
    data_of(post(client, other_admin, go_live_path(other.pool_id)))
    receipt = receive(client, other_admin, other, other_sku, 2)
    entry_id = receipt["lines"][0]["entry_id"]
    corrected = post(client, admin, CORRECTIONS, {"entry_id": entry_id, "reason_code": "typo"})
    assert error_of(corrected, 404)["code"] == "ENTRY_NOT_FOUND"
    assert event_types(engine, corrected) == [CROSS_TENANT]
    assert [entry["entry_type"] for entry in entries(engine, other.tenant_id)] == ["RECEIPT"]
    assert entries(engine, world.tenant_id) == []


# --- 没有后台入口的池 ---


def test_pool_without_a_backoffice_channel_is_422(client, engine, setup, admin):
    world = setup.world
    sku_id = add_sku(engine, world.tenant_id)
    receipt = receive(client, admin, world, sku_id, 1)
    entry_id = receipt["lines"][0]["entry_id"]
    drop_backoffice(engine, world)

    for path, body in (
        (RECEIPTS, receipt_body(world, [line(sku_id, 1)])),
        (ADJUSTMENTS, adjustment_body(world, "mark_unavailable", [line(sku_id, 1)])),
        (CORRECTIONS, {"entry_id": entry_id, "reason_code": "typo"}),
        (go_live_path(world.pool_id), None),
        (IMPORTS, preview_body(world, sku_id, 1)),
    ):
        response = post(client, admin, path, body)
        error = error_of(response, 422)
        assert error["code"] == "INVALID_REQUEST", path
        assert error["details"] == {"pool_id": world.pool_id}, path
    assert len(entries(engine, world.tenant_id)) == 1
    assert len(documents(engine, world.tenant_id)) == 1


def test_import_on_a_pool_without_a_backoffice_channel_is_422(client, engine, setup, admin):
    world = setup.world
    initializing(engine, world)
    sku_id = add_sku(engine, world.tenant_id)
    preview = data_of(post(client, admin, IMPORTS, preview_body(world, sku_id, 2)), 201)
    drop_backoffice(engine, world)

    for response in (
        get(client, admin, import_path(preview["import_id"])),
        post(client, admin, confirm_path(preview["import_id"])),
    ):
        error = error_of(response, 422)
        assert error["code"] == "INVALID_REQUEST"
        assert error["details"] == {"pool_id": world.pool_id}
    assert stored_import(engine, preview["import_id"])["status"] == "previewed"
    assert entries(engine, world.tenant_id) == []


# --- 正文不合格 ---


def test_invalid_bodies_are_422(client, engine, setup, admin):
    world = setup.world
    sku_id = add_sku(engine, world.tenant_id)
    for path, body in (
        (RECEIPTS, receipt_body(world, [])),
        (RECEIPTS, receipt_body(world, [line(sku_id, 0)])),
        (ADJUSTMENTS, adjustment_body(world, "mark_unavailable", [line(sku_id, -1)])),
        (CORRECTIONS, {"entry_id": "ent_x"}),
        (IMPORTS, {"pool_id": world.pool_id, "rows": []}),
    ):
        response = post(client, admin, path, body)
        assert error_of(response, 422)["code"] == "INVALID_REQUEST", (path, body)
    assert entries(engine, world.tenant_id) == []
    assert documents(engine, world.tenant_id) == []


# --- 后台开关为假 ---


def test_the_paths_are_404_when_the_admin_switch_is_off(engine):
    app = production_app(engine, admin_enabled=False)
    try:
        client = TestClient(app, base_url=BASE_URL)
        for method, path in (
            ("POST", IMPORTS),
            ("GET", import_path("simp_x")),
            ("POST", confirm_path("simp_x")),
            ("POST", go_live_path("pool_x")),
            ("POST", RECEIPTS),
            ("POST", ADJUSTMENTS),
            ("POST", CORRECTIONS),
        ):
            response = client.request(method, path, json={})
            assert response.status_code == 404, (method, path)
    finally:
        app.state.engine.dispose()
