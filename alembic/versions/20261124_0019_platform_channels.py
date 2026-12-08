"""platform_channels: platform OAuth states, platform inventory publishes and the takeover point of
platform connections

Revision ID: 0019
Revises: 0018
Create Date: 2026-11-24

契约 3.2 的 platform_oauth_states、platform_publishes 两行（0.22），
PLATFORM_CHANNELS 第 2、4 节与 6.2 第 5 条。建这两张表；
sku_listings 加唯一约束 (tenant_id, listing_id)，
作 platform_publishes 指向平台商品的复合外键的引用目标（listing_id 本是主键，已有的行都满足）；
platform_connections 加契约列表里没写的 takeover_at（可空，已有的行为空）。
两种实例的库都一样，不按 core_instance 区分实例。
"""

from __future__ import annotations

from collections.abc import Sequence

import sqlalchemy as sa
from sqlalchemy.dialects import mysql

from alembic import op

revision: str = "0019"
down_revision: str | None = "0018"
branch_labels: str | Sequence[str] | None = None
depends_on: str | Sequence[str] | None = None

# 与 app/models/platform_ops.py 相同的列约定（契约 2.2）。
ID = sa.String(32, collation="utf8mb4_bin")
STATUS = sa.String(16, collation="utf8mb4_bin")
CODE32 = sa.String(32, collation="utf8mb4_bin")
CODE64 = sa.String(64, collation="utf8mb4_bin")
STATE_HASH = sa.CHAR(64, collation="utf8mb4_bin")
TIMESTAMP = mysql.DATETIME(fsp=6)
TABLE_OPTIONS = {"mysql_charset": "utf8mb4", "mysql_collate": "utf8mb4_0900_ai_ci"}

PLATFORMS = ("shopee", "tiktok_shop")
PUBLISH_KINDS = ("publish", "readback")
RESULTS_BY_KIND = {
    "publish": ("confirmed", "failed", "unknown", "unsupported", "platform_controlled"),
    "readback": ("matched", "mismatched", "failed"),
}
QUANTITY_RANGE = "BETWEEN 0 AND 1000000"
LISTING_UNIQUE = "uq_sku_listings_tenant_id_listing_id"


def _in(column: str, values: Sequence[str]) -> str:
    allowed = ", ".join(f"'{value}'" for value in values)
    return f"{column} IN ({allowed})"


def _check(table: str, name: str, condition: str) -> sa.CheckConstraint:
    return sa.CheckConstraint(condition, name=op.f(f"ck_{table}_{name}"))


def _channel_fk(table: str) -> sa.ForeignKeyConstraint:
    return sa.ForeignKeyConstraint(
        ["tenant_id", "channel_id"],
        ["sales_channels.tenant_id", "sales_channels.channel_id"],
        name=op.f(f"fk_{table}_tenant_id_sales_channels"),
    )


def _result_by_kind() -> str:
    # kind 为未知值时不拦，只由 kind 那条拒绝。
    return " AND ".join(
        f"(kind <> '{kind}' OR {_in('result', results)})"
        for kind, results in RESULTS_BY_KIND.items()
    )


def upgrade() -> None:
    op.add_column("platform_connections", sa.Column("takeover_at", TIMESTAMP, nullable=True))
    op.create_table(
        "platform_oauth_states",
        sa.Column("oauth_state_id", ID, nullable=False),
        sa.Column("state_hash", STATE_HASH, nullable=False),
        sa.Column("tenant_id", ID, nullable=False),
        sa.Column("channel_id", ID, nullable=False),
        sa.Column("platform", CODE32, nullable=False),
        sa.Column("credential_id", ID, nullable=False),
        sa.Column("admin_session_id", ID, nullable=False),
        sa.Column("created_at", TIMESTAMP, nullable=False),
        sa.Column("expires_at", TIMESTAMP, nullable=False),
        sa.Column("used_at", TIMESTAMP, nullable=True),
        sa.PrimaryKeyConstraint("oauth_state_id", name=op.f("pk_platform_oauth_states")),
        _channel_fk("platform_oauth_states"),
        sa.ForeignKeyConstraint(
            ["tenant_id", "credential_id"],
            ["credentials.tenant_id", "credentials.credential_id"],
            name=op.f("fk_platform_oauth_states_tenant_id_credentials"),
        ),
        sa.UniqueConstraint("state_hash", name=op.f("uq_platform_oauth_states_state_hash")),
        _check(
            "platform_oauth_states",
            "state_hash",
            "REGEXP_LIKE(state_hash, '^[0-9a-f]{64}$', 'c')",
        ),
        _check("platform_oauth_states", "platform", _in("platform", PLATFORMS)),
        _check("platform_oauth_states", "expires_after_created", "expires_at > created_at"),
        **TABLE_OPTIONS,
    )
    op.create_index(
        op.f("ix_platform_oauth_states_expires_at"),
        "platform_oauth_states",
        ["expires_at"],
        unique=False,
    )
    # 先有引用目标，才能建指向它的复合外键。
    op.create_unique_constraint(op.f(LISTING_UNIQUE), "sku_listings", ["tenant_id", "listing_id"])
    op.create_table(
        "platform_publishes",
        sa.Column("publish_id", ID, nullable=False),
        sa.Column("tenant_id", ID, nullable=False),
        sa.Column("channel_id", ID, nullable=False),
        sa.Column("sku_id", ID, nullable=False),
        sa.Column("listing_id", ID, nullable=False),
        sa.Column("kind", STATUS, nullable=False),
        sa.Column("target_quantity", sa.Integer(), nullable=False),
        sa.Column("platform_quantity", sa.Integer(), nullable=True),
        sa.Column("result", CODE32, nullable=False),
        sa.Column("error_code", CODE64, nullable=True),
        sa.Column("created_at", TIMESTAMP, nullable=False),
        sa.PrimaryKeyConstraint("publish_id", name=op.f("pk_platform_publishes")),
        _channel_fk("platform_publishes"),
        sa.ForeignKeyConstraint(
            ["tenant_id", "sku_id"],
            ["skus.tenant_id", "skus.sku_id"],
            name=op.f("fk_platform_publishes_tenant_id_skus"),
        ),
        sa.ForeignKeyConstraint(
            ["tenant_id", "listing_id"],
            ["sku_listings.tenant_id", "sku_listings.listing_id"],
            name=op.f("fk_platform_publishes_tenant_id_sku_listings"),
        ),
        _check("platform_publishes", "kind", _in("kind", PUBLISH_KINDS)),
        _check("platform_publishes", "result_by_kind", _result_by_kind()),
        _check("platform_publishes", "target_quantity", f"target_quantity {QUANTITY_RANGE}"),
        _check("platform_publishes", "platform_quantity", f"platform_quantity {QUANTITY_RANGE}"),
        **TABLE_OPTIONS,
    )
    op.create_index(
        op.f("ix_platform_publishes_sku_created_at"),
        "platform_publishes",
        ["tenant_id", "channel_id", "sku_id", "created_at", "publish_id"],
        unique=False,
    )


def downgrade() -> None:
    # 先删引用别表的；索引随表一并删掉。唯一约束要在指向它的外键删掉之后才能删。
    op.drop_table("platform_publishes")
    op.drop_constraint(op.f(LISTING_UNIQUE), "sku_listings", type_="unique")
    op.drop_table("platform_oauth_states")
    op.drop_column("platform_connections", "takeover_at")
