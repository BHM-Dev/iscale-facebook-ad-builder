"""auto_pause_rules.last_check_note: why the last check skipped the rule

Revision ID: i0d1e2f3a4b5
Revises: h9c0d1e2f3a4
Create Date: 2026-12-22
"""
from alembic import op

revision = 'i0d1e2f3a4b5'
down_revision = 'h9c0d1e2f3a4'
branch_labels = None
depends_on = None


def upgrade() -> None:
    op.execute("ALTER TABLE auto_pause_rules ADD COLUMN IF NOT EXISTS last_check_note VARCHAR")


def downgrade() -> None:
    op.execute("ALTER TABLE auto_pause_rules DROP COLUMN IF EXISTS last_check_note")
