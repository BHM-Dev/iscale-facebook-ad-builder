from sqlalchemy import Column, String, Integer, ForeignKey, DateTime, Text, JSON, Table, Boolean, Numeric, Float, Date, UniqueConstraint, Index
from sqlalchemy.orm import relationship
from sqlalchemy.sql import func
from app.database import Base
import uuid

def generate_uuid():
    return str(uuid.uuid4())

def normalize_account_id(acct):
    """Normalize a Meta ad account id to the act_-prefixed form for consistent
    comparison (Meta returns 'act_123'; UI/DB may store either form)."""
    if not acct:
        return acct
    acct = str(acct).strip()
    return f"act_{acct[4:]}" if acct.lower().startswith("act_") else f"act_{acct}"

# Many-to-Many relationship table for User <-> Role
user_roles = Table(
    'user_roles',
    Base.metadata,
    Column('user_id', String, ForeignKey('users.id', ondelete='CASCADE'), primary_key=True),
    Column('role_id', String, ForeignKey('roles.id', ondelete='CASCADE'), primary_key=True),
    Column('created_at', DateTime(timezone=True), server_default=func.now())
)

# Many-to-Many relationship table for Role <-> Permission
role_permissions = Table(
    'role_permissions',
    Base.metadata,
    Column('role_id', String, ForeignKey('roles.id', ondelete='CASCADE'), primary_key=True),
    Column('permission_id', String, ForeignKey('permissions.id', ondelete='CASCADE'), primary_key=True),
    Column('created_at', DateTime(timezone=True), server_default=func.now())
)

# Many-to-Many relationship table for Brand <-> CustomerProfile
brand_profiles = Table(
    'brand_profiles',
    Base.metadata,
    Column('brand_id', String, ForeignKey('brands.id', ondelete='CASCADE'), primary_key=True),
    Column('profile_id', String, ForeignKey('customer_profiles.id', ondelete='CASCADE'), primary_key=True),
    Column('created_at', DateTime(timezone=True), server_default=func.now())
)

class User(Base):
    __tablename__ = "users"

    id = Column(String, primary_key=True, default=generate_uuid)
    email = Column(String, unique=True, nullable=False, index=True)
    hashed_password = Column(String, nullable=False)
    name = Column(String, nullable=True)
    is_active = Column(Boolean, default=True)
    is_superuser = Column(Boolean, default=False)
    created_at = Column(DateTime(timezone=True), server_default=func.now())
    updated_at = Column(DateTime(timezone=True), server_default=func.now(), onupdate=func.now())

    roles = relationship("Role", secondary=user_roles, back_populates="users")
    refresh_tokens = relationship("RefreshToken", back_populates="user", cascade="all, delete-orphan")
    ad_accounts = relationship("UserAdAccount", back_populates="user", cascade="all, delete-orphan")
    created_research_boards = relationship("ResearchBoard", back_populates="creator")
    created_launch_packs = relationship("LaunchPack", back_populates="creator")

    def allowed_account_ids(self):
        """Meta ad accounts this user may see/act on.

        Returns None = UNRESTRICTED (superuser, or a user with no explicit
        assignments — the non-breaking default). Otherwise a list of the
        normalized (act_-prefixed) account IDs the user is scoped to.
        """
        if self.is_superuser:
            return None
        ids = [normalize_account_id(a.ad_account_id) for a in self.ad_accounts]
        return ids or None

    def has_permission(self, permission_name: str) -> bool:
        """Check if user has a specific permission through any of their roles"""
        if self.is_superuser:
            return True
        for role in self.roles:
            for permission in role.permissions:
                if permission.name == permission_name:
                    return True
        return False

    def has_role(self, role_name: str) -> bool:
        """Check if user has a specific role"""
        if self.is_superuser:
            return True
        return any(role.name == role_name for role in self.roles)

class UserAdAccount(Base):
    """Per-user Meta ad account allow-list (visibility + action scoping).

    No rows for a user = unrestricted (see User.allowed_account_ids)."""
    __tablename__ = "user_ad_accounts"

    id = Column(String, primary_key=True, default=generate_uuid)
    user_id = Column(String, ForeignKey("users.id", ondelete="CASCADE"), nullable=False, index=True)
    ad_account_id = Column(String, nullable=False)  # Meta act_... id
    created_at = Column(DateTime(timezone=True), server_default=func.now())

    user = relationship("User", back_populates="ad_accounts")

    __table_args__ = (
        UniqueConstraint('user_id', 'ad_account_id', name='uq_user_ad_account'),
    )


class Role(Base):
    __tablename__ = "roles"

    id = Column(String, primary_key=True, default=generate_uuid)
    name = Column(String, unique=True, nullable=False)
    description = Column(Text, nullable=True)
    created_at = Column(DateTime(timezone=True), server_default=func.now())

    users = relationship("User", secondary=user_roles, back_populates="roles")
    permissions = relationship("Permission", secondary=role_permissions, back_populates="roles")

class Permission(Base):
    __tablename__ = "permissions"

    id = Column(String, primary_key=True, default=generate_uuid)
    name = Column(String, unique=True, nullable=False)  # e.g., "brands:create", "ads:delete"
    description = Column(Text, nullable=True)
    created_at = Column(DateTime(timezone=True), server_default=func.now())

    roles = relationship("Role", secondary=role_permissions, back_populates="permissions")

class RefreshToken(Base):
    __tablename__ = "refresh_tokens"

    id = Column(String, primary_key=True, default=generate_uuid)
    user_id = Column(String, ForeignKey("users.id", ondelete="CASCADE"), nullable=False)
    # `token` kept (nullable) for schema history only — new code never writes
    # to it. The plaintext refresh token is verified by hashing the client's
    # value and comparing against token_hash instead of storing it as-is; see
    # migration z1a2b3c4d5e6 and app/api/v1/auth.py's _hash_refresh_token().
    token = Column(String, unique=True, nullable=True, index=True)
    token_hash = Column(String, unique=True, nullable=True, index=True)
    expires_at = Column(DateTime(timezone=True), nullable=False)
    created_at = Column(DateTime(timezone=True), server_default=func.now())

    user = relationship("User", back_populates="refresh_tokens")

class Brand(Base):
    __tablename__ = "brands"

    id = Column(String, primary_key=True, default=generate_uuid)
    name = Column(String, nullable=False)
    logo = Column(String, nullable=True)
    primary_color = Column(String, default='#3B82F6')
    secondary_color = Column(String, default='#10B981')
    highlight_color = Column(String, default='#F59E0B')
    voice = Column(Text, nullable=True)
    vertical_id = Column(String, ForeignKey('verticals.id', ondelete='SET NULL'), nullable=True)
    created_at = Column(DateTime(timezone=True), server_default=func.now())
    updated_at = Column(DateTime(timezone=True), server_default=func.now(), onupdate=func.now())

    products = relationship("Product", back_populates="brand", cascade="all, delete-orphan")
    profiles = relationship("CustomerProfile", secondary=brand_profiles, back_populates="brands")
    generated_ads = relationship("GeneratedAd", back_populates="brand")

    @property
    def colors(self):
        return {
            "primary": self.primary_color,
            "secondary": self.secondary_color,
            "highlight": self.highlight_color
        }
    
    @property
    def profileIds(self):
        return [p.id for p in self.profiles]

class Product(Base):
    __tablename__ = "products"

    id = Column(String, primary_key=True, default=generate_uuid)
    brand_id = Column(String, ForeignKey("brands.id", ondelete="CASCADE"), nullable=False)
    name = Column(String, nullable=False)
    description = Column(Text, nullable=True)
    product_shots = Column(JSON, nullable=True)
    default_url = Column(Text, nullable=True)
    created_at = Column(DateTime(timezone=True), server_default=func.now())

    brand = relationship("Brand", back_populates="products")

class CustomerProfile(Base):
    __tablename__ = "customer_profiles"

    id = Column(String, primary_key=True, default=generate_uuid)
    name = Column(String, nullable=False)
    demographics = Column(Text, nullable=True)
    pain_points = Column(Text, nullable=True)
    goals = Column(Text, nullable=True)
    created_at = Column(DateTime(timezone=True), server_default=func.now())

    brands = relationship("Brand", secondary=brand_profiles, back_populates="profiles")

class FacebookCampaign(Base):
    __tablename__ = "facebook_campaigns"

    id = Column(String, primary_key=True, default=generate_uuid)
    name = Column(String, nullable=False)
    objective = Column(String, nullable=False)
    budget_type = Column(String, nullable=False)
    budget_schedule_type = Column(String, nullable=True, default='DAILY')  # 'DAILY' or 'LIFETIME'
    daily_budget = Column(Integer, nullable=True)
    lifetime_budget = Column(Integer, nullable=True)
    end_time = Column(DateTime(timezone=True), nullable=True)
    bid_strategy = Column(String, nullable=True)
    special_ad_categories = Column(JSON, nullable=True, default=list)  # e.g. ["HOUSING"] or []
    status = Column(String, default='PAUSED')
    fb_campaign_id = Column(String, nullable=True)
    fb_account_id = Column(String, nullable=True, index=True)  # Meta act_ id this campaign belongs to
    brand_id = Column(String, ForeignKey("brands.id", ondelete="SET NULL"), nullable=True)
    created_at = Column(DateTime(timezone=True), server_default=func.now())
    updated_at = Column(DateTime(timezone=True), server_default=func.now(), onupdate=func.now())
    synced_at = Column(DateTime(timezone=True), nullable=True)  # last refresh from Meta (/facebook/sync); NULL = never

    adsets = relationship("FacebookAdSet", back_populates="campaign", cascade="all, delete-orphan")
    brand = relationship("Brand", foreign_keys=[brand_id])

class FacebookAdSet(Base):
    __tablename__ = "facebook_adsets"

    id = Column(String, primary_key=True, default=generate_uuid)
    campaign_id = Column(String, ForeignKey("facebook_campaigns.id", ondelete="CASCADE"), nullable=False)
    name = Column(String, nullable=False)
    optimization_goal = Column(String, nullable=False)
    budget_schedule_type = Column(String, nullable=True, default='DAILY')  # 'DAILY' or 'LIFETIME'
    daily_budget = Column(Integer, nullable=True)
    lifetime_budget = Column(Integer, nullable=True)
    start_time = Column(DateTime(timezone=True), nullable=True)
    end_time = Column(DateTime(timezone=True), nullable=True)
    bid_strategy = Column(String, nullable=True)
    bid_amount = Column(Integer, nullable=True)
    targeting = Column(JSON, nullable=True)
    pixel_id = Column(String, nullable=True)
    conversion_event = Column(String, nullable=True)
    status = Column(String, default='PAUSED')
    fb_adset_id = Column(String, nullable=True)
    fb_account_id = Column(String, nullable=True, index=True)  # Meta act_ id this adset belongs to
    brand_id = Column(String, ForeignKey("brands.id", ondelete="SET NULL"), nullable=True)
    created_at = Column(DateTime(timezone=True), server_default=func.now())
    # Last time status/budget were refreshed from Meta (set by /facebook/sync). NULL = never synced.
    synced_at = Column(DateTime(timezone=True), nullable=True)

    campaign = relationship("FacebookCampaign", back_populates="adsets")
    brand = relationship("Brand", foreign_keys=[brand_id])
    ads = relationship("FacebookAd", back_populates="adset", cascade="all, delete-orphan")

class FacebookAd(Base):
    __tablename__ = "facebook_ads"

    id = Column(String, primary_key=True, default=generate_uuid)
    adset_id = Column(String, ForeignKey("facebook_adsets.id", ondelete="CASCADE"), nullable=False)
    name = Column(String, nullable=False)
    creative_name = Column(String, nullable=True)
    image_url = Column(String, nullable=True)
    # Video support fields
    media_type = Column(String, default='image')  # 'image' or 'video'
    video_url = Column(String, nullable=True)
    video_id = Column(String, nullable=True)  # Facebook video ID
    thumbnail_url = Column(String, nullable=True)
    bodies = Column(JSON, nullable=True)
    headlines = Column(JSON, nullable=True)
    description = Column(Text, nullable=True)
    cta = Column(String, nullable=True)
    website_url = Column(String, nullable=True)
    status = Column(String, default='PAUSED')
    fb_ad_id = Column(String, nullable=True)
    fb_creative_id = Column(String, nullable=True)
    # Bulk Match Import fields. secondary_image_url stores the durable URL of
    # the matched 9x16 asset — it is sent to Meta via create_creative's
    # asset_feed_spec path (Story placement image, alongside the 1x1 Feed
    # image) in facebook_service.py. Not yet confirmed against a live Meta
    # API response — pending live-test verification (see the url_tags
    # comment in create_creative for the same caveat). ad_number traces the
    # row back to the source batch's copy doc (e.g. "AD 12").
    secondary_image_url = Column(String, nullable=True)
    secondary_video_url = Column(String, nullable=True)
    secondary_video_id = Column(String, nullable=True)
    ad_number = Column(String, nullable=True)
    # Launch provenance is deliberately lightweight: Campaign Performance
    # already owns the live Meta metrics, while these fields let a buyer see
    # which approved Drive creative produced that row without creating a
    # second reporting surface.
    source_type = Column(String, nullable=True)       # e.g. "drive"
    # Display label for the originating Drive package, not a copy-block tag.
    source_category = Column(String, nullable=True)
    created_at = Column(DateTime(timezone=True), server_default=func.now())

    adset = relationship("FacebookAdSet", back_populates="ads")

class AutoPauseRule(Base):
    """Rule that automatically pauses a Facebook ad set when a performance threshold is breached."""
    __tablename__ = "auto_pause_rules"

    id = Column(String, primary_key=True, default=generate_uuid)
    # index=True on both matches the indexes the original migration
    # (a1b3c5d7e9f2_add_auto_pause_rules_table) already created in production —
    # this was undeclared drift, not a new index request. Confirmed via the
    # CI drift-check job (2026-08-30): these existed in every real DB but not
    # in this metadata, so a fresh dev DB built from migrations silently
    # diverged from what the ORM believed the schema was.
    adset_id = Column(String, ForeignKey("facebook_adsets.id", ondelete="CASCADE"), nullable=False, index=True)
    # 'adset' preserves all existing rules; 'ad' scopes evaluation/action to one
    # Meta ad while retaining the parent ad set for account resolution/display.
    scope = Column(String, nullable=False, default='adset')
    fb_ad_id = Column(String, nullable=True, index=True)
    ad_name = Column(String, nullable=True)
    # metric: 'cpl' | 'cpa' | 'ctr'
    metric = Column(String, nullable=False)
    # operator: 'greater_than' | 'less_than'
    operator = Column(String, nullable=False, default='greater_than')
    # Float since migration h9c0d1e2f3a4 so ROAS 1.5 / CTR 0.5 are expressible (was Integer).
    threshold = Column(Float, nullable=False)            # e.g. 50 = $50 CPL
    min_spend = Column(Integer, nullable=False, default=20)  # minimum $ spend before rule fires
    # action: 'pause' | 'notify' | 'increase_budget' | 'decrease_budget' | 'duplicate' |
    # 'increase_bid' | 'decrease_bid'. Default 'pause' matches every row created before this
    # column existed — same behavior as today.
    action = Column(String, nullable=False, default='pause')
    # Percent to adjust by for increase_budget/decrease_budget/increase_bid/decrease_bid
    # (e.g. 20 = ±20%). Reused across both budget and bid actions — same shape, same
    # validation, no reason for two separate percent columns. NULL for every other action.
    budget_adjust_pct = Column(Integer, nullable=True)
    # Duplicate-action config — all nullable/defaulted so every pre-existing row (and every
    # row using a non-duplicate action) is unaffected. Defaults chosen to match Birch's own
    # Duplicate action, verified live against its actual config screen rather than guessed
    # (see AdBuilder-BulkRules-Feature-Brief.md §8.2) — not invented from scratch.
    duplicate_all_ads = Column(Boolean, nullable=True, default=True)
    duplicate_name_suffix = Column(String, nullable=True, default='- Copy')
    duplicate_append_number = Column(Boolean, nullable=True, default=False)
    duplicate_pause_original = Column(Boolean, nullable=True, default=False)
    # One-shot (disables itself after firing, matching pause/budget/bid) unless True, in
    # which case it behaves like `notify` — stays active, same cooldown pattern applies so
    # a repeat-enabled duplicate rule can't fire every 30 minutes indefinitely.
    duplicate_repeat = Column(Boolean, nullable=True, default=False)
    # Optional time window, in the ad account's own timezone (migration f7a8b9c0d1e2).
    # Hours 0-23; the rule acts only when start <= hour < end (end < start wraps past
    # midnight). window_days: comma list of weekdays, 0=Mon..6=Sun. All NULL = always,
    # which is every pre-existing rule's behavior.
    window_start_hour = Column(Integer, nullable=True)
    window_end_hour = Column(Integer, nullable=True)
    window_days = Column(String, nullable=True)
    # Insights lookback the rule is judged on: 'today' | 'last_3d' | 'last_7d' (Meta date
    # presets; last_3d/last_7d exclude today). NULL = 'last_7d', every pre-existing rule's
    # behavior (migration h9c0d1e2f3a4).
    lookback = Column(String, nullable=True)
    is_active = Column(Boolean, default=True, index=True)
    created_at = Column(DateTime(timezone=True), server_default=func.now())
    last_checked_at = Column(DateTime(timezone=True), nullable=True)
    # Why the last check didn't judge the rule (outside its time window, below min spend, ...).
    # NULL = the last check judged it normally. Shown on the rule row.
    last_check_note = Column(String, nullable=True)
    triggered_at = Column(DateTime(timezone=True), nullable=True)
    trigger_reason = Column(String, nullable=True)       # human-readable e.g. "CPL $68 > $50"

    adset = relationship("FacebookAdSet", backref="auto_pause_rules")


class AutoPauseRuleLog(Base):
    """Persistent audit trail of every rule evaluation that actually fired (breached its
    threshold), across all action types — not just pause. Distinct from
    AutoPauseRule.triggered_at/trigger_reason, which only remember the MOST RECENT fire per
    rule and get overwritten on the next one. Was on the "Still pending" list in CLAUDE.md;
    built now while generalizing this feature past pause-only, per
    AdBuilder-BulkRules-Feature-Brief.md."""
    __tablename__ = "auto_pause_rule_logs"

    id = Column(String, primary_key=True, default=generate_uuid)
    # SET NULL (not CASCADE) — deleting the rule that produced a log entry shouldn't erase
    # the historical record of what it did.
    rule_id = Column(String, ForeignKey("auto_pause_rules.id", ondelete="SET NULL"), nullable=True, index=True)
    adset_id = Column(String, ForeignKey("facebook_adsets.id", ondelete="SET NULL"), nullable=True, index=True)
    fb_adset_id = Column(String, nullable=True)
    action = Column(String, nullable=False)
    metric = Column(String, nullable=False)
    metric_value = Column(Numeric(precision=10, scale=2), nullable=True)
    threshold = Column(Numeric(precision=10, scale=2), nullable=False)  # was Integer before h9c0d1e2f3a4
    spend = Column(Numeric(precision=10, scale=2), nullable=True)
    # result: 'success' | 'error'
    result = Column(String, nullable=False)
    detail = Column(String, nullable=True)  # e.g. new budget amount, or the Meta error message
    created_at = Column(DateTime(timezone=True), server_default=func.now(), nullable=False, index=True)

    rule = relationship("AutoPauseRule")
    adset = relationship("FacebookAdSet")


class WinningAd(Base):
    __tablename__ = "winning_ads"

    id = Column(String, primary_key=True, default=generate_uuid)
    name = Column(String, nullable=False)
    image_url = Column(String, nullable=False)
    notes = Column(Text, nullable=True)
    tags = Column(Text, nullable=True)
    analysis = Column(Text, nullable=True)
    recreation_prompt = Column(Text, nullable=True)
    topic = Column(String, nullable=True)
    mood = Column(String, nullable=True)
    subject_matter = Column(String, nullable=True)
    copy_analysis = Column(Text, nullable=True)
    product_name = Column(String, nullable=True)
    category = Column(String, nullable=True)
    design_style = Column(String, nullable=True)
    filename = Column(String, nullable=True)
    structural_analysis = Column(Text, nullable=True)
    layering = Column(Text, nullable=True)
    template_structure = Column(JSON, nullable=True)
    color_palette = Column(JSON, nullable=True)
    typography_system = Column(JSON, nullable=True)
    copy_patterns = Column(JSON, nullable=True)
    visual_elements = Column(JSON, nullable=True)
    template_category = Column(String, nullable=True)
    
    # Ad Remix Engine fields
    blueprint_json = Column(JSON, nullable=True)  # Stores the deconstructed blueprint
    blueprint_analyzed_at = Column(DateTime(timezone=True), nullable=True)  # When blueprint was created
    
    created_at = Column(DateTime(timezone=True), server_default=func.now())

    generated_ads = relationship("GeneratedAd", back_populates="template")

class GeneratedAd(Base):
    __tablename__ = "generated_ads"

    id = Column(String, primary_key=True, default=generate_uuid)
    brand_id = Column(String, ForeignKey("brands.id", ondelete="SET NULL"), nullable=True)
    product_id = Column(String, ForeignKey("products.id", ondelete="SET NULL"), nullable=True) # Assuming product_id is also FK, though not explicit in original schema it makes sense
    template_id = Column(String, ForeignKey("winning_ads.id", ondelete="SET NULL"), nullable=True)
    image_url = Column(String, nullable=True)  # Changed to nullable for video ads
    headline = Column(String, nullable=True)
    body = Column(Text, nullable=True)
    description = Column(Text, nullable=True)
    cta = Column(String, nullable=True)
    size_name = Column(String, nullable=True)
    dimensions = Column(String, nullable=True)
    prompt = Column(Text, nullable=True)
    ad_bundle_id = Column(String, nullable=True)
    created_at = Column(DateTime(timezone=True), server_default=func.now())
    # Video support fields
    media_type = Column(String, default='image')  # 'image' or 'video'
    video_url = Column(String, nullable=True)
    video_id = Column(String, nullable=True)  # Facebook video ID
    thumbnail_url = Column(String, nullable=True)
    # Meta ad ID — written back after push. PRIMARY join key to RedTrack sub1 (= Meta ad id).
    fb_ad_id = Column(String, nullable=True, index=True)
    # Attribution rollup keys — written back at push time (not the primary revenue join)
    fb_adset_id = Column(String, nullable=True, index=True)
    fb_campaign_id = Column(String, nullable=True)
    fb_creative_id = Column(String, nullable=True)
    # Learning-loop metadata
    angle = Column(String, nullable=True)          # creative angle used (e.g. "rate_shock")
    source_ad_id = Column(String, nullable=True)   # Meta ad id this was remixed from (provenance)
    profile_id = Column(String, nullable=True)     # audience profile (loose ref, mirrors niche)
    # Performance snapshot — synced from RedTrack sub1 (ad grain) by the perf-sync job
    revenue = Column(Numeric(precision=10, scale=2), nullable=True)
    profit = Column(Numeric(precision=10, scale=2), nullable=True)
    last_synced_at = Column(DateTime(timezone=True), nullable=True)
    # Text overlay fields — store what was baked into the image so Iterate/Remix can reconstruct settings
    niche = Column(String, nullable=True)
    overlay_enabled = Column(Boolean, default=False, nullable=True)
    overlay_niche_line = Column(String, nullable=True)
    overlay_offer_line = Column(String, nullable=True)
    overlay_cta = Column(String, nullable=True)
    overlay_logo_url = Column(String, nullable=True)

    brand = relationship("Brand", back_populates="generated_ads")
    template = relationship("WinningAd", back_populates="generated_ads")


class MetaLaunchRequest(Base):
    """Durable idempotency/reconciliation record for direct Meta pushes."""
    __tablename__ = "meta_launch_requests"

    id = Column(String, primary_key=True)
    status = Column(String, nullable=False, default="started")
    fb_ad_id = Column(String, nullable=True)
    fb_creative_id = Column(String, nullable=True)
    generated_ad_id = Column(String, nullable=True)
    created_at = Column(DateTime(timezone=True), server_default=func.now())
    completed_at = Column(DateTime(timezone=True), nullable=True)
    # Duplicate-ad guard: one token per attempt (a displaced attempt can't
    # reach Meta) and a content fingerprint so a fresh request_id can't
    # bypass a "started" row for the same ad.
    attempt_token = Column(String, nullable=True)
    adset_id = Column(String, nullable=True)
    fingerprint = Column(String, nullable=True)
    user_id = Column(String, nullable=True)
    # When the final ad-create write began: a 'started' row's age is measured from here, not created_at.
    started_at = Column(DateTime(timezone=True), nullable=True)
    __table_args__ = (Index('ix_meta_launch_requests_adset_fingerprint', 'adset_id', 'fingerprint'),)

class Vertical(Base):
    __tablename__ = "verticals"

    id = Column(String, primary_key=True, default=generate_uuid)
    name = Column(String, nullable=False, unique=True, index=True)  # e.g., "Legal", "Fitness", "E-commerce"
    description = Column(Text, nullable=True)
    created_at = Column(DateTime(timezone=True), server_default=func.now())
    updated_at = Column(DateTime(timezone=True), server_default=func.now(), onupdate=func.now())

    saved_searches = relationship("SavedSearch", back_populates="vertical")


class CreativeAngle(Base):
    __tablename__ = "creative_angles"

    id = Column(String, primary_key=True, default=generate_uuid)
    vertical_id = Column(String, ForeignKey('verticals.id', ondelete='CASCADE'), nullable=True)
    name = Column(String, nullable=False)
    hook = Column(String, nullable=True)
    headline = Column(String, nullable=True)
    body = Column(Text, nullable=True)
    is_active = Column(Boolean, default=True, nullable=False)
    sort_order = Column(Integer, default=0, nullable=False)
    created_at = Column(DateTime(timezone=True), server_default=func.now())
    updated_at = Column(DateTime(timezone=True), server_default=func.now(), onupdate=func.now())

    vertical = relationship("Vertical")

    __table_args__ = (
        UniqueConstraint('vertical_id', 'name', name='uq_creative_angles_vertical_name'),
    )


class FacebookPage(Base):
    __tablename__ = "facebook_pages"

    id = Column(String, primary_key=True, default=generate_uuid)
    page_name = Column(String, nullable=False, unique=True, index=True)
    page_url = Column(String, nullable=True)
    vertical_id = Column(String, ForeignKey('verticals.id', ondelete='SET NULL'), nullable=True)
    total_ads = Column(Integer, default=0)  # Cached count of ads from this page
    first_seen = Column(DateTime(timezone=True), server_default=func.now())
    last_seen = Column(DateTime(timezone=True), server_default=func.now(), onupdate=func.now())
    created_at = Column(DateTime(timezone=True), server_default=func.now())

    vertical = relationship("Vertical")
    ads = relationship("ScrapedAd", back_populates="facebook_page")


class SavedSearch(Base):
    __tablename__ = "saved_searches"

    id = Column(String, primary_key=True, default=generate_uuid)
    query = Column(String, nullable=False)
    country = Column(String, nullable=True)
    negative_keywords = Column(JSON, nullable=True)  # List of negative keywords
    vertical_id = Column(String, ForeignKey('verticals.id', ondelete='SET NULL'), nullable=True)
    search_type = Column(String, default='one_time')  # 'one_time', 'scheduled_daily', 'scheduled_weekly'
    schedule_config = Column(JSON, nullable=True)  # Cron schedule config for scheduled searches
    is_active = Column(Boolean, default=True)  # For scheduled searches
    last_run = Column(DateTime(timezone=True), nullable=True)
    ads_requested = Column(Integer, nullable=True)  # How many ads were requested (limit)
    ads_returned = Column(Integer, nullable=True)  # How many ads API returned
    ads_new = Column(Integer, nullable=True)  # How many new ads (not duplicates)
    ads_duplicate = Column(Integer, nullable=True)  # How many duplicate ads
    created_at = Column(DateTime(timezone=True), server_default=func.now())

    vertical = relationship("Vertical", back_populates="saved_searches")
    ads = relationship("ScrapedAd", back_populates="saved_search", cascade="all, delete-orphan")


class ApiUsageLog(Base):
    __tablename__ = "api_usage_logs"

    id = Column(String, primary_key=True, default=generate_uuid)
    endpoint = Column(String, nullable=False)  # "facebook_ads_library"
    api_calls = Column(Integer, nullable=False)  # Number of API calls made
    ads_returned = Column(Integer, nullable=False)  # Ads returned from API
    ads_saved = Column(Integer, nullable=False)  # Ads saved after filtering
    query = Column(String, nullable=True)  # Search query
    created_at = Column(DateTime(timezone=True), server_default=func.now())
    date = Column(String, nullable=False, index=True)  # YYYY-MM-DD for daily grouping


class PageBlacklist(Base):
    __tablename__ = "page_blacklist"

    id = Column(String, primary_key=True, default=generate_uuid)
    page_name = Column(String, nullable=False, unique=True, index=True)  # Facebook page name
    reason = Column(String, nullable=True)  # Optional reason for blacklisting
    created_at = Column(DateTime(timezone=True), server_default=func.now())


class KeywordBlacklist(Base):
    __tablename__ = "keyword_blacklist"

    id = Column(String, primary_key=True, default=generate_uuid)
    keyword = Column(String, nullable=False, unique=True, index=True)  # Keyword to filter
    reason = Column(String, nullable=True)  # Optional reason for blacklisting
    created_at = Column(DateTime(timezone=True), server_default=func.now())

class SearchLog(Base):
    __tablename__ = "search_logs"

    id = Column(String, primary_key=True, default=generate_uuid)
    search_query = Column(String, nullable=False)
    country = Column(String, nullable=True)
    negative_keywords = Column(JSON, nullable=True)  # List of keywords excluded
    vertical_id = Column(String, ForeignKey('verticals.id', ondelete='SET NULL'), nullable=True)

    # Metrics
    total_ads_found = Column(Integer, default=0)  # Total ads returned from API
    filtered_by_page_blacklist = Column(Integer, default=0)  # Ads filtered by page blacklist
    filtered_by_keyword_blacklist = Column(Integer, default=0)  # Ads filtered by keyword blacklist
    final_ads_saved = Column(Integer, default=0)  # Final count after all filtering

    # New pages discovered
    new_pages_blacklisted = Column(JSON, nullable=True)  # List of page names added to blacklist during/after search

    # Execution details
    api_calls_made = Column(Integer, default=0)
    search_type = Column(String, nullable=True)  # 'one_time', 'scheduled_daily', 'scheduled_weekly'
    execution_time_seconds = Column(Integer, nullable=True)

    created_at = Column(DateTime(timezone=True), server_default=func.now())
    date = Column(String, nullable=False, index=True)  # YYYY-MM-DD for daily grouping

    vertical = relationship("Vertical")


class ScrapedAd(Base):
    __tablename__ = "scraped_ads"

    id = Column(String, primary_key=True, default=generate_uuid)
    brand_name = Column(String, nullable=True)  # DEPRECATED: Use facebook_page relationship instead
    headline = Column(String, nullable=True)  # Ad headline
    ad_copy = Column(Text, nullable=True)  # Ad body text
    cta_text = Column(String, nullable=True)
    platform = Column(String, default='facebook')
    external_id = Column(String, nullable=True, unique=True, index=True)  # ID from platform
    content_hash = Column(String, nullable=True, unique=True, index=True)  # Hash of ad content for deduplication
    ad_link = Column(String, nullable=False)  # Link to original ad on FB Ads Library
    platforms = Column(JSON, nullable=True)  # ['facebook', 'instagram'] etc
    start_date = Column(String, nullable=True)  # When ad started running
    media_type = Column(String, nullable=True)  # 'image', 'video', or 'carousel'
    media_url = Column(String, nullable=True)  # Primary image/video thumbnail URL — may expire (Facebook CDN)
    destination_domain = Column(String, nullable=True)  # Landing domain shown in rendered Ad Library card
    source_query = Column(String, nullable=True)  # Chrome/API query that surfaced this ad
    rank_position = Column(Integer, nullable=True)  # Rank in the rendered, sorted capture
    sort_mode = Column(String, nullable=True)  # e.g. total_impressions_desc
    is_multiple_versions = Column(Boolean, default=False, nullable=True)
    video_urls = Column(JSON, nullable=True)  # Observed FB CDN video URLs; may expire
    thumbnail_url = Column(String, nullable=True)
    creative_intel = Column(JSON, nullable=True)  # Capture notes, volume signals, source metadata
    volume_score = Column(Integer, nullable=True)  # Directional score, not spend/impression truth
    first_seen = Column(DateTime(timezone=True), server_default=func.now())  # First time ad was scraped
    last_seen = Column(DateTime(timezone=True), server_default=func.now(), onupdate=func.now())  # Last time ad was seen
    seen_count = Column(Integer, default=1)  # Number of times this ad has been encountered in scrapes
    search_id = Column(String, ForeignKey('saved_searches.id', ondelete='CASCADE'), nullable=True)  # Link to search
    facebook_page_id = Column(String, ForeignKey('facebook_pages.id', ondelete='SET NULL'), nullable=True)
    is_saved = Column(Boolean, default=False, nullable=False, server_default='false')  # User-curated save flag
    angle_tag = Column(String, nullable=True)  # Assigned angle: fear/social_proof/urgency/savings/authority/story/curiosity
    hook_type = Column(String, nullable=True)
    persona = Column(String, nullable=True)
    promise = Column(Text, nullable=True)
    proof_type = Column(String, nullable=True)
    funnel_stage = Column(String, nullable=True)
    pacing = Column(String, nullable=True)
    numbers_used = Column(String, nullable=True)
    # Searchable creative taxonomy. These stay nullable: a missing capture is
    # not evidence that an ad has no theme, CTA, or usable preview.
    creative_tags = Column(JSON, nullable=True)
    cta_type = Column(String, nullable=True, index=True)
    page_type = Column(String, nullable=True, index=True)
    video_length_seconds = Column(Integer, nullable=True)
    media_preview_url = Column(String, nullable=True)
    media_width = Column(Integer, nullable=True)
    media_height = Column(Integer, nullable=True)
    taxonomy_source = Column(String, nullable=True)
    taxonomy_confidence = Column(String, nullable=True)
    created_at = Column(DateTime(timezone=True), server_default=func.now())

    saved_search = relationship("SavedSearch", back_populates="ads")
    facebook_page = relationship("FacebookPage", back_populates="ads")
    research_board_items = relationship("ResearchBoardItem", back_populates="scraped_ad")

    __table_args__ = (
        Index('ix_scraped_ads_last_seen', last_seen.desc()),
    )


class ResearchBoard(Base):
    """Workspace-shared collection of saved research ads."""
    __tablename__ = "research_boards"

    id = Column(String, primary_key=True, default=generate_uuid)
    name = Column(String, nullable=False)
    vertical_id = Column(String, nullable=True)
    created_by = Column(String, ForeignKey('users.id', ondelete='SET NULL'), nullable=True)
    created_at = Column(DateTime(timezone=True), server_default=func.now())
    updated_at = Column(DateTime(timezone=True), server_default=func.now(), onupdate=func.now())

    creator = relationship("User", back_populates="created_research_boards")
    items = relationship("ResearchBoardItem", back_populates="board", cascade="all, delete-orphan")


class ResearchBoardItem(Base):
    """Many-to-many join between a research board and a scraped ad."""
    __tablename__ = "research_board_items"

    id = Column(String, primary_key=True, default=generate_uuid)
    board_id = Column(String, ForeignKey('research_boards.id', ondelete='CASCADE'), nullable=False)
    scraped_ad_id = Column(String, ForeignKey('scraped_ads.id', ondelete='CASCADE'), nullable=False)
    sort_order = Column(Integer, default=0)
    created_at = Column(DateTime(timezone=True), server_default=func.now())

    board = relationship("ResearchBoard", back_populates="items")
    scraped_ad = relationship("ScrapedAd", back_populates="research_board_items")

    __table_args__ = (
        UniqueConstraint('board_id', 'scraped_ad_id', name='uq_research_board_item'),
    )


class ResearchAdvertiserWatchlist(Base):
    """A user's tracked competitor advertiser within a Research vertical."""
    __tablename__ = "research_advertiser_watchlists"

    id = Column(String, primary_key=True, default=generate_uuid)
    vertical_id = Column(String, nullable=False, index=True)
    advertiser = Column(String, nullable=False)
    advertiser_key = Column(String, nullable=False)
    created_by = Column(String, ForeignKey('users.id', ondelete='CASCADE'), nullable=False, index=True)
    last_viewed_at = Column(DateTime(timezone=True), nullable=True)
    created_at = Column(DateTime(timezone=True), server_default=func.now(), nullable=False)

    __table_args__ = (
        UniqueConstraint('created_by', 'vertical_id', 'advertiser_key', name='uq_research_watchlist_advertiser'),
    )


class ResearchTestBacklogItem(Base):
    """A buyer-owned test decision derived from retained research evidence."""
    __tablename__ = "research_test_backlog_items"

    id = Column(String, primary_key=True, default=generate_uuid)
    vertical_id = Column(String, nullable=False, index=True)
    advertiser = Column(String, nullable=True)
    scraped_ad_id = Column(String, ForeignKey('scraped_ads.id', ondelete='SET NULL'), nullable=True, index=True)
    # Immutable evidence context captured when the buyer creates the decision.
    # The live ScrapedAd can later be cleaned from the catalog; that must not
    # erase the source rationale for a queued BHM test.
    source_snapshot = Column(JSON, nullable=True)
    hypothesis = Column(Text, nullable=False)
    status = Column(String, nullable=False, default='draft', index=True)
    notes = Column(Text, nullable=True)
    # Buyer judgment is deliberately separate from the automated economics
    # read. Revenue can lag, and lead quality can make a mechanically positive
    # ratio worth overruling.
    verdict = Column(String, nullable=True)  # win, lose, inconclusive
    verdict_reason = Column(Text, nullable=True)
    generated_ad_id = Column(String, ForeignKey('generated_ads.id', ondelete='SET NULL'), nullable=True)
    # Durable claim held while a direct Meta launch is preparing. This prevents
    # two browser sessions from turning one research decision into two ads.
    launch_claim_id = Column(String, nullable=True, index=True)
    created_by = Column(String, ForeignKey('users.id', ondelete='CASCADE'), nullable=False, index=True)
    created_at = Column(DateTime(timezone=True), server_default=func.now(), nullable=False)
    updated_at = Column(DateTime(timezone=True), server_default=func.now(), onupdate=func.now(), nullable=False)

    scraped_ad = relationship("ScrapedAd")
    generated_ad = relationship("GeneratedAd")


class LaunchPack(Base):
    """A workspace-shared, exact Meta launch target reusable by media buyers."""
    __tablename__ = "launch_packs"

    id = Column(String, primary_key=True, default=generate_uuid)
    name = Column(String, nullable=False)
    ad_account_id = Column(String, nullable=False, index=True)
    ad_account_name = Column(String, nullable=True)
    campaign_id = Column(String, nullable=False)
    campaign_name = Column(String, nullable=True)
    adset_id = Column(String, nullable=False)
    adset_name = Column(String, nullable=True)
    created_by = Column(String, ForeignKey('users.id', ondelete='SET NULL'), nullable=True)
    created_at = Column(DateTime(timezone=True), server_default=func.now())
    updated_at = Column(DateTime(timezone=True), server_default=func.now(), onupdate=func.now())

    creator = relationship("User", back_populates="created_launch_packs")

    __table_args__ = (
        UniqueConstraint('ad_account_id', 'campaign_id', 'adset_id', name='uq_launch_pack_target'),
    )

class NamingPreset(Base):
    """Shared per-ad-account naming convention (templates + code dictionaries).

    One row per account, shared by everyone who launches on it. `variant` and
    `soft_tags` are reserved for later (per-buyer variants, tagging)."""
    __tablename__ = "naming_presets"

    id = Column(String, primary_key=True, default=generate_uuid)
    ad_account_id = Column(String, nullable=False, unique=True, index=True)
    brand_code = Column(String, nullable=True)
    tracking_tag = Column(String, nullable=True)
    uppercase = Column(Boolean, nullable=False, default=True)
    templates = Column(JSON, nullable=False, default=dict)
    waves = Column(JSON, nullable=False, default=list)
    niche_codes = Column(JSON, nullable=False, default=list)
    objective_tags = Column(JSON, nullable=False, default=dict)
    variant = Column(String, nullable=True)
    soft_tags = Column(JSON, nullable=True)
    updated_by = Column(String, ForeignKey('users.id', ondelete='SET NULL'), nullable=True)
    created_at = Column(DateTime(timezone=True), server_default=func.now())
    updated_at = Column(DateTime(timezone=True), server_default=func.now(), onupdate=func.now())

class Prompt(Base):
    __tablename__ = "prompts"

    id = Column(String, primary_key=True)
    name = Column(String, nullable=False)
    category = Column(String, nullable=False)
    description = Column(Text, nullable=True)
    variables = Column(JSON, nullable=True)  # List of variable names
    template = Column(Text, nullable=False)  # The actual prompt template
    notes = Column(Text, nullable=True)
    created_at = Column(DateTime(timezone=True), server_default=func.now())
    updated_at = Column(DateTime(timezone=True), onupdate=func.now())

class AdStyle(Base):
    __tablename__ = "ad_styles"

    id = Column(String, primary_key=True)
    name = Column(String, nullable=False)
    category = Column(String, nullable=False)
    description = Column(Text, nullable=True)
    best_for = Column(JSON, nullable=True)  # List of industries
    visual_layout = Column(String, nullable=True)
    psychology = Column(Text, nullable=True)
    mood = Column(String, nullable=True)
    lighting = Column(String, nullable=True)
    composition = Column(String, nullable=True)
    design_style = Column(String, nullable=True)
    prompt = Column(Text, nullable=True)  # Image generation prompt
    created_at = Column(DateTime(timezone=True), server_default=func.now())
    updated_at = Column(DateTime(timezone=True), onupdate=func.now())


class BrandScrape(Base):
    """Tracks scraping sessions for a specific Facebook page/brand."""
    __tablename__ = "brand_scrapes"

    id = Column(String, primary_key=True, default=generate_uuid)
    brand_name = Column(String, nullable=False, index=True)  # User-defined name, also R2 folder name
    page_id = Column(String, nullable=False)  # FB page ID from URL
    page_name = Column(String, nullable=True)  # Actual FB page name (discovered during scrape)
    page_url = Column(String, nullable=False)  # Original FB Ads Library URL
    total_ads = Column(Integer, default=0)  # Total ads found
    media_downloaded = Column(Integer, default=0)  # Successfully downloaded media count
    status = Column(String, default='pending')  # pending, scraping, completed, failed
    error_message = Column(Text, nullable=True)
    created_at = Column(DateTime(timezone=True), server_default=func.now())
    updated_at = Column(DateTime(timezone=True), server_default=func.now(), onupdate=func.now())

    ads = relationship("BrandScrapedAd", back_populates="brand_scrape", cascade="all, delete-orphan")


class BrandScrapedAd(Base):
    """Individual ad scraped from a brand's Facebook page with media stored on R2."""
    __tablename__ = "brand_scraped_ads"

    id = Column(String, primary_key=True, default=generate_uuid)
    brand_scrape_id = Column(String, ForeignKey('brand_scrapes.id', ondelete='CASCADE'), nullable=False)
    external_id = Column(String, nullable=False, index=True)  # FB ad library ID
    page_name = Column(String, nullable=True)  # Facebook page name
    page_link = Column(String, nullable=True)  # Link to page's ads in library
    headline = Column(String, nullable=True)
    ad_copy = Column(Text, nullable=True)
    cta_text = Column(String, nullable=True)
    media_type = Column(String, nullable=True)  # image, video, carousel
    media_urls = Column(JSON, nullable=True)  # R2 URLs for downloaded media
    original_media_urls = Column(JSON, nullable=True)  # Original FB media URLs
    platforms = Column(JSON, nullable=True)  # ['facebook', 'instagram']
    start_date = Column(String, nullable=True)
    ad_link = Column(String, nullable=True)  # FB Ads Library link
    created_at = Column(DateTime(timezone=True), server_default=func.now())

    brand_scrape = relationship("BrandScrape", back_populates="ads")


class AdCopyLibrary(Base):
    """Joel's real winning ad copy — used as few-shot examples in copy generation prompts."""
    __tablename__ = "ad_copy_library"
    # The original migration (k9g7h3i4j6f2_add_ad_copy_library) created a
    # separate UniqueConstraint('fb_ad_id') (Postgres names it
    # ad_copy_library_fb_ad_id_key) PLUS a separate non-unique index
    # ix_ad_copy_library_fb_ad_id — two objects, not the single unique index
    # `Column(unique=True, index=True)` below would declare. Spelled out
    # explicitly here to match the real schema (confirmed via CI
    # drift-check, 2026-08-30) rather than changing production DDL to match
    # a simpler-but-different model declaration.
    __table_args__ = (
        UniqueConstraint('fb_ad_id', name='ad_copy_library_fb_ad_id_key'),
        Index('ix_ad_copy_library_fb_ad_id', 'fb_ad_id'),
    )

    id = Column(String, primary_key=True, default=generate_uuid)
    fb_ad_id = Column(String, nullable=False)
    fb_adset_id = Column(String, nullable=True, index=True)
    adset_name = Column(String, nullable=True)            # raw adset name from Meta
    niche = Column(String, nullable=True, index=True)     # extracted from adset name
    headline = Column(Text, nullable=False)
    body = Column(Text, nullable=False)
    cta_type = Column(String, nullable=True)
    spend = Column(Numeric(precision=10, scale=2), nullable=True)   # for ranking
    cpl = Column(Numeric(precision=8, scale=2), nullable=True)      # lower = better
    status = Column(String, nullable=True)                # ACTIVE | PAUSED — from Meta at sync time
    is_pinned = Column(Boolean, default=False)            # Joel pins his best examples
    imported_at = Column(DateTime(timezone=True), server_default=func.now())


class RedTrackCache(Base):
    """Cached RedTrack report data per Meta ad set, refreshed every 30 minutes."""
    __tablename__ = "redtrack_cache"
    # The original migration (b2c4d6e8f0a1_add_redtrack_cache_table) named the
    # fb_adset_id index ix_redtrack_cache_adset_id (not SQLAlchemy's default
    # ix_redtrack_cache_fb_adset_id from a plain index=True) and also created
    # a composite index on (date_from, date_to) this model never declared.
    # Spelled out explicitly to match the real schema (confirmed via CI
    # drift-check, 2026-08-30) rather than renaming/adding indexes in prod.
    __table_args__ = (
        Index('ix_redtrack_cache_adset_id', 'fb_adset_id'),
        Index('ix_redtrack_cache_date', 'date_from', 'date_to'),
    )

    id = Column(String, primary_key=True, default=generate_uuid)
    fb_adset_id = Column(String, nullable=False)
    date_from = Column(Date, nullable=False)
    date_to = Column(Date, nullable=False)
    conversions = Column(Integer, nullable=True)
    revenue = Column(Numeric(precision=10, scale=2), nullable=True)
    cost = Column(Numeric(precision=10, scale=2), nullable=True)
    profit = Column(Numeric(precision=10, scale=2), nullable=True)
    roas = Column(Numeric(precision=6, scale=2), nullable=True)
    cpl = Column(Numeric(precision=8, scale=2), nullable=True)
    clicks = Column(Integer, nullable=True)
    quality_rate = Column(Numeric(precision=4, scale=3), nullable=True)  # rt_conversions / meta_leads
    synced_at = Column(DateTime(timezone=True), server_default=func.now())


class PnlCostEntry(Base):
    """A non-media cost line on the P&L: retainers, commissions, tooling, creative credits.

    Ad spend comes from Meta and revenue from RedTrack; everything else that eats
    into net profit is a row in this table.

    `ad_account_id` NULL means the cost spans every account (e.g. Abel's retainer,
    which covers whatever accounts he's working on). Those are split across accounts
    at read time using `allocation_method`.
    """
    __tablename__ = "pnl_cost_entries"

    id = Column(String, primary_key=True, default=generate_uuid)
    # NULL = applies to all ad accounts, split per allocation_method
    ad_account_id = Column(String, nullable=True, index=True)  # normalized act_...
    label = Column(String, nullable=False)
    category = Column(String, nullable=False, default="other")  # labor|tooling|creative|data|other
    cost_type = Column(String, nullable=False, default="one_off")
    # one_off | recurring_monthly | pct_of_spend | pct_of_revenue
    # | pct_of_gross_profit (revenue - spend)
    # | pct_of_profit (revenue - spend - all non-pct_of_profit costs)
    amount = Column(Numeric(precision=12, scale=2), nullable=False)  # dollars, or percent for pct_*
    allocation_method = Column(String, nullable=False, default="by_spend")  # by_spend|even
    effective_from = Column(Date, nullable=False)  # first day of the first month it applies
    effective_to = Column(Date, nullable=True)     # NULL = ongoing
    notes = Column(Text, nullable=True)
    # pct_of_profit only: percent applies only to the portion of a period's
    # profit base above this dollar figure (below it the cost is $0).
    profit_threshold = Column(Numeric(precision=12, scale=2), nullable=True)
    # RESERVED for Phase 2/3 — auto-captured creative platform spend (kie.ai, video gen)
    vendor = Column(String, nullable=True)
    source = Column(String, nullable=False, default="manual")  # manual|auto_kie|auto_video
    created_by = Column(String, ForeignKey("users.id", ondelete="SET NULL"), nullable=True)
    created_at = Column(DateTime(timezone=True), server_default=func.now())
    # onupdate is SQLAlchemy-side: only ORM/Core writes bump this. A raw SQL
    # UPDATE leaves it stale — don't treat it as a DB-level "last touched".
    updated_at = Column(DateTime(timezone=True), server_default=func.now(), onupdate=func.now())


class PnlMonthSnapshot(Base):
    """Frozen external figures for a CLOSED month, per ad account.

    /pnl/months walked six months of Meta and revenue API calls on every load —
    23s in production. A closed month's ad spend and billable revenue never
    change, so they are fetched once and stored here.

    Deliberately stores ONLY the external data. Costs are not snapshotted: they
    come from pnl_cost_entries, which the user edits, so adding a retainer today
    has to change every past month's net profit. Costs are recomputed from the
    ledger on every read — a local query, effectively free.

    The current month is never snapshotted, and a month whose fetch came back
    incomplete is never snapshotted either — freezing a bad number is worse than
    re-fetching a good one.
    """
    __tablename__ = "pnl_month_snapshots"

    id = Column(String, primary_key=True, default=generate_uuid)
    ad_account_id = Column(String, nullable=False, index=True)  # normalized act_...
    month = Column(Date, nullable=False)  # first day of the month, in the reporting tz
    date_from = Column(Date, nullable=False)
    date_to = Column(Date, nullable=False)
    spend = Column(Numeric(precision=14, scale=2), nullable=True)
    revenue = Column(Numeric(precision=14, scale=2), nullable=True)
    unattributed_revenue = Column(Numeric(precision=14, scale=2), nullable=True)
    conversions = Column(Integer, nullable=True)
    revenue_source = Column(String, nullable=True)
    unmapped_adsets = Column(Integer, nullable=True)
    event_breakdown = Column(JSON, nullable=True)
    synced_at = Column(DateTime(timezone=True), server_default=func.now())
    synced_by = Column(String, ForeignKey("users.id", ondelete="SET NULL"), nullable=True)

    __table_args__ = (
        UniqueConstraint('ad_account_id', 'month', name='uq_pnl_month_snapshot'),
    )


class DriveAsset(Base):
    """Creative synced from Joel's shared Google Drive folder into R2.

    brand_id is resolved from the top-level folder under the shared Drive root — that's
    the only reliably-structured level. Everything below it (niche/angle, creative-concept
    folders, arbitrary depth) is stored verbatim in folder_path rather than forced into
    columns, since Joel's naming isn't a fixed taxonomy. product_id stays null until a
    person tags it in the library UI; there's no reliable folder-level signal for it today.
    """
    __tablename__ = "drive_assets"

    id = Column(String, primary_key=True, default=generate_uuid)
    drive_file_id = Column(String, unique=True, nullable=False, index=True)
    brand_id = Column(String, ForeignKey("brands.id", ondelete="CASCADE"), nullable=False, index=True)
    product_id = Column(String, ForeignKey("products.id", ondelete="SET NULL"), nullable=True, index=True)
    format = Column(String, nullable=False)
    folder_path = Column(String, nullable=True)
    file_name = Column(String, nullable=False)
    # Despite the name, this stores the full public R2 URL (see
    # drive_sync_service._upload_to_r2), not a bare object key — the frontend
    # uses it directly as an <img>/<video> src and as imageUrl/videoUrl. Don't
    # "fix" this to a bare key without also updating every consumer.
    r2_key = Column(String, nullable=False)
    thumbnail_r2_key = Column(String, nullable=True)
    drive_modified_time = Column(DateTime(timezone=True), nullable=False)
    synced_at = Column(DateTime(timezone=True), server_default=func.now(), nullable=False)
    archived = Column(Boolean, default=False, nullable=False)
    # Reserved for future features, unused in MVP:
    soft_tags = Column(String, nullable=True)
    variant = Column(String, nullable=True)
    geo = Column(String, nullable=True)

    brand = relationship("Brand")
    product = relationship("Product")


class DriveSyncRun(Base):
    """One row per Drive sync / reconcile / copy-refresh run (see services/drive_sync_run_log.py)."""
    __tablename__ = "drive_sync_runs"

    id = Column(Integer, primary_key=True, autoincrement=True)
    kind = Column(String, nullable=False, index=True)  # incremental|backfill|scoped|reconcile|copy_refresh|health_snapshot
    started_at = Column(DateTime(timezone=True), nullable=False, index=True)
    finished_at = Column(DateTime(timezone=True), nullable=True)
    status = Column(String, nullable=False)  # ok|ok_with_errors|error|skipped_locked
    processed = Column(Integer, nullable=False, default=0)
    created = Column(Integer, nullable=False, default=0)
    updated = Column(Integer, nullable=False, default=0)
    archived = Column(Integer, nullable=False, default=0)
    errors = Column(Integer, nullable=False, default=0)
    error_summary = Column(String, nullable=True)  # <=500 chars, never secrets
    triggered_by = Column(String, nullable=True)
    # RESERVED for later phases -- always NULL in the MVP.
    package_folder_id = Column(String, nullable=True)
    token_before = Column(String, nullable=True)
    token_after = Column(String, nullable=True)
    meta = Column(Text, nullable=True)


class DriveSyncState(Base):
    """Singleton key/value store for the Drive changes.list startPageToken checkpoint."""
    __tablename__ = "drive_sync_state"

    key = Column(String, primary_key=True)
    value = Column(Text, nullable=False)
    updated_at = Column(DateTime(timezone=True), server_default=func.now(), onupdate=func.now(), nullable=False)


class CapiQualitySnapshot(Base):
    """Daily snapshot of Meta's Dataset Quality API (Event Match Quality) per pixel.

    One row per (pixel_id, fb_account_id, event_name, snapshot_date). Meta's
    API returns EMQ per event_name with no aggregate/all-events row (confirmed
    against Meta's live documented example, 2026-08-28) — so we store every
    event rather than arbitrarily picking one to call "the" score. The
    Dashboard picks which event to headline (e.g. highest composite_score, or
    the account's actual conversion_event) at read time.

    Lets us compare CAPI match quality across ad accounts over time — e.g. an
    advertiser-run CAPI integration (RHO 4) vs. Everflow's CAPI on the other
    accounts. Two caveats that affect whether the comparison is even valid:

    1. EMQ is a property of the pixel/dataset, not the ad account. If two ad
       accounts ever share one Meta pixel, this table can't distinguish them —
       Meta reports the identical score for both. Confirm RHO 4 actually sends
       to a different pixel/dataset before trusting a difference here.
    2. A shared/advertiser-owned pixel may not have granted our token
       dataset-level "Use events dataset" access even if we can manage the ad
       account — check `fetch_error` before assuming null metrics mean "bad
       match quality" rather than "we can't see this pixel yet."

    `pixel_id` is Meta's `dataset_id` in their API naming. `fb_account_id` and
    `account_name` are denormalized at snapshot time so history reads correctly
    even if an account's pixel gets reassigned later. `match_key_feedback` is
    normalized at write time from Meta's `[{identifier, coverage:{percentage}}]`
    array into a flat `{identifier: percentage}` dict for easier rendering.
    `event_coverage` is documented as a trailing 7-day average, not same-day.
    """
    __tablename__ = "capi_quality_snapshots"
    __table_args__ = (
        UniqueConstraint(
            "pixel_id", "fb_account_id", "event_name", "snapshot_date",
            name="uq_capi_quality_pixel_account_event_date",
        ),
    )

    id = Column(String, primary_key=True, default=generate_uuid)
    pixel_id = Column(String, nullable=False, index=True)
    pixel_name = Column(String, nullable=True)  # e.g. "Commercial Insurance - CAPI" — lets the UI
    # show which pixel an account is on, so two accounts sharing one pixel (confirmed to happen
    # here — RHO's own account has a few ad sets pointed at RHO 4's pixel) is visible, not silently
    # confusing when their EMQ numbers turn out identical.
    fb_account_id = Column(String, nullable=True, index=True)  # normalized act_...
    account_name = Column(String, nullable=True)
    event_name = Column(String, nullable=True)  # Meta's per-event key (e.g. "Lead"); null = fetch-error placeholder row
    snapshot_date = Column(Date, nullable=False, index=True)
    event_match_quality = Column(Numeric(precision=4, scale=2), nullable=True)  # Meta's 0-10 EMQ composite_score
    acr = Column(Numeric(precision=6, scale=2), nullable=True)  # % lift from CAPI vs pixel-only (shape not first-party confirmed)
    event_coverage = Column(Numeric(precision=6, scale=2), nullable=True)  # trailing 7-day avg % (shape not first-party confirmed)
    data_freshness = Column(String, nullable=True)  # e.g. real_time | hourly (shape not first-party confirmed)
    match_key_feedback = Column(JSON, nullable=True)  # normalized {"email": 82.1, ...}
    diagnostics = Column(JSON, nullable=True)  # Meta's raw row, unmodified, for later per-event UI/debugging
    fetch_error = Column(Text, nullable=True)  # set instead of the metrics above when the API call failed
    created_at = Column(DateTime(timezone=True), server_default=func.now(), nullable=False)


class MetaCallStat(Base):
    """Hourly count of Meta Graph API calls by caller and endpoint.

    Written by app/services/meta_call_telemetry.py (a wrapper around the SDK's
    FacebookAdsApi.call, so it sees every SDK Meta call; raw-`requests` calls
    such as video fetches and Ad Library scrapers are not counted). Exists so
    a Meta app-level throttle (code 4 / subcode 1504022) can be attributed to a
    caller after the fact — container logs do not survive a deploy. One row per
    (hour_start, caller, method, endpoint); counters are added to on each flush.
    The *_max columns are the highest usage percentage Meta reported in any
    response header during that hour.
    """
    __tablename__ = "meta_call_stats"
    __table_args__ = (
        UniqueConstraint('hour_start', 'caller', 'method', 'endpoint', name='uq_meta_call_stats_bucket'),
    )

    id = Column(Integer, primary_key=True, autoincrement=True)
    hour_start = Column(DateTime(timezone=True), nullable=False, index=True)
    caller = Column(String, nullable=False)
    method = Column(String, nullable=False)
    endpoint = Column(String, nullable=False)
    calls = Column(Integer, nullable=False, default=0, server_default='0')
    errors = Column(Integer, nullable=False, default=0, server_default='0')
    throttles = Column(Integer, nullable=False, default=0, server_default='0')
    total_ms = Column(Integer, nullable=False, default=0, server_default='0')
    app_usage_max = Column(Integer, nullable=True)
    account_usage_max = Column(Integer, nullable=True)


class LaunchOutcome(Base):
    """One row per bulk-launch run, reported by the launcher when it finishes.

    Lets partial/failed launches alert immediately and gives the incident
    investigator structured context instead of log archaeology. `meta` is
    reserved for future fields. `alerted_at` / `investigated_at` make alerting
    and the auto-investigator idempotent: one incident, one DM, one run.
    """
    __tablename__ = "launch_outcomes"

    id = Column(String, primary_key=True, default=generate_uuid)
    created_at = Column(DateTime(timezone=True), server_default=func.now(), index=True)
    user_email = Column(String, nullable=True)
    ad_account_id = Column(String, nullable=True, index=True)
    campaign_name = Column(String, nullable=True)
    adset_name = Column(String, nullable=True)
    outcome = Column(String, nullable=False, index=True)  # success|partial|failed|rate_limited|ambiguous
    attempted = Column(Integer, nullable=False, default=0, server_default='0')
    created = Column(Integer, nullable=False, default=0, server_default='0')
    failed = Column(Integer, nullable=False, default=0, server_default='0')
    errors = Column(JSON, nullable=True)
    meta = Column(JSON, nullable=True)
    alerted_at = Column(DateTime(timezone=True), nullable=True)
    investigated_at = Column(DateTime(timezone=True), nullable=True)


class ActionProposal(Base):
    """Approvals queue (docs/briefs/AdBuilder-Approvals-Queue-Brief.md): a proposed pause or budget
    raise for one ad set, backed by real revenue. Nothing reaches Meta until a person approves.

    status: open | executing | executed | failed | dismissed | expired | stale.
    `evidence` freezes the numbers shown on the card at creation time. soft_tags/variant/geo are
    reserved (always null in MVP)."""
    __tablename__ = "action_proposals"
    __table_args__ = (Index("ix_action_proposals_account_status", "fb_account_id", "status"),)

    id = Column(String, primary_key=True, default=generate_uuid)
    created_at = Column(DateTime(timezone=True), server_default=func.now(), nullable=False, index=True)
    updated_at = Column(DateTime(timezone=True), server_default=func.now(), onupdate=func.now())
    fb_account_id = Column(String, nullable=False)
    fb_adset_id = Column(String, nullable=False, index=True)
    adset_name = Column(String, nullable=True)
    trigger_key = Column(String, nullable=False)       # no_revenue_spend | loss_3d | scale_winner
    trigger_keys = Column(JSON, nullable=True)         # every trigger that fired (both pause triggers can)
    action = Column(String, nullable=False)            # pause | budget_increase
    action_params = Column(JSON, nullable=True)        # {"from_cents":7500,"to_cents":9000} / {"from_status":"ACTIVE"}
    evidence = Column(JSON, nullable=True)
    status = Column(String, nullable=False, default="open", index=True)
    status_reason = Column(String, nullable=True)      # e.g. expired: condition cleared / timed out
    decided_by = Column(String, nullable=True)         # user email
    decided_at = Column(DateTime(timezone=True), nullable=True)
    dismiss_reason = Column(String, nullable=True)
    dismiss_note = Column(Text, nullable=True)
    execution_result = Column(JSON, nullable=True)
    outcome_3d = Column(JSON, nullable=True)
    soft_tags = Column(JSON, nullable=True)
    variant = Column(String, nullable=True)
    geo = Column(String, nullable=True)


class ProposalEvent(Base):
    """Event log for the approvals queue (created, viewed, approved, executed, dismissed, ...)."""
    __tablename__ = "proposal_events"

    id = Column(String, primary_key=True, default=generate_uuid)
    created_at = Column(DateTime(timezone=True), server_default=func.now(), nullable=False, index=True)
    proposal_id = Column(String, ForeignKey("action_proposals.id", ondelete="CASCADE"), nullable=True, index=True)
    event = Column(String, nullable=False)
    user_email = Column(String, nullable=True)
    props = Column(JSON, nullable=True)


class DailyCloseVersion(Base):
    """Immutable hourly snapshot of the read-only daily close."""
    __tablename__ = "daily_close_versions"
    __table_args__ = (UniqueConstraint("account_id", "day", "version", name="uq_daily_close_account_day_version"),
                      Index("ix_daily_close_account_day", "account_id", "day"))

    id = Column(String, primary_key=True, default=generate_uuid)
    account_id = Column(String, nullable=False, index=True)
    day = Column(Date, nullable=False)
    version = Column(Integer, nullable=False, default=1)
    computed_at = Column(DateTime(timezone=True), server_default=func.now(), nullable=False)
    revenue_as_of = Column(DateTime(timezone=True), nullable=False)
    payload = Column(JSON, nullable=False)
    target_roas = Column(Numeric, nullable=True)
    notes = Column(Text, nullable=True)
    posted_at = Column(DateTime(timezone=True), nullable=True)
    posted_by = Column(String, nullable=True)


class AppFeedback(Base):
    """In-app feedback (2026-11-17): one row per submission from the Feedback button on any page. Steve gets
    a Slack DM; work is picked up in Claude Code sessions (no automatic API spend)."""
    __tablename__ = "app_feedback"

    id = Column(String, primary_key=True, default=generate_uuid)
    user_id = Column(String, ForeignKey("users.id", ondelete="SET NULL"), nullable=True)
    user_email = Column(String, nullable=True)
    page_path = Column(String, nullable=False)
    message = Column(Text, nullable=False)
    screenshot_url = Column(String, nullable=True)
    context = Column(JSON, nullable=True)            # account, viewport, browser, app version
    status = Column(String, nullable=False, default="new", index=True)   # new | in_progress | done | wont_fix
    resolution_note = Column(Text, nullable=True)
    soft_tags = Column(JSON, nullable=True)          # reserved
    created_at = Column(DateTime(timezone=True), server_default=func.now())
    updated_at = Column(DateTime(timezone=True), server_default=func.now(), onupdate=func.now())
    resolved_at = Column(DateTime(timezone=True), nullable=True)


class CreativeAwarenessTag(Base):
    """Awareness level (Schwartz stage) a person assigned to a creative concept.

    Keyed by (ad account, casefolded concept) because one concept spans sizes, versions and
    niches. No row means untagged; the level is never inferred.
    """
    __tablename__ = "creative_awareness_tags"
    __table_args__ = (UniqueConstraint("ad_account_id", "concept_key", name="uq_awareness_account_concept"),)

    id = Column(String, primary_key=True, default=generate_uuid)
    ad_account_id = Column(String, nullable=False, index=True)
    concept_key = Column(String, nullable=False)
    concept_label = Column(String, nullable=True)
    awareness_level = Column(String, nullable=False)
    tagged_by = Column(String, nullable=True)
    created_at = Column(DateTime(timezone=True), server_default=func.now())
    updated_at = Column(DateTime(timezone=True), server_default=func.now(), onupdate=func.now())
