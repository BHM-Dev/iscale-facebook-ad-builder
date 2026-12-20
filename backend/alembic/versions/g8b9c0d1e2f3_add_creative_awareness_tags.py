"""add creative awareness tags

Revision ID: g8b9c0d1e2f3
Revises: f7a8b9c0d1e2
Create Date: 2026-12-20

One row per (ad account, creative concept) holding the awareness level a person assigned in the
Winners view. Nothing here is inferred: no row means untagged.
"""
from alembic import op
import sqlalchemy as sa


revision = 'g8b9c0d1e2f3'
down_revision = 'f7a8b9c0d1e2'
branch_labels = None
depends_on = None


def upgrade() -> None:
    bind = op.get_bind()
    # init_db.py runs Base.metadata.create_all() before Alembic, so on deploy this table
    # usually exists already. Keep columns in sync with models.CreativeAwarenessTag.
    if sa.inspect(bind).has_table('creative_awareness_tags'):
        return
    op.create_table(
        'creative_awareness_tags',
        sa.Column('id', sa.String(), primary_key=True),
        sa.Column('ad_account_id', sa.String(), nullable=False, index=True),
        sa.Column('concept_key', sa.String(), nullable=False),
        sa.Column('concept_label', sa.String(), nullable=True),
        sa.Column('awareness_level', sa.String(), nullable=False),
        sa.Column('tagged_by', sa.String(), nullable=True),
        sa.Column('created_at', sa.DateTime(timezone=True), server_default=sa.func.now()),
        sa.Column('updated_at', sa.DateTime(timezone=True), server_default=sa.func.now()),
        sa.UniqueConstraint('ad_account_id', 'concept_key', name='uq_awareness_account_concept'),
    )


def downgrade() -> None:
    bind = op.get_bind()
    if sa.inspect(bind).has_table('creative_awareness_tags'):
        op.drop_table('creative_awareness_tags')
