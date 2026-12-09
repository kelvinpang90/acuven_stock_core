"""补拉的服务（app/services/platform_pull.py）：按更新时间补拉、接管点之前的动作、
逐单补拉与退避（docs/PLATFORM_CHANNELS.md 第 3 节；契约 0.22 §5.10 第 4 步，
0.25 §5.10 引用格式第 2 条）。

在真 MySQL 上跑，平台用 app/platforms/mock.py 的模拟适配器（需要时包一层替身）。区间、快照与
接管点的时间都相对数据库时间取。每个测试建自己的租户，结束时在 finally 里 purge_tenant。
"""

from collections.abc import Callable, Iterator
from datetime import datetime, timedelta
from urllib.parse import parse_qs, urlsplit
from uuid import uuid4

import pytest
from sqlalchemy import Engine, select, text, update

from app.domain.platform_auth import AVAILABLE, CAPABILITIES, READ_ORDERS, UNAVAILABLE
from app.domain.platform_pull import format_platform_time
from app.models.platform import PlatformEvent, PlatformOrder
from app.models.platform_ops import PlatformAlert, PlatformConnection, PlatformOpsLog
from app.platforms.base import PULL_ORDERS, AuthRevoked, OrderLine, OrderSnapshot, Unknown
from app.platforms.mock import MockPlatform
from app.services import platform_pull
from app.services.platform_config import UNCONFIGURED, PlatformSecrets
from app.services.platform_events import record_auto_event
from app.services.platform_pull import (
    FAILED,
    NOT_ALLOWED,
    PARTIAL,
    PULLED,
    PullRunner,
    pull_channel,
    pull_due_orders,
)
from tests.integration.platform_fixtures import (
    PlatformWorld,
    add_platform_order,
    create_world,
    purge_tenant,
    set_takeover,
    store_tokens,
    update_connection,
)

KEY = bytes(range(32))
SECRETS = PlatformSecrets(token_key=KEY)
WEBHOOK_SECRET = b"mock-webhook-secret"
MINUTE = timedelta(minutes=1)
HOUR = timedelta(hours=1)
ALL_AVAILABLE = {name: AVAILABLE for name in CAPABILITIES}
DUE = text("CURRENT_TIMESTAMP(6) - INTERVAL 1 SECOND")


@pytest.fixture
def engine(migrated_engine: Engine) -> Engine:
    return migrated_engine


@pytest.fixture
def make_world(engine: Engine) -> Iterator[Callable[..., PlatformWorld]]:
    built: list[PlatformWorld] = []

    def make(**values) -> PlatformWorld:
        world = create_world(engine, platform_shop_id=f"shop-{uuid4().hex[:12]}", **values)
        built.append(world)
        return world

    try:
        yield make
    finally:
        for world in built:
            purge_tenant(engine, world.tenant_id)


@pytest.fixture
def world(make_world) -> PlatformWorld:
    return make_world()


# --- 替身、造数与观察 ---


class Wrapped:
    """模拟平台的替身：pull_orders 之前调 before_pull(第几次调用)，其余属性转给模拟平台。"""

    def __init__(self, inner: MockPlatform, before_pull: Callable[[int], None]) -> None:
        self.inner = inner
        self.platform = inner.platform
        self.before_pull = before_pull
        self.pull_calls = 0

    def pull_orders(self, auth, updated_from, updated_to, page_token):
        self.pull_calls += 1
        self.before_pull(self.pull_calls)
        return self.inner.pull_orders(auth, updated_from, updated_to, page_token)

    def __getattr__(self, name: str):
        return getattr(self.inner, name)


def platform_of(world: PlatformWorld, **values) -> MockPlatform:
    return MockPlatform(world.platform, world.platform_shop_id, WEBHOOK_SECRET, **values)


def connect(
    engine: Engine,
    world: PlatformWorld,
    platform: MockPlatform,
    capabilities: dict[str, str] | None = None,
) -> bytes:
    """把模拟平台当前的两个令牌存进 world 的连接（active）；返回 refresh 密文。"""
    return store_tokens(
        engine,
        world,
        KEY,
        access_token=platform.current_access_token,
        refresh_token=platform.current_refresh_token,
        expires_in=timedelta(hours=4),
        capabilities=capabilities,
    )


def pull(engine: Engine, world: PlatformWorld, adapter, *, secrets=SECRETS, to_now=False) -> str:
    adapters = {world.platform: adapter}
    return pull_channel(engine, adapters, secrets, world.tenant_id, world.channel_id, to_now=to_now)


def pull_due(engine: Engine, world: PlatformWorld, adapter, memo: dict, *, secrets=SECRETS):
    pull_due_orders(engine, {world.platform: adapter}, secrets, memo)


def db_now(engine: Engine) -> datetime:
    with engine.connect() as db:
        return db.execute(text("SELECT CURRENT_TIMESTAMP(6)")).scalar_one()


def new_order_id() -> str:
    return f"2611{uuid4().hex[:10].upper()}"


def snapshot(
    world: PlatformWorld,
    order_id: str,
    updated_at: datetime,
    *,
    created_at: datetime | None = None,
    ready_at: datetime | None = None,
    return_at: datetime | None = None,
) -> OrderSnapshot:
    return OrderSnapshot(
        platform_order_id=order_id,
        shop_id=world.platform_shop_id,
        updated_at=updated_at,
        created_at=created_at,
        ready_to_ship_at=ready_at,
        return_requested_at=return_at,
        lines=(OrderLine("L-1", "item-1", "-", 2, 0),),
    )


def record_event(
    engine: Engine,
    world: PlatformWorld,
    order_id: str,
    action: str,
    platform_time: datetime,
    source: str = "pull",
) -> None:
    """一条自动事件，event_key 与补拉拆出的同一动作相同。"""
    key = format_platform_time(platform_time)
    assert record_auto_event(
        engine,
        world.tenant_id,
        world.channel_id,
        order_id,
        "",
        action,
        key,
        source,
        {"platform_time": key},
    )


def events_of(engine: Engine, world: PlatformWorld, order_id: str) -> list[dict]:
    table = PlatformEvent.__table__
    statement = (
        select(*table.columns)
        .where(
            PlatformEvent.tenant_id == world.tenant_id,
            PlatformEvent.platform_order_id == order_id,
        )
        .order_by(PlatformEvent.event_row_id)
    )
    with engine.connect() as db:
        return [dict(row) for row in db.execute(statement).mappings()]


def actions(engine: Engine, world: PlatformWorld, order_id: str) -> list[str]:
    return sorted(row["action"] for row in events_of(engine, world, order_id))


def connection_row(engine: Engine, world: PlatformWorld) -> dict:
    statement = select(*PlatformConnection.__table__.columns).where(
        PlatformConnection.tenant_id == world.tenant_id,
        PlatformConnection.channel_id == world.channel_id,
    )
    with engine.connect() as db:
        return dict(db.execute(statement).mappings().one())


def order_row(engine: Engine, world: PlatformWorld, order_id: str) -> dict:
    statement = select(*PlatformOrder.__table__.columns).where(
        PlatformOrder.tenant_id == world.tenant_id, PlatformOrder.platform_order_id == order_id
    )
    with engine.connect() as db:
        return dict(db.execute(statement).mappings().one())


def make_due(engine: Engine, world: PlatformWorld, order_id: str) -> None:
    """把这个平台订单的 next_pull_at 直接调成已到期（pull_attempts 不动）。"""
    with engine.begin() as db:
        db.execute(
            update(PlatformOrder)
            .where(
                PlatformOrder.tenant_id == world.tenant_id,
                PlatformOrder.platform_order_id == order_id,
            )
            .values(next_pull_at=DUE)
        )


def reads(platform: MockPlatform, order_id: str) -> int:
    """模拟平台收到的这个订单的 read_order 次数。"""
    count = 0
    for request in platform.requests:
        parts = urlsplit(request.url)
        if parts.path == "/api/orders/detail" and parse_qs(parts.query)["order_id"] == [order_id]:
            count += 1
    return count


def pull_windows(platform: MockPlatform) -> list[tuple[datetime, datetime]]:
    """模拟平台收到的各次 pull_orders 的区间。"""
    windows = []
    for request in platform.requests:
        parts = urlsplit(request.url)
        if parts.path != "/api/orders":
            continue
        query = parse_qs(parts.query)
        start = datetime.fromisoformat(query["update_time_from"][0])
        end = datetime.fromisoformat(query["update_time_to"][0])
        windows.append((start, end))
    return windows


# --- 按更新时间补拉 ---


def test_an_auto_channel_pulls_a_window_and_advances_the_cursor(engine, world):
    platform = platform_of(world)
    connect(engine, world, platform)
    now = db_now(engine)
    set_takeover(engine, world, now - 3 * HOUR)
    order_id = new_order_id()
    platform.set_order(
        snapshot(
            world,
            order_id,
            now - HOUR,
            created_at=now - 2 * HOUR,
            ready_at=now - 90 * MINUTE,
        )
    )

    assert pull(engine, world, platform) == PULLED
    rows = events_of(engine, world, order_id)
    assert sorted(row["action"] for row in rows) == ["created", "ready_to_ship"]
    assert {row["source"] for row in rows} == {"pull"}
    assert all(row["applied_at"] is None for row in rows)
    connection = connection_row(engine, world)
    # 区间终点：拉的那一刻的数据库时间减 1 分钟。
    [(_, end)] = pull_windows(platform)
    assert connection["pull_cursor"] == end
    assert now - MINUTE <= end <= db_now(engine) - MINUTE
    assert connection["last_synced_at"] is not None

    # 再拉一遍同一区间：去重键挡住，不多写。
    update_connection(engine, world, pull_cursor=None)
    assert pull(engine, world, platform) == PULLED
    assert events_of(engine, world, order_id) == rows


def test_an_empty_cursor_pulls_from_the_takeover_point(engine, world):
    platform = platform_of(world)
    connect(engine, world, platform)
    now = db_now(engine)
    takeover = now - 2 * HOUR
    set_takeover(engine, world, takeover)
    before, after = new_order_id(), new_order_id()
    platform.set_order(snapshot(world, before, takeover - MINUTE, ready_at=takeover + MINUTE))
    platform.set_order(snapshot(world, after, takeover + MINUTE, ready_at=takeover + MINUTE))

    assert pull(engine, world, platform) == PULLED
    [(start, _)] = pull_windows(platform)
    assert start == takeover
    assert actions(engine, world, before) == []
    assert actions(engine, world, after) == ["ready_to_ship"]


def test_a_window_over_24_hours_is_partial(engine, world):
    platform = platform_of(world)
    connect(engine, world, platform)
    now = db_now(engine)
    takeover = now - 30 * HOUR
    set_takeover(engine, world, takeover)
    early, late = new_order_id(), new_order_id()
    platform.set_order(snapshot(world, early, takeover + HOUR, ready_at=takeover + HOUR))
    platform.set_order(snapshot(world, late, takeover + 25 * HOUR, ready_at=takeover + 25 * HOUR))

    assert pull(engine, world, platform) == PARTIAL
    assert actions(engine, world, early) == ["ready_to_ship"]
    assert actions(engine, world, late) == []
    assert connection_row(engine, world)["pull_cursor"] == takeover + 24 * HOUR

    # 下一轮从游标接着拉到当前时刻。
    assert pull(engine, world, platform) == PULLED
    assert actions(engine, world, late) == ["ready_to_ship"]


def test_to_now_pulls_to_the_current_time_and_keeps_the_last_minute(engine, world):
    platform = platform_of(world)
    connect(engine, world, platform)
    now = db_now(engine)
    set_takeover(engine, world, now - HOUR)
    order_id = new_order_id()
    recent = now - timedelta(seconds=30)
    platform.set_order(snapshot(world, order_id, recent, ready_at=recent))

    # 平常留 1 分钟余量，拉不到它。
    assert pull(engine, world, platform) == PULLED
    assert actions(engine, world, order_id) == []

    assert pull(engine, world, platform, to_now=True) == PULLED
    assert actions(engine, world, order_id) == ["ready_to_ship"]
    _, end = pull_windows(platform)[-1]
    assert end >= now
    # 游标只推到当前时刻减 1 分钟：最后一分钟下一轮再拉一遍。
    cursor = connection_row(engine, world)["pull_cursor"]
    assert now - MINUTE <= cursor <= db_now(engine) - MINUTE
    assert cursor < end


# --- 接管点之前的动作（契约 0.25 §5.10 引用格式第 2 条，经 takeover_cut） ---


def test_actions_before_the_takeover_point_are_dropped_by_the_window_pull(engine, world):
    platform = platform_of(world)
    connect(engine, world, platform)
    now = db_now(engine)
    takeover = now - 3 * HOUR
    set_takeover(engine, world, takeover)
    fresh, known = new_order_id(), new_order_id()
    # 没有自动事件的订单：起丢点为接管点。
    platform.set_order(
        snapshot(world, fresh, now - HOUR, created_at=takeover - MINUTE, ready_at=takeover)
    )
    # 已有一条自动事件（平台时间 T 为接管点前 30 分钟）的订单：起丢点为 T。
    record_event(engine, world, known, "ready_to_ship", takeover - 30 * MINUTE)
    platform.set_order(
        snapshot(
            world,
            known,
            now - HOUR,
            created_at=takeover - 40 * MINUTE,
            ready_at=takeover - 30 * MINUTE,
            return_at=takeover - 10 * MINUTE,
        )
    )

    assert pull(engine, world, platform) == PULLED
    assert actions(engine, world, fresh) == ["ready_to_ship"]
    assert actions(engine, world, known) == ["ready_to_ship", "return_requested"]

    # 再补拉一次：fresh 已有自动事件（T 为接管点），第一次丢掉的 created 仍不进。
    update_connection(engine, world, pull_cursor=None)
    assert pull(engine, world, platform) == PULLED
    assert actions(engine, world, fresh) == ["ready_to_ship"]
    assert actions(engine, world, known) == ["ready_to_ship", "return_requested"]


def test_actions_before_the_takeover_point_are_dropped_by_the_order_pull(engine, world):
    platform = platform_of(world)
    connect(engine, world, platform)
    now = db_now(engine)
    takeover = now - 3 * HOUR
    set_takeover(engine, world, takeover)
    ordered, fresh, known = new_order_id(), new_order_id(), new_order_id()
    # 有平台订单、next_pull_at 到期、没有自动事件：起丢点为接管点。
    add_platform_order(engine, world, ordered, next_pull_at=DUE)
    platform.set_order(
        snapshot(world, ordered, now - HOUR, created_at=takeover - MINUTE, ready_at=takeover)
    )
    # 还没有平台订单、有一条未处理的自动事件，T 晚于接管点：起丢点为接管点。
    record_event(engine, world, fresh, "return_requested", takeover + 20 * MINUTE, "webhook")
    platform.set_order(
        snapshot(
            world,
            fresh,
            now - HOUR,
            created_at=takeover - MINUTE,
            ready_at=takeover + 10 * MINUTE,
            return_at=takeover + 20 * MINUTE,
        )
    )
    # 同上，T 为接管点前 30 分钟：起丢点为 T。
    record_event(engine, world, known, "return_requested", takeover - 30 * MINUTE, "webhook")
    platform.set_order(
        snapshot(
            world,
            known,
            now - HOUR,
            created_at=takeover - 40 * MINUTE,
            ready_at=takeover - 20 * MINUTE,
            return_at=takeover - 30 * MINUTE,
        )
    )
    expected = {
        ordered: ["ready_to_ship"],
        fresh: ["ready_to_ship", "return_requested"],
        known: ["ready_to_ship", "return_requested"],
    }

    pull_due(engine, world, platform, {})
    assert {order_id: actions(engine, world, order_id) for order_id in expected} == expected

    # 再逐单补拉一次（新的 memo、订单重新到期）：第一次丢掉的 created 仍不进。
    make_due(engine, world, ordered)
    pull_due(engine, world, platform, {})
    assert all(reads(platform, order_id) == 2 for order_id in expected)
    assert {order_id: actions(engine, world, order_id) for order_id in expected} == expected


# --- 调平台失败与不许补拉 ---


def test_an_unknown_result_leaves_the_cursor(engine, world):
    platform = platform_of(world)
    connect(engine, world, platform)
    now = db_now(engine)
    set_takeover(engine, world, now - 2 * HOUR)
    cursor = now - HOUR
    update_connection(engine, world, pull_cursor=cursor)
    order_id = new_order_id()
    platform.set_order(snapshot(world, order_id, now - 30 * MINUTE, ready_at=now - 30 * MINUTE))
    platform.queue(PULL_ORDERS, Unknown)

    assert pull(engine, world, platform) == FAILED
    connection = connection_row(engine, world)
    assert connection["pull_cursor"] == cursor
    assert connection["last_synced_at"] is None
    assert connection["status"] == "active"
    assert actions(engine, world, order_id) == []

    # 下一轮从原游标重拉。
    assert pull(engine, world, platform) == PULLED
    assert pull_windows(platform)[-1][0] == cursor
    assert actions(engine, world, order_id) == ["ready_to_ship"]


def test_a_revoked_authorization_marks_the_connection(engine, world):
    platform = platform_of(world)
    connect(engine, world, platform)
    cursor = db_now(engine) - HOUR
    update_connection(engine, world, pull_cursor=cursor)
    platform.queue(PULL_ORDERS, AuthRevoked)

    assert pull(engine, world, platform) == FAILED
    connection = connection_row(engine, world)
    assert connection["status"] == "revoked"
    assert connection["pull_cursor"] == cursor
    log_statement = select(PlatformOpsLog.action, PlatformOpsLog.after).where(
        PlatformOpsLog.tenant_id == world.tenant_id
    )
    alert_statement = select(PlatformAlert.kind, PlatformAlert.channel_id).where(
        PlatformAlert.tenant_id == world.tenant_id
    )
    with engine.connect() as db:
        logs = db.execute(log_statement).all()
        alerts = db.execute(alert_statement).all()
    [(action, after)] = logs
    assert action == "connection_status_changed"
    assert after["status"] == "revoked"
    assert [tuple(alert) for alert in alerts] == [("auth_failed", world.channel_id)]


def test_pull_is_not_allowed_without_auto_mode_read_orders_or_a_key(engine, make_world):
    manual = make_world(mode="manual")
    no_orders = make_world()
    no_key = make_world()
    capabilities = {**ALL_AVAILABLE, READ_ORDERS: UNAVAILABLE}
    cases = [
        (manual, None, SECRETS),
        (no_orders, capabilities, SECRETS),
        (no_key, None, UNCONFIGURED),
    ]
    for world, granted, secrets in cases:
        platform = platform_of(world)
        connect(engine, world, platform, granted)
        now = db_now(engine)
        order_id = new_order_id()
        add_platform_order(engine, world, order_id, next_pull_at=DUE)
        platform.set_order(snapshot(world, order_id, now - HOUR, ready_at=now - HOUR))

        assert pull(engine, world, platform, secrets=secrets) == NOT_ALLOWED
        pull_due(engine, world, platform, {}, secrets=secrets)
        assert platform.requests == []
        assert connection_row(engine, world)["pull_cursor"] is None
        assert order_row(engine, world, order_id)["pull_attempts"] == 0


# --- 逐单补拉 ---


def test_a_due_order_is_read_and_backed_off(engine, world):
    platform = platform_of(world)
    connect(engine, world, platform)
    now = db_now(engine)
    order_id = new_order_id()
    add_platform_order(engine, world, order_id, next_pull_at=DUE)
    platform.set_order(
        snapshot(world, order_id, now - HOUR, created_at=now - 2 * HOUR, ready_at=now - HOUR)
    )
    memo: dict = {}

    for attempts, minutes in ((1, 1), (2, 2), (3, 4)):
        before = db_now(engine)
        pull_due(engine, world, platform, memo)
        after = db_now(engine)
        assert reads(platform, order_id) == attempts
        row = order_row(engine, world, order_id)
        assert row["pull_attempts"] == attempts
        delay = timedelta(minutes=minutes)
        assert before + delay <= row["next_pull_at"] <= after + delay
        # 还没到下次时间：不读。
        pull_due(engine, world, platform, memo)
        assert reads(platform, order_id) == attempts
        make_due(engine, world, order_id)

    rows = events_of(engine, world, order_id)
    assert sorted(row["action"] for row in rows) == ["created", "ready_to_ship"]
    assert {row["source"] for row in rows} == {"pull"}


def test_a_backoff_cleared_by_the_inbox_meanwhile_is_not_set_back(engine, world, monkeypatch):
    platform = platform_of(world)
    connect(engine, world, platform)
    now = db_now(engine)
    order_id = new_order_id()
    add_platform_order(engine, world, order_id, next_pull_at=DUE, pull_attempts=2)
    platform.set_order(
        snapshot(world, order_id, now - HOUR, created_at=now - 2 * HOUR, ready_at=now - HOUR)
    )
    record = platform_pull.record_auto_event

    def record_then_settle(*args):
        """写完一个事件之后模拟收件箱作业补齐、清零（CORE-TASK-087）。"""
        written = record(*args)
        with engine.begin() as db:
            db.execute(
                update(PlatformOrder)
                .where(
                    PlatformOrder.tenant_id == world.tenant_id,
                    PlatformOrder.platform_order_id == order_id,
                )
                .values(next_pull_at=None, pull_attempts=0)
            )
        return written

    monkeypatch.setattr(platform_pull, "record_auto_event", record_then_settle)
    pull_due(engine, world, platform, {})

    assert reads(platform, order_id) == 1
    assert actions(engine, world, order_id) == ["created", "ready_to_ship"]
    row = order_row(engine, world, order_id)
    assert (row["next_pull_at"], row["pull_attempts"]) == (None, 0)


def test_an_order_without_a_platform_order_is_backed_off_in_the_memo(engine, world):
    platform = platform_of(world)
    connect(engine, world, platform)
    now = db_now(engine)
    order_id = new_order_id()
    record_event(engine, world, order_id, "ready_to_ship", now - HOUR, "webhook")
    platform.set_order(
        snapshot(world, order_id, now - HOUR, created_at=now - 2 * HOUR, ready_at=now - HOUR)
    )
    memo: dict = {}
    key = (world.tenant_id, world.channel_id, order_id)

    before = db_now(engine)
    pull_due(engine, world, platform, memo)
    after = db_now(engine)
    assert reads(platform, order_id) == 1
    assert actions(engine, world, order_id) == ["created", "ready_to_ship"]
    entry = memo[key]
    assert entry.attempts == 1
    assert before + MINUTE <= entry.next_at <= after + MINUTE

    # memo 的下次时间之前不读。
    pull_due(engine, world, platform, memo)
    assert reads(platform, order_id) == 1

    memo[key] = entry._replace(next_at=db_now(engine) - MINUTE)
    before = db_now(engine)
    pull_due(engine, world, platform, memo)
    after = db_now(engine)
    assert reads(platform, order_id) == 2
    entry = memo[key]
    assert entry.attempts == 2
    assert before + 2 * MINUTE <= entry.next_at <= after + 2 * MINUTE

    # 有了平台订单就从 memo 里删掉（它的退避从此在平台订单上）。
    add_platform_order(engine, world, order_id)
    pull_due(engine, world, platform, memo)
    assert key not in memo
    assert reads(platform, order_id) == 2


# --- 补拉中途切换模式 ---


def test_switching_modes_between_pages_stops_the_pull(engine, world):
    platform = platform_of(world, page_size=1)
    connect(engine, world, platform)
    now = db_now(engine)
    set_takeover(engine, world, now - 3 * HOUR)
    cursor = now - 2 * HOUR
    update_connection(engine, world, pull_cursor=cursor)
    first, second = new_order_id(), new_order_id()
    platform.set_order(snapshot(world, first, now - 90 * MINUTE, ready_at=now - 90 * MINUTE))
    platform.set_order(snapshot(world, second, now - HOUR, ready_at=now - HOUR))

    def switch(call: int) -> None:
        """拉第二页之前切到人工再切回自动，游标恢复成原值。"""
        if call != 2:
            return
        switched_at = text("CURRENT_TIMESTAMP(6)")
        update_connection(engine, world, mode="manual", mode_changed_at=switched_at)
        switched_back_at = text("CURRENT_TIMESTAMP(6) + INTERVAL 1 SECOND")
        update_connection(
            engine, world, mode="auto", mode_changed_at=switched_back_at, pull_cursor=cursor
        )

    adapter = Wrapped(platform, switch)
    assert pull(engine, world, adapter) == NOT_ALLOWED
    assert adapter.pull_calls == 2
    assert actions(engine, world, first) == ["ready_to_ship"]
    assert actions(engine, world, second) == []
    connection = connection_row(engine, world)
    assert connection["pull_cursor"] == cursor
    assert connection["last_synced_at"] is None


# --- 作业的一轮 ---


def test_a_round_pulls_auto_channels_and_due_orders(engine, world):
    platform = platform_of(world)
    connect(engine, world, platform)
    now = db_now(engine)
    set_takeover(engine, world, now - 2 * HOUR)
    pulled, due = new_order_id(), new_order_id()
    platform.set_order(snapshot(world, pulled, now - HOUR, ready_at=now - HOUR))
    add_platform_order(engine, world, due, next_pull_at=DUE)
    # 更新时间早于接管点：按更新时间补拉不到，只能逐单补拉。
    platform.set_order(snapshot(world, due, now - 3 * HOUR, ready_at=now - HOUR))

    PullRunner().run_round(engine, {world.platform: platform}, SECRETS)

    assert actions(engine, world, pulled) == ["ready_to_ship"]
    assert actions(engine, world, due) == ["ready_to_ship"]
    assert connection_row(engine, world)["pull_cursor"] is not None
    assert order_row(engine, world, due)["pull_attempts"] == 1
