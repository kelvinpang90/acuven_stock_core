"""平台授权 state 与平台库存发布两张表、sku_listings 的 (tenant_id, listing_id) 唯一约束与
platform_connections.takeover_at 在真 MySQL 上生效（契约 3.2，PLATFORM_CHANNELS 第 2、4 节与
6.2 第 5 条；第 10 节第 1 条）。

只验表结构与约束，读写这两张表的服务在各自的任务里。demo 库用 conftest 的 db 夹具；
迁移往返照 test_demo_reset_schema 的先例在 production 库上做。
"""

import hashlib
from datetime import datetime, timedelta
from uuid import uuid4

from sqlalchemy import Connection, Engine, insert, inspect, select
from sqlalchemy.sql.expression import Executable

from alembic import command
from app.domain.channels import PLATFORMS
from app.domain.environment import PRODUCTION
from app.models.platform_ops import (
    PUBLISH,
    PUBLISH_RESULTS,
    READBACK,
    READBACK_RESULTS,
    RESULTS_BY_KIND,
    PlatformConnection,
    PlatformOAuthState,
    PlatformPublish,
)
from tests.integration.conftest import (
    add_pool,
    add_sku,
    add_tenant,
    assert_rejected_by,
    channel_insert,
    new_id,
)
from tests.integration.test_demo_reset_schema import (
    Shop,
    alembic_version,
    has_table,
    head_revision,
    migrate_production,
)
from tests.integration.test_platform_ops_schema import (
    PLATFORM_CHANNEL,
    connection_insert,
    connection_row,
    indexes,
    remove_tenants,
)
from tests.integration.test_platform_schema import add_platform_shop, listing_insert

AT = datetime(2026, 11, 24, 8, 0)
EXPIRES = AT + timedelta(minutes=10)
NEW_TABLES = ("platform_oauth_states", "platform_publishes")
LISTING_UNIQUE = "uq_sku_listings_tenant_id_listing_id"


def columns(engine: Engine, table: str) -> set[str]:
    return {column["name"] for column in inspect(engine).get_columns(table)}


def unique_constraints(db: Connection, table: str) -> dict[str, list[str]]:
    return {
        unique["name"]: unique["column_names"]
        for unique in inspect(db).get_unique_constraints(table)
    }


# platform_connections.takeover_at


def test_new_connection_has_no_takeover_point(db: Connection):
    shop = add_platform_shop(db)
    db.execute(connection_insert(shop))
    assert connection_row(db, shop).takeover_at is None


def test_connection_stores_a_takeover_point(db: Connection):
    shop = add_platform_shop(db)
    takeover_at = AT + timedelta(microseconds=123456)
    db.execute(connection_insert(shop, mode="auto", takeover_at=takeover_at))
    assert connection_row(db, shop).takeover_at == takeover_at


# platform_oauth_states

STATE_CHANNEL_FK = "fk_platform_oauth_states_tenant_id_sales_channels"
STATE_CREDENTIAL_FK = "fk_platform_oauth_states_tenant_id_credentials"


def new_state_hash() -> str:
    return hashlib.sha256(uuid4().bytes).hexdigest()


def state_insert(shop: Shop, **overrides: object) -> Executable:
    """默认是一个 10 分钟后过期、还没用过的 shopee 授权 state。"""
    values = {
        "oauth_state_id": new_id("oas"),
        "state_hash": new_state_hash(),
        "tenant_id": shop.tenant_id,
        "channel_id": shop.channel_id,
        "platform": "shopee",
        "credential_id": shop.credential_id,
        "admin_session_id": "12345",
        "created_at": AT,
        "expires_at": EXPIRES,
    }
    return insert(PlatformOAuthState).values(values | overrides)


def test_state_is_stored_and_used_at_is_empty(db: Connection):
    shop = add_platform_shop(db)
    state_id = new_id("oas")
    db.execute(state_insert(shop, oauth_state_id=state_id))
    row = db.execute(
        select(PlatformOAuthState).where(PlatformOAuthState.oauth_state_id == state_id)
    ).one()
    assert (row.created_at, row.expires_at, row.used_at) == (AT, EXPIRES, None)
    assert row.admin_session_id == "12345"
    db.execute(state_insert(shop, used_at=AT + timedelta(minutes=1)))


def test_oauth_state_id_is_the_primary_key(db: Connection):
    shop = add_platform_shop(db)
    state_id = new_id("oas")
    db.execute(state_insert(shop, oauth_state_id=state_id))
    assert_rejected_by(db, state_insert(shop, oauth_state_id=state_id), "PRIMARY")


def test_state_hash_is_unique_across_tenants(db: Connection):
    shop, other = add_platform_shop(db), add_platform_shop(db)
    state_hash = new_state_hash()
    db.execute(state_insert(shop, state_hash=state_hash))
    for owner in (shop, other):
        assert_rejected_by(
            db,
            state_insert(owner, state_hash=state_hash),
            "uq_platform_oauth_states_state_hash",
        )


def test_state_hash_must_be_64_lowercase_hex_characters(db: Connection):
    shop = add_platform_shop(db)
    lower = new_state_hash()
    db.execute(state_insert(shop, state_hash="0" * 64))
    for state_hash in (lower.upper(), "A" * 64, "g" * 64, "0" * 63, "", "-" * 64):
        assert_rejected_by(
            db,
            state_insert(shop, state_hash=state_hash),
            "ck_platform_oauth_states_state_hash",
        )


def test_state_platform_must_be_an_exact_known_value(db: Connection):
    shop = add_platform_shop(db)
    for platform in PLATFORMS:
        db.execute(state_insert(shop, platform=platform))
    for platform in ("Shopee", "TIKTOK_SHOP", "lazada", ""):
        assert_rejected_by(
            db, state_insert(shop, platform=platform), "ck_platform_oauth_states_platform"
        )


def test_state_expires_after_it_is_created(db: Connection):
    shop = add_platform_shop(db)
    for expires_at in (AT, AT - timedelta(microseconds=1)):
        assert_rejected_by(
            db,
            state_insert(shop, expires_at=expires_at),
            "ck_platform_oauth_states_expires_after_created",
        )
    db.execute(state_insert(shop, expires_at=AT + timedelta(microseconds=1)))


def test_state_times_and_admin_session_are_required(db: Connection):
    shop = add_platform_shop(db)
    for column in ("created_at", "expires_at", "admin_session_id"):
        assert_rejected_by(
            db, state_insert(shop, **{column: None}), f"Column '{column}' cannot be null"
        )


def test_state_admin_session_has_no_foreign_key(db: Connection):
    # 会话表的清理不该被 state 挡住：任何会话 ID 都可以写。
    shop = add_platform_shop(db)
    db.execute(state_insert(shop, admin_session_id="9" * 32))
    foreign_keys = inspect(db).get_foreign_keys("platform_oauth_states")
    assert all("admin_session_id" not in key["constrained_columns"] for key in foreign_keys)


def test_state_channel_and_credential_must_exist_in_the_same_tenant(db: Connection):
    shop, other = add_platform_shop(db), add_platform_shop(db)
    for channel_id in (new_id("chn"), other.channel_id):
        assert_rejected_by(db, state_insert(shop, channel_id=channel_id), STATE_CHANNEL_FK)
    for credential_id in (new_id("cred"), other.credential_id):
        assert_rejected_by(db, state_insert(shop, credential_id=credential_id), STATE_CREDENTIAL_FK)


def test_states_are_indexed_by_expires_at(db: Connection):
    index = indexes(db, "platform_oauth_states")["ix_platform_oauth_states_expires_at"]
    assert index == ["expires_at"]


# platform_publishes

PUBLISH_CHANNEL_FK = "fk_platform_publishes_tenant_id_sales_channels"
PUBLISH_SKU_FK = "fk_platform_publishes_tenant_id_skus"
PUBLISH_LISTING_FK = "fk_platform_publishes_tenant_id_sku_listings"
RESULT_CHECK = "ck_platform_publishes_result_by_kind"


def add_listing(db: Connection, shop: Shop, sku_id: str) -> str:
    listing_id = new_id("lst")
    db.execute(listing_insert(shop, sku_id, listing_id=listing_id))
    return listing_id


def listed(db: Connection) -> tuple[Shop, str, str]:
    """一个 platform 入口、它所在租户的一个 SKU，以及挂在这个 SKU 下的平台商品。"""
    shop = add_platform_shop(db)
    sku_id = add_sku(db, shop.tenant_id)
    return shop, sku_id, add_listing(db, shop, sku_id)


def publish_insert(shop: Shop, sku_id: str, listing_id: str, /, **overrides: object) -> Executable:
    """默认是一次平台确认了的发布：写给平台 5，平台确认 5。"""
    values = {
        "publish_id": new_id("ppb"),
        "tenant_id": shop.tenant_id,
        "channel_id": shop.channel_id,
        "sku_id": sku_id,
        "listing_id": listing_id,
        "kind": PUBLISH,
        "target_quantity": 5,
        "platform_quantity": 5,
        "result": "confirmed",
        "created_at": AT,
    }
    return insert(PlatformPublish).values(values | overrides)


def test_publish_is_stored_and_optional_columns_may_be_empty(db: Connection):
    shop, sku_id, listing_id = listed(db)
    publish_id = new_id("ppb")
    db.execute(
        publish_insert(
            shop,
            sku_id,
            listing_id,
            publish_id=publish_id,
            result="failed",
            platform_quantity=None,
        )
    )
    row = db.execute(select(PlatformPublish).where(PlatformPublish.publish_id == publish_id)).one()
    assert (row.kind, row.result, row.target_quantity) == (PUBLISH, "failed", 5)
    assert (row.platform_quantity, row.error_code, row.created_at) == (None, None, AT)
    db.execute(publish_insert(shop, sku_id, listing_id, result="failed", error_code="e" * 64))


def test_publish_id_is_the_primary_key(db: Connection):
    shop, sku_id, listing_id = listed(db)
    publish_id = new_id("ppb")
    db.execute(publish_insert(shop, sku_id, listing_id, publish_id=publish_id))
    assert_rejected_by(
        db, publish_insert(shop, sku_id, listing_id, publish_id=publish_id), "PRIMARY"
    )


def test_publish_kind_must_be_an_exact_known_value(db: Connection):
    shop, sku_id, listing_id = listed(db)
    for kind in ("Publish", "READBACK", "read", ""):
        assert_rejected_by(
            db, publish_insert(shop, sku_id, listing_id, kind=kind), "ck_platform_publishes_kind"
        )


def test_every_kind_and_result_combination_is_accepted(db: Connection):
    combinations = [
        (kind, result) for kind, results in RESULTS_BY_KIND.items() for result in results
    ]
    assert len(combinations) == 8
    shop, sku_id, listing_id = listed(db)
    for kind, result in combinations:
        db.execute(publish_insert(shop, sku_id, listing_id, kind=kind, result=result))


def test_results_of_the_other_kind_are_rejected(db: Connection):
    shop, sku_id, listing_id = listed(db)
    crossed = [(PUBLISH, result) for result in READBACK_RESULTS if result not in PUBLISH_RESULTS]
    crossed += [(READBACK, result) for result in PUBLISH_RESULTS if result not in READBACK_RESULTS]
    assert (PUBLISH, "matched") in crossed and (READBACK, "confirmed") in crossed
    for kind, result in crossed:
        assert_rejected_by(
            db, publish_insert(shop, sku_id, listing_id, kind=kind, result=result), RESULT_CHECK
        )
    for kind in RESULTS_BY_KIND:
        for result in ("Confirmed", "MATCHED", "ok", ""):
            assert_rejected_by(
                db,
                publish_insert(shop, sku_id, listing_id, kind=kind, result=result),
                RESULT_CHECK,
            )


def test_target_quantity_is_between_0_and_1000000(db: Connection):
    shop, sku_id, listing_id = listed(db)
    for value in (-1, 1000001):
        assert_rejected_by(
            db,
            publish_insert(shop, sku_id, listing_id, target_quantity=value),
            "ck_platform_publishes_target_quantity",
        )
    for value in (0, 1000000):
        db.execute(publish_insert(shop, sku_id, listing_id, target_quantity=value))


def test_platform_quantity_is_empty_or_between_0_and_1000000(db: Connection):
    shop, sku_id, listing_id = listed(db)
    for value in (-1, 1000001):
        assert_rejected_by(
            db,
            publish_insert(shop, sku_id, listing_id, platform_quantity=value),
            "ck_platform_publishes_platform_quantity",
        )
    for value in (None, 0, 1000000):
        db.execute(publish_insert(shop, sku_id, listing_id, platform_quantity=value))


def test_publish_listing_and_created_at_are_required(db: Connection):
    shop, sku_id, listing_id = listed(db)
    for column in ("listing_id", "created_at", "target_quantity"):
        assert_rejected_by(
            db,
            publish_insert(shop, sku_id, listing_id, **{column: None}),
            f"Column '{column}' cannot be null",
        )


def test_publish_channel_must_exist_in_the_same_tenant(db: Connection):
    (shop, sku_id, listing_id), other = listed(db), add_platform_shop(db)
    for channel_id in (new_id("chn"), other.channel_id):
        assert_rejected_by(
            db,
            publish_insert(shop, sku_id, listing_id, channel_id=channel_id),
            PUBLISH_CHANNEL_FK,
        )


def test_publish_sku_must_exist_in_the_same_tenant(db: Connection):
    (shop, _, listing_id), other = listed(db), add_platform_shop(db)
    for sku_id in (new_id("sku"), add_sku(db, other.tenant_id)):
        assert_rejected_by(db, publish_insert(shop, sku_id, listing_id), PUBLISH_SKU_FK)


def test_publish_listing_must_exist_in_the_same_tenant(db: Connection):
    (shop, sku_id, _), other = listed(db), add_platform_shop(db)
    other_listing = add_listing(db, other, add_sku(db, other.tenant_id))
    for listing_id in (new_id("lst"), other_listing):
        assert_rejected_by(db, publish_insert(shop, sku_id, listing_id), PUBLISH_LISTING_FK)


def test_sku_listings_are_unique_per_tenant_for_composite_foreign_keys(db: Connection):
    # listing_id 本是主键，重复的 listing_id 先被主键拒绝，所以只核对约束在。
    assert unique_constraints(db, "sku_listings")[LISTING_UNIQUE] == ["tenant_id", "listing_id"]


def test_publishes_are_indexed_by_channel_sku_and_time(db: Connection):
    assert indexes(db, "platform_publishes")["ix_platform_publishes_sku_created_at"] == [
        "tenant_id",
        "channel_id",
        "sku_id",
        "created_at",
        "publish_id",
    ]


# production 库上的迁移往返


def test_downgrade_to_0018_drops_the_tables_and_upgrade_leaves_takeover_at_empty(
    production_engine: Engine,
):
    migrate_production(command.downgrade, "0018", PRODUCTION)
    tenant_ids: list[str] = []
    try:
        try:
            assert alembic_version(production_engine) == "0018"
            for table in NEW_TABLES:
                assert not has_table(production_engine, table)
            assert "takeover_at" not in columns(production_engine, "platform_connections")
            with production_engine.connect() as conn:
                assert LISTING_UNIQUE not in unique_constraints(conn, "sku_listings")
            # 0018 上已有的一个 platform 入口与它的连接行。
            with production_engine.begin() as conn:
                tenant_id = add_tenant(conn)
                tenant_ids.append(tenant_id)
                channel_id = new_id("chn")
                conn.execute(
                    channel_insert(
                        tenant_id,
                        add_pool(conn, tenant_id),
                        channel_id=channel_id,
                        platform_shop_id=new_id("shop"),
                        **PLATFORM_CHANNEL,
                    )
                )
                conn.execute(
                    insert(PlatformConnection).values(tenant_id=tenant_id, channel_id=channel_id)
                )
        finally:
            migrate_production(command.upgrade, "head", PRODUCTION)
        assert alembic_version(production_engine) == head_revision()
        for table in NEW_TABLES:
            assert has_table(production_engine, table)
        with production_engine.connect() as conn:
            assert LISTING_UNIQUE in unique_constraints(conn, "sku_listings")
            [connection] = conn.execute(
                select(PlatformConnection).where(PlatformConnection.tenant_id == tenant_id)
            ).all()
        assert connection.channel_id == channel_id
        assert connection.takeover_at is None
    finally:
        remove_tenants(production_engine, tenant_ids)
