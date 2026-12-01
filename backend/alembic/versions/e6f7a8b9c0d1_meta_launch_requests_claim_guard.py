"""meta_launch_requests: attempt token + content fingerprint (duplicate-ad guard)"""
from alembic import op

revision = "e6f7a8b9c0d1"
down_revision = "d5e6f7a8b9c0"
branch_labels = None
depends_on = None


def upgrade():
    # Raw ADD COLUMN IF NOT EXISTS: init_db's create_all may already have added them.
    op.execute("ALTER TABLE meta_launch_requests ADD COLUMN IF NOT EXISTS attempt_token VARCHAR")
    op.execute("ALTER TABLE meta_launch_requests ADD COLUMN IF NOT EXISTS adset_id VARCHAR")
    op.execute("ALTER TABLE meta_launch_requests ADD COLUMN IF NOT EXISTS fingerprint VARCHAR")
    op.execute("ALTER TABLE meta_launch_requests ADD COLUMN IF NOT EXISTS user_id VARCHAR")
    op.execute("ALTER TABLE meta_launch_requests ADD COLUMN IF NOT EXISTS started_at TIMESTAMPTZ")
    op.execute(
        "CREATE INDEX IF NOT EXISTS ix_meta_launch_requests_adset_fingerprint "
        "ON meta_launch_requests (adset_id, fingerprint)"
    )


def downgrade():
    op.execute("DROP INDEX IF EXISTS ix_meta_launch_requests_adset_fingerprint")
    for col in ("started_at", "user_id", "fingerprint", "adset_id", "attempt_token"):
        op.execute(f"ALTER TABLE meta_launch_requests DROP COLUMN IF EXISTS {col}")
