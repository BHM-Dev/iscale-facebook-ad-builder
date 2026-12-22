"""auto-pause rules: lookback window + decimal thresholds

Revision ID: h9c0d1e2f3a4
Revises: g8b9c0d1e2f3
Create Date: 2026-12-22

- auto_pause_rules.lookback (nullable): which Meta insights window a rule is judged on
  ('today' | 'last_3d' | 'last_7d'). NULL = last_7d, so every existing rule is unchanged.
- auto_pause_rules.threshold: integer -> double precision, so ROAS 1.5 / CTR 0.5 can be set.
- auto_pause_rule_logs.threshold: integer -> numeric(10,2), to record those values exactly.
Widening integer to a decimal type is lossless; running it twice is harmless.
"""
from alembic import op


revision = 'h9c0d1e2f3a4'
down_revision = 'g8b9c0d1e2f3'
branch_labels = None
depends_on = None


def upgrade() -> None:
    op.execute("ALTER TABLE auto_pause_rules ADD COLUMN IF NOT EXISTS lookback VARCHAR")
    op.execute(
        "ALTER TABLE auto_pause_rules ALTER COLUMN threshold TYPE double precision "
        "USING threshold::double precision"
    )
    op.execute(
        "ALTER TABLE auto_pause_rule_logs ALTER COLUMN threshold TYPE numeric(10,2) "
        "USING threshold::numeric(10,2)"
    )


def downgrade() -> None:
    # Rounds any decimal thresholds back to whole numbers.
    op.execute(
        "ALTER TABLE auto_pause_rule_logs ALTER COLUMN threshold TYPE integer "
        "USING round(threshold)::integer"
    )
    op.execute(
        "ALTER TABLE auto_pause_rules ALTER COLUMN threshold TYPE integer "
        "USING round(threshold)::integer"
    )
    op.execute("ALTER TABLE auto_pause_rules DROP COLUMN IF EXISTS lookback")
