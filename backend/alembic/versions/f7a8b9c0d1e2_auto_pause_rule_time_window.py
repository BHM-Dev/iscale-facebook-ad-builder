"""auto_pause_rules: optional time window (hours + weekdays, ad account's timezone)"""
from alembic import op

revision = "f7a8b9c0d1e2"
down_revision = "e6f7a8b9c0d1"
branch_labels = None
depends_on = None


def upgrade():
    # Raw ADD COLUMN IF NOT EXISTS: init_db's create_all may already have added them.
    # All NULL = no window, which is every existing rule's behavior.
    op.execute("ALTER TABLE auto_pause_rules ADD COLUMN IF NOT EXISTS window_start_hour INTEGER")
    op.execute("ALTER TABLE auto_pause_rules ADD COLUMN IF NOT EXISTS window_end_hour INTEGER")
    op.execute("ALTER TABLE auto_pause_rules ADD COLUMN IF NOT EXISTS window_days VARCHAR")


def downgrade():
    for col in ("window_days", "window_end_hour", "window_start_hour"):
        op.execute(f"ALTER TABLE auto_pause_rules DROP COLUMN IF EXISTS {col}")
