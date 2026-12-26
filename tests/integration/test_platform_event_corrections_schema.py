"""收件箱的改正事件列 platform_events.corrects_event_row_id 与它的约束在真 MySQL 上生效
（契约 5.10 存放，第 14 节第 176 条，Q-104；第 10 节第 1 条）。

只验表结构与约束；被指向的行属于同一订单、动作相同、result 为 attention 由服务判，不在这里。
demo 库用 conftest 的 db 夹具；迁移往返照 test_demo_reset_schema 的先例在 production 库上做。
"""

from sqlalchemy import Connection, Engine, select
from sqlalchemy.sql.expression import Executable

from alembic import command
from app.domain.environment import PRODUCTION
from app.models.platform import PlatformEvent
from tests.integration.conftest import assert_rejected_by, new_id
from tests.integration.platform_fixtures import purge_tenant
from tests.integration.test_demo_reset_schema import (
    Shop,
    alembic_version,
    head_revision,
    migrate_production,
)
from tests.integration.test_platform_channels_schema import columns, unique_constraints
from tests.integration.test_platform_schema import add_platform_shop, event_insert, manual

COLUMN = "corrects_event_row_id"
ROW_UNIQUE = "uq_platform_events_tenant_id_event_row_id"
CORRECTION_UNIQUE = "uq_platform_events_tenant_id_corrects_event_row_id"
CORRECTION_FK = "fk_platform_events_tenant_id_platform_events"
MANUAL_ONLY_CHECK = "ck_platform_events_correction_manual"
NOT_SELF_CHECK = "ck_platform_events_correction_not_self"


def add_event(db: Connection, shop: Shop, **overrides: object) -> str:
    event_row_id = new_id("pev")
    db.execute(event_insert(shop, event_row_id=event_row_id, **overrides))
    return event_row_id


def correction_insert(shop: Shop, corrects: str, **overrides: object) -> Executable:
    """一条人工登记的改正事件，指向 corrects 那个收件箱行。"""
    return event_insert(shop, **manual(corrects_event_row_id=corrects, **overrides))


def corrects_of(db: Connection, event_row_id: str) -> str | None:
    return db.execute(
        select(PlatformEvent.corrects_event_row_id).where(
            PlatformEvent.event_row_id == event_row_id
        )
    ).scalar_one()


def test_events_without_a_correction_leave_it_empty(db: Connection):
    shop = add_platform_shop(db)
    auto = add_event(db, shop)
    by_hand = add_event(db, shop, **manual())
    assert corrects_of(db, auto) is None
    assert corrects_of(db, by_hand) is None


def test_a_manual_event_may_correct_another_event_of_the_same_tenant(db: Connection):
    shop = add_platform_shop(db)
    target = add_event(db, shop)
    correction = new_id("pev")
    db.execute(correction_insert(shop, target, event_row_id=correction))
    assert corrects_of(db, correction) == target
    # 没改正别的行的事件互不相撞（MySQL 唯一索引允许多个 NULL）。
    add_event(db, shop, **manual())
    add_event(db, shop, **manual())


def test_an_event_is_corrected_at_most_once(db: Connection):
    shop = add_platform_shop(db)
    target = add_event(db, shop)
    db.execute(correction_insert(shop, target))
    assert_rejected_by(db, correction_insert(shop, target), CORRECTION_UNIQUE)


def test_the_corrected_event_must_exist(db: Connection):
    shop = add_platform_shop(db)
    assert_rejected_by(db, correction_insert(shop, new_id("pev")), CORRECTION_FK)


def test_the_corrected_event_must_belong_to_the_same_tenant(db: Connection):
    shop, other = add_platform_shop(db), add_platform_shop(db)
    target = add_event(db, other)
    assert_rejected_by(db, correction_insert(shop, target), CORRECTION_FK)


def test_only_manual_events_may_correct(db: Connection):
    shop = add_platform_shop(db)
    target = add_event(db, shop)
    for source in ("webhook", "pull"):
        assert_rejected_by(
            db,
            event_insert(shop, source=source, corrects_event_row_id=target),
            MANUAL_ONLY_CHECK,
        )


def test_an_event_does_not_correct_itself(db: Connection):
    shop = add_platform_shop(db)
    event_row_id = new_id("pev")
    assert_rejected_by(
        db, correction_insert(shop, event_row_id, event_row_id=event_row_id), NOT_SELF_CHECK
    )


def test_event_row_ids_are_unique_per_tenant_for_the_composite_foreign_key(db: Connection):
    # event_row_id 本是主键，重复的 event_row_id 先被主键拒绝，所以只核对约束在。
    uniques = unique_constraints(db, "platform_events")
    assert uniques[ROW_UNIQUE] == ["tenant_id", "event_row_id"]
    assert uniques[CORRECTION_UNIQUE] == ["tenant_id", COLUMN]


# production 库上的迁移往返


def test_downgrade_to_0019_drops_the_column_and_upgrade_leaves_existing_events_empty(
    production_engine: Engine,
):
    migrate_production(command.downgrade, "0019", PRODUCTION)
    tenant_ids: list[str] = []
    try:
        try:
            assert alembic_version(production_engine) == "0019"
            assert COLUMN not in columns(production_engine, "platform_events")
            with production_engine.connect() as conn:
                uniques = unique_constraints(conn, "platform_events")
            assert ROW_UNIQUE not in uniques and CORRECTION_UNIQUE not in uniques
            # 0019 上已有的一个收件箱行。
            with production_engine.begin() as conn:
                shop = add_platform_shop(conn)
                tenant_ids.append(shop.tenant_id)
                event_row_id = add_event(conn, shop)
        finally:
            migrate_production(command.upgrade, "head", PRODUCTION)
        assert alembic_version(production_engine) == head_revision()
        with production_engine.connect() as conn:
            assert corrects_of(conn, event_row_id) is None
            uniques = unique_constraints(conn, "platform_events")
        assert uniques[ROW_UNIQUE] == ["tenant_id", "event_row_id"]
        assert uniques[CORRECTION_UNIQUE] == ["tenant_id", COLUMN]
    finally:
        for tenant_id in tenant_ids:
            purge_tenant(production_engine, tenant_id)
