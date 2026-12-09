"""严重告警推送到 Telegram（app/services/platform_alerts.py 的 notify_round 与
app/services/telegram.py；docs/PLATFORM_CHANNELS.md 第 8、9 节，契约 0.22 §3.2）。

推送的测试在真 MySQL 上跑，发送者用替身。告警直接插行，created_at 默认取很早的固定时间：
一轮按 created_at 升序取，这样本测试的告警排在库里别的未确认告警前面。
发送相关的时间用 UPDATE 相对数据库时间调早。
每个测试建自己的租户，结束时在 finally 里 purge_tenant。
TelegramSender 的测试不连库，把模块里的 urlopen 换成本地替身。
"""

import io
import json
import logging
from collections.abc import Callable, Iterator
from datetime import datetime, timedelta
from email.message import Message
from urllib.error import HTTPError, URLError
from urllib.parse import parse_qs
from uuid import uuid4

import pytest
from sqlalchemy import Engine, insert, select, text, update

from app.domain.ids import new_id
from app.models.platform_ops import PlatformAlert
from app.services import telegram
from app.services.platform_alerts import notify_round
from app.services.platform_config import UNCONFIGURED, PlatformSecrets
from app.services.telegram import TelegramError, TelegramSender, build_sender
from tests.integration.platform_fixtures import (
    PlatformWorld,
    add_platform_order,
    add_sku,
    create_world,
    purge_tenant,
)

PREFIX = "Core 平台告警"
PUBLISH_FAILED = "publish_failed"
BASE = datetime(2001, 1, 1, 8, 0)
TOKEN = "123456789:AAH-telegram_bot-token"
CHAT_ID = "-100123"
URL = f"https://api.telegram.org/bot{TOKEN}/sendMessage"
ALERTS_LOGGER = "app.api.platform_alerts"
TELEGRAM_LOGGER = "app.api.telegram"
SEND_COLUMNS = ("first_sent_at", "last_notified_at", "notify_count")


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


class Recorder:
    """发送者的替身：记下每次调用的正文；fail 为真时调用抛 RuntimeError。"""

    def __init__(self, fail: bool = False) -> None:
        self.fail = fail
        self.attempts: list[str] = []

    def send(self, text: str) -> None:
        self.attempts.append(text)
        if self.fail:
            raise RuntimeError(f"cannot reach {URL}")

    @property
    def ids(self) -> list[str]:
        """每次调用（含失败的）正文里的 alert_id，按调用的先后。"""
        return [alert_id_of(message) for message in self.attempts]


def alert_id_of(message: str) -> str:
    last = message.splitlines()[-1]
    return last.removeprefix("alert_id: ") if last.startswith("alert_id: ") else ""


def ago(seconds: int):
    return text(f"CURRENT_TIMESTAMP(6) - INTERVAL {seconds} SECOND")


def add_alert(
    engine: Engine,
    world: PlatformWorld,
    *,
    alert_id: str | None = None,
    kind: str = PUBLISH_FAILED,
    created_at=BASE,
    **values,
) -> str:
    """直接插一条告警，提交；返回 alert_id。created_at 可以是 SQL 表达式。"""
    alert_id = alert_id or new_id("alr")
    with engine.begin() as db:
        db.execute(
            insert(PlatformAlert).values(
                alert_id=alert_id,
                tenant_id=world.tenant_id,
                kind=kind,
                created_at=created_at,
                **values,
            )
        )
    return alert_id


def set_alert(engine: Engine, alert_id: str, **values) -> None:
    with engine.begin() as db:
        db.execute(update(PlatformAlert).where(PlatformAlert.alert_id == alert_id).values(**values))


def alert_row(engine: Engine, alert_id: str) -> dict:
    with engine.connect() as db:
        return dict(
            db.execute(select(PlatformAlert.__table__).where(PlatformAlert.alert_id == alert_id))
            .mappings()
            .one()
        )


def sent_before(engine: Engine, alert_id: str, seconds: int, *, first_seconds: int | None = None):
    """把这条告警直接改成已发出：上次提醒在 seconds 秒前，首次发出在 first_seconds 秒前。"""
    set_alert(
        engine,
        alert_id,
        first_sent_at=ago(seconds if first_seconds is None else first_seconds),
        last_notified_at=ago(seconds),
        notify_count=1,
    )


def warnings_of(caplog: pytest.LogCaptureFixture, logger: str) -> list[logging.LogRecord]:
    return [r for r in caplog.records if r.name == logger and r.levelno == logging.WARNING]


# --- 首次发出与 15 分钟重复 ---


def test_a_new_alert_is_sent_and_repeated_after_15_minutes(engine, world):
    alert_id = add_alert(engine, world)
    sender = Recorder()
    notify_round(engine, sender)
    assert alert_id in sender.ids
    first = alert_row(engine, alert_id)
    assert first["first_sent_at"] is not None
    assert first["last_notified_at"] == first["first_sent_at"]
    assert first["notify_count"] == 1
    assert first["escalated_at"] is None

    # 15 分钟内不再发。
    sender = Recorder()
    notify_round(engine, sender)
    set_alert(engine, alert_id, last_notified_at=ago(14 * 60))
    notify_round(engine, sender)
    assert alert_id not in sender.ids
    assert alert_row(engine, alert_id)["notify_count"] == 1

    # 满 15 分钟再发；首次发出的时间不变。
    set_alert(engine, alert_id, last_notified_at=ago(15 * 60 + 1))
    before = alert_row(engine, alert_id)["last_notified_at"]
    notify_round(engine, sender)
    assert sender.ids.count(alert_id) == 1
    second = alert_row(engine, alert_id)
    assert second["notify_count"] == 2
    assert second["first_sent_at"] == first["first_sent_at"]
    assert second["last_notified_at"] > before


def test_an_acknowledged_alert_is_not_sent(engine, world):
    alert_id = add_alert(
        engine, world, acked_credential_id=world.system_credential_id, acked_at=BASE
    )
    before = alert_row(engine, alert_id)
    sender = Recorder()
    notify_round(engine, sender)
    assert alert_id not in sender.ids
    assert alert_row(engine, alert_id) == before


def test_a_failed_send_changes_nothing_and_stops_the_round(engine, world):
    first = add_alert(engine, world, created_at=BASE)
    second = add_alert(engine, world, created_at=BASE + timedelta(seconds=1))
    for alert_id in (first, second):
        sent_before(engine, alert_id, 20 * 60)
    before = {alert_id: alert_row(engine, alert_id) for alert_id in (first, second)}

    failing = Recorder(fail=True)
    notify_round(engine, failing)
    assert failing.ids == [first]
    assert {alert_id: alert_row(engine, alert_id) for alert_id in (first, second)} == before

    # 下一轮再发。
    sender = Recorder()
    notify_round(engine, sender)
    assert sender.ids[:2] == [first, second]
    for alert_id in (first, second):
        row = alert_row(engine, alert_id)
        assert row["notify_count"] == 2
        assert row["first_sent_at"] == before[alert_id]["first_sent_at"]


def test_a_round_sends_at_most_20_in_created_at_then_alert_id_order(engine, world):
    tag = uuid4().hex[:12].upper()
    alert_ids = [f"alr_{tag}{index:02d}" for index in range(21)]
    # 两条一组同一个 created_at，组内按 alert_id；倒着插。
    for index in reversed(range(21)):
        created_at = BASE + timedelta(seconds=index // 2)
        add_alert(engine, world, alert_id=alert_ids[index], created_at=created_at)

    sender = Recorder()
    notify_round(engine, sender)
    assert sender.ids == alert_ids[:20]
    assert alert_row(engine, alert_ids[20])["notify_count"] == 0

    sender = Recorder()
    notify_round(engine, sender)
    assert sender.ids[0] == alert_ids[20]
    assert alert_row(engine, alert_ids[20])["notify_count"] == 1


# --- 超时待办 ---


def test_an_alert_sent_an_hour_ago_is_escalated_and_still_repeated(engine, world):
    due = add_alert(engine, world, created_at=BASE)
    sent_before(engine, due, 61 * 60)
    young = add_alert(engine, world, created_at=BASE + timedelta(seconds=1))
    sent_before(engine, young, 16 * 60, first_seconds=59 * 60)

    sender = Recorder()
    notify_round(engine, sender)
    assert sender.ids[:2] == [due, young]
    escalated = alert_row(engine, due)
    assert escalated["escalated_at"] is not None
    assert escalated["notify_count"] == 2
    assert alert_row(engine, young)["escalated_at"] is None

    # 之后照常每 15 分钟提醒，正文标明已超时；escalated_at 不再改。
    sender = Recorder()
    notify_round(engine, sender)
    assert due not in sender.ids
    set_alert(engine, due, last_notified_at=ago(15 * 60 + 1))
    notify_round(engine, sender)
    assert sender.ids.count(due) == 1
    message = next(m for m in sender.attempts if alert_id_of(m) == due)
    assert "escalated: yes" in message.splitlines()
    row = alert_row(engine, due)
    assert row["notify_count"] == 3
    assert row["escalated_at"] == escalated["escalated_at"]


def test_without_a_sender_only_escalation_runs(engine, world, caplog):
    caplog.set_level(logging.INFO)
    old = add_alert(engine, world, created_at=ago(61 * 60))
    recent = add_alert(engine, world, created_at=ago(59 * 60))
    sent = add_alert(engine, world, created_at=BASE)
    sent_before(engine, sent, 61 * 60)
    before = {alert_id: alert_row(engine, alert_id) for alert_id in (old, recent, sent)}

    notify_round(engine, None)

    assert len(warnings_of(caplog, ALERTS_LOGGER)) == 1
    after = {alert_id: alert_row(engine, alert_id) for alert_id in (old, recent, sent)}
    for alert_id in (old, recent, sent):
        for column in SEND_COLUMNS:
            assert after[alert_id][column] == before[alert_id][column]
    assert after[old]["escalated_at"] is not None
    assert after[sent]["escalated_at"] is not None
    assert after[recent]["escalated_at"] is None
    assert after[old]["first_sent_at"] is None


# --- 正文 ---


def test_the_message_names_the_alert_and_its_objects(engine, world):
    sku_id = add_sku(engine, world.tenant_id)
    order_id = f"2611{uuid4().hex[:10].upper()}"
    row_id = add_platform_order(engine, world, order_id)
    detail = {"quantity": 3, "error_code": "E_STOCK", "listing_id": "lst_1"}
    full = add_alert(
        engine,
        world,
        channel_id=world.channel_id,
        sku_id=sku_id,
        platform_order_row_id=row_id,
        detail=detail,
    )
    bare = add_alert(
        engine, world, kind="invariant_violation", created_at=BASE + timedelta(seconds=1)
    )

    sender = Recorder()
    notify_round(engine, sender)
    messages = {alert_id_of(m): m for m in sender.attempts}
    assert messages[full].splitlines() == [
        PREFIX,
        "kind: publish_failed",
        f"channel: {world.platform} {world.channel_id}",
        f"sku_id: {sku_id}",
        f"order_ref: {order_id}",
        'detail: {"error_code":"E_STOCK","listing_id":"lst_1","quantity":3}',
        "escalated: no",
        f"alert_id: {full}",
    ]
    assert world.platform_shop_id not in messages[full]
    assert messages[bare].splitlines() == [
        PREFIX,
        "kind: invariant_violation",
        "channel: - -",
        "sku_id: -",
        "order_ref: -",
        "detail: -",
        "escalated: no",
        f"alert_id: {bare}",
    ]


def test_a_long_message_is_truncated_to_1000_characters(engine, world):
    detail = {"listing_ids": [f"lst_{index:04d}" for index in range(200)]}
    alert_id = add_alert(engine, world, channel_id=world.channel_id, detail=detail)

    sender = Recorder()
    notify_round(engine, sender)
    message = next(m for m in sender.attempts if world.channel_id in m)
    assert len(message) == 1000
    assert message.splitlines()[0] == PREFIX
    assert message.endswith("…")
    assert alert_row(engine, alert_id)["notify_count"] == 1


# --- TelegramSender ---


class FakeResponse:
    def __init__(self, status: int, body: bytes) -> None:
        self.status = status
        self.body = body

    def __enter__(self) -> "FakeResponse":
        return self

    def __exit__(self, *exc_info) -> None:
        return None

    def read(self, size: int = -1) -> bytes:
        return self.body


def replace_urlopen(monkeypatch, outcome) -> list:
    """把 telegram 模块的 urlopen 换成替身：outcome 是异常就抛，否则返回它；返回记下的调用。"""
    calls: list = []

    def fake(request, timeout):
        calls.append((request, timeout))
        if isinstance(outcome, BaseException):
            raise outcome
        return outcome

    monkeypatch.setattr(telegram, "urlopen", fake)
    return calls


def test_telegram_sender_posts_a_form_to_send_message(monkeypatch, caplog):
    caplog.set_level(logging.INFO)
    calls = replace_urlopen(monkeypatch, FakeResponse(200, b'{"ok":true,"result":{}}'))
    TelegramSender(TOKEN, CHAT_ID).send(f"{PREFIX}\nkind: auth_failed")
    [(request, timeout)] = calls
    assert request.full_url == URL
    assert request.get_method() == "POST"
    assert timeout == 10
    form = parse_qs(request.data.decode("utf-8"))
    assert form == {"chat_id": [CHAT_ID], "text": [f"{PREFIX}\nkind: auth_failed"]}
    assert TOKEN not in caplog.text


def _http_error() -> HTTPError:
    body = json.dumps({"ok": False, "description": f"Unauthorized {TOKEN}"}).encode()
    return HTTPError(URL, 401, f"Unauthorized {URL}", Message(), io.BytesIO(body))


@pytest.mark.parametrize(
    ("outcome", "expected"),
    [
        (_http_error, "HTTPError status=401"),
        (lambda: URLError(f"cannot reach {URL}"), "URLError status=no-status"),
        (lambda: TimeoutError(f"timed out {URL}"), "TimeoutError status=no-status"),
        (
            lambda: FakeResponse(200, f'{{"ok":false,"description":"{TOKEN}"}}'.encode()),
            "NotOk status=200",
        ),
        (lambda: FakeResponse(200, f"<html>{URL}</html>".encode()), "JSONDecodeError status=200"),
        (lambda: FakeResponse(202, b'{"ok":true}'), "UnexpectedStatus status=202"),
    ],
)
def test_telegram_sender_failures_carry_no_token_or_address(monkeypatch, caplog, outcome, expected):
    caplog.set_level(logging.INFO)
    replace_urlopen(monkeypatch, outcome())
    with pytest.raises(TelegramError) as caught:
        TelegramSender(TOKEN, CHAT_ID).send(PREFIX)
    error = caught.value
    assert str(error) == expected
    assert error.__cause__ is None and error.__context__ is None
    for shown in (str(error), repr(error), caplog.text):
        assert TOKEN not in shown
        assert "api.telegram.org" not in shown
    assert [r.getMessage() for r in warnings_of(caplog, TELEGRAM_LOGGER)] == [
        f"telegram send failed: {expected}"
    ]


def test_a_failing_telegram_sender_leaves_no_token_in_the_round_log(
    engine, world, monkeypatch, caplog
):
    caplog.set_level(logging.INFO)
    alert_id = add_alert(engine, world)
    before = alert_row(engine, alert_id)
    calls = replace_urlopen(monkeypatch, _http_error())
    notify_round(engine, TelegramSender(TOKEN, CHAT_ID))
    assert len(calls) == 1
    assert TOKEN not in caplog.text
    assert "api.telegram.org" not in caplog.text
    after = alert_row(engine, alert_id)
    assert {c: after[c] for c in SEND_COLUMNS} == {c: before[c] for c in SEND_COLUMNS}


def test_build_sender_needs_both_the_token_and_the_chat_id():
    sender = build_sender(PlatformSecrets(telegram_token=TOKEN, telegram_chat_id=CHAT_ID))
    assert isinstance(sender, TelegramSender)
    assert sender.chat_id == CHAT_ID
    assert TOKEN not in repr(sender)
    assert build_sender(UNCONFIGURED) is None
    assert build_sender(PlatformSecrets(token_key=bytes(32))) is None
    assert build_sender(PlatformSecrets(telegram_token=TOKEN)) is None
    assert build_sender(PlatformSecrets(telegram_chat_id=CHAT_ID)) is None
