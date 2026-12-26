"""platform_event_corrections: inbox rows that correct an earlier inbox row

Revision ID: 0020
Revises: 0019
Create Date: 2026-12-07

契约 5.10 存放里 platform_events 一行与改正事件（0.26，第 14 节第 176 条，Q-104）的表结构部分。
platform_events 加可空的 corrects_event_row_id（已有的行为空）；唯一约束 (tenant_id, event_row_id)
作自引用复合外键的引用目标（event_row_id 本是主键，已有的行都满足）；
唯一约束 (tenant_id, corrects_event_row_id) 让一个事件最多被改正一次；
复合外键让改正事件只能指向同租户的收件箱行（第 10 节第 1 条）；
两条检查约束：只有人工行能带这一列，且不指向自己。
被指向的行属于同一订单、动作相同、result 为 attention 跨行，由服务判。
两种实例的库都一样，不按 core_instance 区分实例。
"""

from __future__ import annotations

from collections.abc import Sequence

import sqlalchemy as sa

from alembic import op

revision: str = "0020"
down_revision: str | None = "0019"
branch_labels: str | Sequence[str] | None = None
depends_on: str | Sequence[str] | None = None

# 与 app/models/platform.py 相同的列约定（契约 2.2）。
ID = sa.String(32, collation="utf8mb4_bin")

TABLE = "platform_events"
COLUMN = "corrects_event_row_id"
ROW_UNIQUE = "uq_platform_events_tenant_id_event_row_id"
CORRECTION_UNIQUE = "uq_platform_events_tenant_id_corrects_event_row_id"
CORRECTION_FK = "fk_platform_events_tenant_id_platform_events"
CHECKS = {
    "ck_platform_events_correction_manual": f"{COLUMN} IS NULL OR source = 'manual'",
    "ck_platform_events_correction_not_self": f"{COLUMN} <> event_row_id",
}


def upgrade() -> None:
    op.add_column(TABLE, sa.Column(COLUMN, ID, nullable=True))
    # 先有引用目标，才能建指向它的复合外键；外键这一侧的索引由第二条唯一约束提供。
    op.create_unique_constraint(op.f(ROW_UNIQUE), TABLE, ["tenant_id", "event_row_id"])
    op.create_unique_constraint(op.f(CORRECTION_UNIQUE), TABLE, ["tenant_id", COLUMN])
    op.create_foreign_key(
        op.f(CORRECTION_FK),
        TABLE,
        TABLE,
        ["tenant_id", COLUMN],
        ["tenant_id", "event_row_id"],
    )
    for name, condition in CHECKS.items():
        op.create_check_constraint(op.f(name), TABLE, condition)


def downgrade() -> None:
    # 唯一约束要在指向它的外键删掉之后才能删；检查约束要在它引用的列删掉之前删。
    op.drop_constraint(op.f(CORRECTION_FK), TABLE, type_="foreignkey")
    op.drop_constraint(op.f(CORRECTION_UNIQUE), TABLE, type_="unique")
    op.drop_constraint(op.f(ROW_UNIQUE), TABLE, type_="unique")
    for name in CHECKS:
        op.drop_constraint(op.f(name), TABLE, type_="check")
    op.drop_column(TABLE, COLUMN)
