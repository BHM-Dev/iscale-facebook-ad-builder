"""Rules Engine — CRUD + enforcement endpoint.

Generalized 2026-09 from pause-only to a small MVP action set (pause / notify /
increase_budget / decrease_budget) per AdBuilder-BulkRules-Feature-Brief.md. Endpoint
paths and module name kept as "auto_pause"/"auto-pause" — renaming either is a bigger,
separate change (every frontend call site + the scheduler job name) not worth bundling
into this generalization.

Endpoints
---------
GET    /api/v1/auto-pause/rules                  — list all rules (optionally filter by adset_id)
POST   /api/v1/auto-pause/rules                  — create a rule for ONE ad set
POST   /api/v1/auto-pause/rules/bulk              — create the same rule for MULTIPLE ad sets at once
DELETE /api/v1/auto-pause/rules/{rule_id}        — delete a rule
PATCH  /api/v1/auto-pause/rules/{rule_id}        — enable/disable/edit a rule
GET    /api/v1/auto-pause/rules/{rule_id}/logs   — this rule's audit-log history
GET    /api/v1/auto-pause/insights/{fb_adset_id} — live insights for one ad set
POST   /api/v1/auto-pause/check                  — evaluate all active rules now (also called by scheduler)
"""

import logging
import math
import re
import time
from copy import deepcopy
from datetime import datetime, timedelta, timezone
from typing import List, Optional

from fastapi import APIRouter, Depends, HTTPException, Query, Response
from pydantic import BaseModel
from sqlalchemy.orm import Session

# Rules pause and re-budget live ad sets, so creating/editing/deleting them needs campaigns:write (like the status and
# budget routes). Every route uses the ACTIVE-user check: get_current_user kept a deactivated user in until their token expired.
from app.core.deps import get_db, get_current_active_user, require_permission
from app.models import AutoPauseRule, AutoPauseRuleLog, FacebookAd, FacebookAdSet, FacebookCampaign, normalize_account_id
from app.services.facebook_service import FacebookService
from app.services.everflow_service import EverflowService
from app.services.niche_extraction import _extract_niche
from app.services.slack_service import send_check_summary, send_rule_action_alert
from app.api.v1.facebook import _assert_adset_allowed, _assert_account_allowed, _assert_campaign_allowed, _resolve_scoped_default_account

logger = logging.getLogger(__name__)
_ad_status_cache = {}  # ad_account_id -> (fetched_at, {fb_ad_id: {status, effective_status}})
router = APIRouter()

VALID_ACTIONS = {
    'pause', 'notify', 'increase_budget', 'decrease_budget',
    'duplicate', 'increase_bid', 'decrease_bid',
}
# Actions that use the shared `budget_adjust_pct` column — reused for bid percent too
# (Phase 2: same shape, same server-side floor/ceiling validation, no reason for two
# separate percent columns per AdBuilder-BulkRules-Feature-Brief.md §8.1/§8.3).
PERCENT_ACTIONS = {'increase_budget', 'decrease_budget', 'increase_bid', 'decrease_bid'}
# Minimum time between Slack notifications for the same still-breached notify rule.
# Without this, a metric that stays breached for days pings the channel every
# 30-minute scheduler cycle indefinitely — real alert-fatigue risk flagged in
# pre-push review, right when a budget-rule alert on the same channel matters most.
NOTIFY_COOLDOWN_HOURS = 4
NOTIFY_COOLDOWN = timedelta(hours=NOTIFY_COOLDOWN_HOURS)
# Repeat-enabled Duplicate rules stay active (unlike every other action, which
# disables itself after firing once) — without a cooldown this would create a
# brand-new real ad set (and, unless "empty" is chosen, a full new batch of ads)
# on Meta every single 30-minute check for as long as the breach persists.
# Caught in pre-push review (code-auditor: comment claimed "same cooldown
# pattern as notify" but no gate actually existed). 24h, not 4h like notify —
# duplicating ad-set structure is a much heavier action than a Slack ping.
DUPLICATE_REPEAT_COOLDOWN_HOURS = 24
DUPLICATE_REPEAT_COOLDOWN = timedelta(hours=DUPLICATE_REPEAT_COOLDOWN_HOURS)

# Dashboard reads this endpoint on every page load. Keep its merged Meta +
# RedTrack result briefly so navigating around the app does not repeatedly hit
# Meta for the exact same account and range. Refresh/Sync explicitly bypass it.
INSIGHTS_BULK_CACHE_TTL_SECONDS = 60
INSIGHTS_BULK_CACHE_MAX_ENTRIES = 32
_insights_bulk_cache: dict[tuple, tuple[float, float, dict]] = {}


# Keys kept warm by the scheduler (warm_dashboard_insights) may be served for longer than the default 60s:
# 'today' up to 6 min (re-warmed every 5, inside Meta's own reporting delay), 'yesterday' up to 70 min.
_insights_bulk_ttl: dict[tuple, int] = {}
_insights_bulk_pulled_at: dict[tuple, str] = {}     # key -> ISO wall time the payload was built (X-Meta-Pulled-At)
_recent_dashboard_accounts: dict[str, float] = {}   # account -> last Dashboard insights request (monotonic)
_warm_backoff_until: dict[str, float] = {}          # account -> monotonic time to skip warming until (Meta throttle)
WARM_THROTTLE_BACKOFF_SECONDS = 30 * 60


def _read_insights_bulk_cache(key: tuple, refresh: bool):
    if refresh:
        return None
    entry = _insights_bulk_cache.get(key)
    if entry and time.monotonic() - entry[0] < _insights_bulk_ttl.get(key, INSIGHTS_BULK_CACHE_TTL_SECONDS):
        return deepcopy(entry[2])
    if entry:
        _insights_bulk_cache.pop(key, None)
    return None


def _write_insights_bulk_cache(key: tuple, value: dict, request_started_at: float) -> None:
    existing = _insights_bulk_cache.get(key)
    if existing and existing[1] > request_started_at:
        return
    _insights_bulk_cache[key] = (time.monotonic(), request_started_at, deepcopy(value))
    if len(_insights_bulk_cache) > INSIGHTS_BULK_CACHE_MAX_ENTRIES:
        for stale_key, _ in sorted(_insights_bulk_cache.items(), key=lambda item: item[1][0])[:len(_insights_bulk_cache) - INSIGHTS_BULK_CACHE_MAX_ENTRIES]:
            _insights_bulk_cache.pop(stale_key, None)


# ── Pydantic schemas ──────────────────────────────────────────────────────────

class RuleCreate(BaseModel):
    adset_id: str                          # internal DB id
    scope: str = 'adset'                   # 'adset' | 'ad'
    fb_ad_id: Optional[str] = None        # raw Meta ad id when scope == 'ad'
    ad_name: Optional[str] = None
    metric: str = 'cpl'                    # 'cpl' | 'cpa' | 'ctr'
    operator: str = 'greater_than'         # 'greater_than' | 'less_than'
    threshold: float                       # e.g. 50 for $50 CPL, 1.5 for ROAS 1.5x
    min_spend: int = 20                    # minimum $ spent before rule fires
    action: str = 'pause'                  # 'pause' | 'notify' | 'increase_budget' | 'decrease_budget' | 'duplicate' | 'increase_bid' | 'decrease_bid'
    budget_adjust_pct: Optional[int] = None  # required for budget/bid actions, e.g. 20 = 20%
    # Duplicate-only fields — defaults match Birch's own Duplicate action, verified
    # live rather than guessed (AdBuilder-BulkRules-Feature-Brief.md §8.2).
    duplicate_all_ads: bool = True
    duplicate_name_suffix: str = '- Copy'
    duplicate_append_number: bool = False
    duplicate_pause_original: bool = False
    duplicate_repeat: bool = False
    # Optional time window in the ad account's timezone: hours 0-23 (end < start wraps
    # past midnight), weekdays 0=Mon..6=Sun. Omitted = the rule runs at every check.
    window_start_hour: Optional[int] = None
    window_end_hour: Optional[int] = None
    window_days: Optional[List[int]] = None
    # Insights window the rule is judged on: 'today' | 'last_3d' | 'last_7d'. Omitted = last_7d.
    lookback: Optional[str] = None
    ad_account_id: Optional[str] = None   # passed through to Meta API

class BulkRuleCreate(BaseModel):
    """Same rule fields, applied to N ad sets at once — one AutoPauseRule row is
    created per adset_id. Keeps the existing one-row-per-adset schema (no new
    filter/query model to invent) while giving the frontend a Birch-style
    "applies to N ad sets" bulk-create flow."""
    adset_ids: List[str]
    scope: str = 'adset'
    fb_ad_id: Optional[str] = None
    ad_name: Optional[str] = None
    metric: str = 'cpl'
    operator: str = 'greater_than'
    threshold: float
    min_spend: int = 20
    action: str = 'pause'
    budget_adjust_pct: Optional[int] = None
    duplicate_all_ads: bool = True
    duplicate_name_suffix: str = '- Copy'
    duplicate_append_number: bool = False
    duplicate_pause_original: bool = False
    duplicate_repeat: bool = False
    window_start_hour: Optional[int] = None
    window_end_hour: Optional[int] = None
    window_days: Optional[List[int]] = None
    lookback: Optional[str] = None

class RulePatch(BaseModel):
    is_active: Optional[bool] = None
    metric: Optional[str] = None
    operator: Optional[str] = None
    threshold: Optional[float] = None
    min_spend: Optional[int] = None
    action: Optional[str] = None
    lookback: Optional[str] = None
    budget_adjust_pct: Optional[int] = None
    duplicate_all_ads: Optional[bool] = None
    duplicate_name_suffix: Optional[str] = None
    duplicate_append_number: Optional[bool] = None
    duplicate_pause_original: Optional[bool] = None
    duplicate_repeat: Optional[bool] = None
    scope: Optional[str] = None
    fb_ad_id: Optional[str] = None
    ad_name: Optional[str] = None
    # Sent explicitly as null to clear the window (checked via model_fields_set).
    window_start_hour: Optional[int] = None
    window_end_hour: Optional[int] = None
    window_days: Optional[List[int]] = None


WEEKDAY_LABELS = ("Mon", "Tue", "Wed", "Thu", "Fri", "Sat", "Sun")

# Meta insights date presets a rule can be judged on. last_3d/last_7d exclude today (Meta's
# definition); 'today' is the only one that sees a same-day blowup.
LOOKBACKS = ('today', 'last_3d', 'last_7d')
DEFAULT_LOOKBACK = 'last_7d'
LOOKBACK_LABELS = {'today': 'today', 'last_3d': 'last 3 days', 'last_7d': 'last 7 days'}


def _normalize_lookback(value: Optional[str]) -> Optional[str]:
    """Validate a rule lookback; returns what is stored (None for the default last_7d)."""
    if value is None or value == DEFAULT_LOOKBACK:
        return None
    if value not in LOOKBACKS:
        raise HTTPException(400, f"lookback must be one of {', '.join(LOOKBACKS)}")
    return value


def _rule_lookback(rule) -> str:
    return getattr(rule, 'lookback', None) or DEFAULT_LOOKBACK


def _fmt_threshold(metric: str, value) -> str:
    """Human form of a rule number: $50 / $12.50 for money, 1.5x for ROAS, 0.5% for CTR."""
    v = float(value)
    num = f"{v:.2f}".rstrip('0').rstrip('.') if v != int(v) else str(int(v))
    if metric == 'roas':
        return f"{num}x"
    if metric == 'ctr':
        return f"{num}%"
    return f"${num}"


def _normalize_window(start: Optional[int], end: Optional[int], days: Optional[List[int]]):
    """Validate a rule time window; returns (start, end, days_csv) as stored. All None = always."""
    if (start is None) != (end is None):
        raise HTTPException(400, "Set both a start and an end hour for the time window, or neither")
    if start is not None:
        if not (0 <= start <= 23 and 0 <= end <= 23):
            raise HTTPException(400, "Time window hours must be between 0 and 23")
        if start == end:
            raise HTTPException(400, "Time window start and end can't be the same hour")
    days_csv = None
    if days is not None:
        clean = sorted(set(days))
        if not clean:
            raise HTTPException(400, "Pick at least one day for the time window")
        if any(d not in range(7) for d in clean):
            raise HTTPException(400, "Time window days must be 0 (Mon) to 6 (Sun)")
        days_csv = None if len(clean) == 7 else ",".join(str(d) for d in clean)
    return start, end, days_csv


def _window_days_list(rule) -> Optional[List[int]]:
    raw = getattr(rule, "window_days", None)
    return [int(d) for d in raw.split(",") if d.strip() != ""] if raw else None


def _has_window(rule) -> bool:
    return rule.window_start_hour is not None or bool(rule.window_days)


def _in_window(rule, local_now: datetime) -> bool:
    days = _window_days_list(rule)
    start, end = rule.window_start_hour, rule.window_end_hour
    if start is not None and end is not None:
        h = local_now.hour
        in_hours = (start <= h < end) if start < end else (h >= start or h < end)
        if not in_hours:
            return False
        # An overnight window that started yesterday belongs to yesterday's weekday (e.g. Fri 22:00-02:00
        # still runs at 01:00 Saturday).
        anchor = local_now - timedelta(days=1) if start > end and h < end else local_now
    else:
        anchor = local_now
    return days is None or anchor.weekday() in days


def _window_label(rule) -> str:
    parts = []
    if rule.window_start_hour is not None:
        parts.append(f"{rule.window_start_hour:02d}:00-{rule.window_end_hour:02d}:00")
    days = _window_days_list(rule)
    if days:
        parts.append(", ".join(WEEKDAY_LABELS[d] for d in days))
    return " ".join(parts) or "always"


# Server-side ceiling on budget_adjust_pct — the frontend's max="100" is a UI-only
# constraint. Anyone hitting these endpoints directly could otherwise set an
# unbounded multiplier (e.g. 5000%) on an unattended rule that re-evaluates every
# 30 minutes against a live ad account. Caught in pre-push review.
MAX_BUDGET_ADJUST_PCT = 100


def _validate_action(action: str, budget_adjust_pct: Optional[int], scope: str = 'adset') -> None:
    if scope not in {'adset', 'ad'}:
        raise HTTPException(400, "scope must be 'adset' or 'ad'")
    if action not in VALID_ACTIONS:
        raise HTTPException(400, f"action must be one of {sorted(VALID_ACTIONS)}")
    if scope == 'ad' and action not in {'pause', 'notify'}:
        raise HTTPException(400, "ad-scoped rules only support pause or notify actions")
    if action in PERCENT_ACTIONS:
        if not budget_adjust_pct or budget_adjust_pct <= 0:
            raise HTTPException(400, "budget_adjust_pct must be a positive integer (e.g. 20 for 20%) for budget/bid actions")
        if budget_adjust_pct > MAX_BUDGET_ADJUST_PCT:
            raise HTTPException(400, f"budget_adjust_pct must be at most {MAX_BUDGET_ADJUST_PCT}")


# ── Helpers ───────────────────────────────────────────────────────────────────

def _evaluate_rule(metric_value: float, operator: str, threshold: float) -> bool:
    """Return True if the rule threshold is breached."""
    if operator == 'greater_than':
        return metric_value > threshold
    if operator == 'less_than':
        return metric_value < threshold
    return False


def _get_metric_value(insights: dict, metric: str) -> Optional[float]:
    if metric == 'cpl':
        return insights.get('cpl')
    if metric == 'cpa':
        return insights.get('cpl')      # alias
    if metric == 'ctr':
        return insights.get('ctr')
    if metric == 'roas':
        return insights.get('roas')
    return None


def _claim_rule(db, rule) -> bool:
    """Atomically disable a one-shot rule BEFORE its Meta write.

    Two overlapping runs (scheduler + manual /check) both read the rule as active; without a claim
    each would apply the change, compounding a +20% into +44%. Only the run whose UPDATE flips
    is_active wins. Callers re-arm on a transient failure.
    """
    n = db.query(AutoPauseRule).filter(
        AutoPauseRule.id == rule.id, AutoPauseRule.is_active == True  # noqa: E712
    ).update({AutoPauseRule.is_active: False,
             AutoPauseRule.trigger_reason: 'Claimed for firing — write not yet confirmed (if this stays, check Meta and re-arm)'},
            synchronize_session=False)
    db.commit()
    return bool(n)


# ── Endpoints ─────────────────────────────────────────────────────────────────

@router.get("/rules")
def list_rules(
    adset_id: Optional[str] = Query(None),
    db: Session = Depends(get_db),
    current_user=Depends(get_current_active_user),
):
    q = db.query(AutoPauseRule)
    if adset_id:
        q = q.filter(AutoPauseRule.adset_id == adset_id)
    # Scoped users only see rules on ad sets within their assigned accounts —
    # otherwise the list leaks other accounts' adset names / thresholds.
    allowed = current_user.allowed_account_ids()
    if allowed is not None:
        q = q.join(FacebookAdSet, AutoPauseRule.adset_id == FacebookAdSet.id).filter(
            FacebookAdSet.fb_account_id.in_(list(allowed))
        )
    rules = q.order_by(AutoPauseRule.created_at.desc()).all()
    return [
        {
            "id": r.id,
            "adset_id": r.adset_id,
            "adset_name": r.adset.name if r.adset else None,
            "fb_adset_id": r.adset.fb_adset_id if r.adset else None,
            "scope": r.scope or 'adset',
            "fb_ad_id": r.fb_ad_id,
            "ad_name": r.ad_name,
            "metric": r.metric,
            "operator": r.operator,
            "threshold": r.threshold,
            "min_spend": r.min_spend,
            "action": r.action,
            "budget_adjust_pct": r.budget_adjust_pct,
            "duplicate_all_ads": r.duplicate_all_ads,
            "duplicate_name_suffix": r.duplicate_name_suffix,
            "duplicate_append_number": r.duplicate_append_number,
            "duplicate_pause_original": r.duplicate_pause_original,
            "duplicate_repeat": r.duplicate_repeat,
            "window_start_hour": r.window_start_hour,
            "window_end_hour": r.window_end_hour,
            "window_days": _window_days_list(r),
            "lookback": _rule_lookback(r),
            "is_active": r.is_active,
            "created_at": r.created_at,
            "last_checked_at": r.last_checked_at,
            "last_check_note": r.last_check_note,
            "fb_account_id": r.adset.fb_account_id if r.adset else None,
            "triggered_at": r.triggered_at,
            "trigger_reason": r.trigger_reason,
        }
        for r in rules
    ]


def _validate_metric_operator(metric: str, operator: str) -> None:
    valid_metrics = {'cpl', 'cpa', 'ctr', 'roas'}
    valid_operators = {'greater_than', 'less_than'}
    if metric not in valid_metrics:
        raise HTTPException(400, f"metric must be one of {valid_metrics}")
    if operator not in valid_operators:
        raise HTTPException(400, f"operator must be one of {valid_operators}")


def _is_object_missing_error(e) -> bool:
    return getattr(e, 'code', None) == 100 and getattr(e, 'subcode', None) == 33


def _target_confirmed_gone(svc, scope, fb_adset_id) -> bool:
    """Meta's 100/33 ("does not exist, cannot be loaded due to missing permissions...") is
    ambiguous: it is also what a lost-access token returns for EVERY object. A rule is only
    disabled when a direct read proves the ad set is DELETED/ARCHIVED — never on the error alone,
    or one lost permission would silently disarm every protective rule on the account."""
    if scope == 'ad' or not fb_adset_id:
        return False
    try:
        live = svc.get_adset_status(fb_adset_id)
    except Exception:
        return False
    return any(live.get(k) in ('DELETED', 'ARCHIVED') for k in ('status', 'effective_status'))


# Sanity bounds. A cleared form field or a stale default (e.g. ROAS "<" 50) otherwise creates a rule
# that pauses every ad set at the next 30-minute check, or one that can never fire.
_MAX_THRESHOLD = {'cpl': 10000, 'cpa': 10000, 'ctr': 100, 'roas': 20}


def _validate_rule_numbers(metric: str, threshold: float, min_spend: int, action: str) -> None:
    if threshold is None or not math.isfinite(threshold) or threshold <= 0:
        raise HTTPException(400, "threshold must be greater than 0")
    if abs(round(threshold * 100) - threshold * 100) > 1e-6:
        raise HTTPException(400, "threshold can have at most 2 decimal places")
    cap = _MAX_THRESHOLD.get(metric)
    if cap is not None and threshold > cap:
        raise HTTPException(400, f"threshold {threshold} is outside the sensible range for {metric} (max {cap})")
    if min_spend is None or min_spend < 0:
        raise HTTPException(400, "min_spend cannot be negative")
    if action != 'notify' and min_spend < 1:
        raise HTTPException(400, f"min_spend must be at least $1 for a '{action}' rule, or it fires on any spend")


@router.post("/rules", status_code=201)
def create_rule(
    body: RuleCreate,
    db: Session = Depends(get_db),
    current_user=Depends(require_permission("campaigns:write")),
):
    _validate_metric_operator(body.metric, body.operator)
    _validate_action(body.action, body.budget_adjust_pct, body.scope)
    _validate_rule_numbers(body.metric, body.threshold, body.min_spend, body.action)
    if body.scope == 'ad' and not body.fb_ad_id:
        raise HTTPException(400, "fb_ad_id is required for ad-scoped rules")
    w_start, w_end, w_days = _normalize_window(body.window_start_hour, body.window_end_hour, body.window_days)
    lookback = _normalize_lookback(body.lookback)

    # Verify adset exists
    adset = db.query(FacebookAdSet).filter(FacebookAdSet.id == body.adset_id).first()
    if not adset:
        raise HTTPException(404, "Ad set not found")
    if current_user.allowed_account_ids() is not None:
        _assert_account_allowed(current_user, adset.fb_account_id)

    rule = AutoPauseRule(
        adset_id=body.adset_id,
        scope=body.scope,
        fb_ad_id=body.fb_ad_id if body.scope == 'ad' else None,
        ad_name=body.ad_name if body.scope == 'ad' else None,
        metric=body.metric,
        operator=body.operator,
        threshold=body.threshold,
        min_spend=body.min_spend,
        action=body.action,
        budget_adjust_pct=body.budget_adjust_pct if body.action in PERCENT_ACTIONS else None,
        duplicate_all_ads=body.duplicate_all_ads if body.action == 'duplicate' else None,
        duplicate_name_suffix=body.duplicate_name_suffix if body.action == 'duplicate' else None,
        duplicate_append_number=body.duplicate_append_number if body.action == 'duplicate' else None,
        duplicate_pause_original=body.duplicate_pause_original if body.action == 'duplicate' else None,
        duplicate_repeat=body.duplicate_repeat if body.action == 'duplicate' else None,
        window_start_hour=w_start,
        window_end_hour=w_end,
        window_days=w_days,
        lookback=lookback,
        is_active=True,
    )
    db.add(rule)
    db.commit()
    db.refresh(rule)
    return {"id": rule.id, "message": "Rule created"}


@router.post("/rules/bulk", status_code=201)
def create_rules_bulk(
    body: BulkRuleCreate,
    db: Session = Depends(get_db),
    current_user=Depends(require_permission("campaigns:write")),
):
    """Create the same rule for every ad set in adset_ids. All-or-nothing: any
    unknown/disallowed ad set id fails the whole batch before any row is written,
    rather than silently creating rules for a partial list."""
    _validate_metric_operator(body.metric, body.operator)
    _validate_action(body.action, body.budget_adjust_pct, body.scope)
    _validate_rule_numbers(body.metric, body.threshold, body.min_spend, body.action)

    if not body.adset_ids:
        raise HTTPException(400, "adset_ids must contain at least one ad set")
    if body.scope == 'ad':
        raise HTTPException(400, "bulk creation is only supported for ad-set-scoped rules")
    w_start, w_end, w_days = _normalize_window(body.window_start_hour, body.window_end_hour, body.window_days)
    lookback = _normalize_lookback(body.lookback)

    adsets = db.query(FacebookAdSet).filter(FacebookAdSet.id.in_(body.adset_ids)).all()
    found_ids = {a.id for a in adsets}
    missing = set(body.adset_ids) - found_ids
    if missing:
        raise HTTPException(404, f"Ad set(s) not found: {sorted(missing)}")
    if current_user.allowed_account_ids() is not None:
        for adset in adsets:
            _assert_account_allowed(current_user, adset.fb_account_id)

    created_ids = []
    for adset_id in body.adset_ids:
        rule = AutoPauseRule(
            adset_id=adset_id,
            scope='adset',
            metric=body.metric,
            operator=body.operator,
            threshold=body.threshold,
            min_spend=body.min_spend,
            action=body.action,
            budget_adjust_pct=body.budget_adjust_pct if body.action in PERCENT_ACTIONS else None,
            duplicate_all_ads=body.duplicate_all_ads if body.action == 'duplicate' else None,
            duplicate_name_suffix=body.duplicate_name_suffix if body.action == 'duplicate' else None,
            duplicate_append_number=body.duplicate_append_number if body.action == 'duplicate' else None,
            duplicate_pause_original=body.duplicate_pause_original if body.action == 'duplicate' else None,
            duplicate_repeat=body.duplicate_repeat if body.action == 'duplicate' else None,
            window_start_hour=w_start,
            window_end_hour=w_end,
            window_days=w_days,
            lookback=lookback,
            is_active=True,
        )
        db.add(rule)
        db.flush()  # populate rule.id before commit, without a separate round trip per row
        created_ids.append(rule.id)
    db.commit()
    return {"created": len(created_ids), "rule_ids": created_ids, "message": f"{len(created_ids)} rule(s) created"}


@router.get("/rules/{rule_id}/logs")
def get_rule_logs(
    rule_id: str,
    limit: int = Query(50, le=200),
    db: Session = Depends(get_db),
    current_user=Depends(get_current_active_user),
):
    rule = db.query(AutoPauseRule).filter(AutoPauseRule.id == rule_id).first()
    if not rule:
        raise HTTPException(404, "Rule not found")
    if current_user.allowed_account_ids() is not None:
        _assert_account_allowed(current_user, rule.adset.fb_account_id if rule.adset else None)
    logs = (
        db.query(AutoPauseRuleLog)
        .filter(AutoPauseRuleLog.rule_id == rule_id)
        .order_by(AutoPauseRuleLog.created_at.desc())
        .limit(limit)
        .all()
    )
    return [
        {
            "id": l.id,
            "scope": rule.scope or 'adset',
            "fb_ad_id": rule.fb_ad_id,
            "ad_name": rule.ad_name,
            "action": l.action,
            "metric": l.metric,
            "metric_value": float(l.metric_value) if l.metric_value is not None else None,
            "threshold": l.threshold,
            "spend": float(l.spend) if l.spend is not None else None,
            "result": l.result,
            "detail": l.detail,
            "created_at": l.created_at,
        }
        for l in logs
    ]


@router.patch("/rules/{rule_id}")
def update_rule(
    rule_id: str,
    body: RulePatch,
    db: Session = Depends(get_db),
    current_user=Depends(require_permission("campaigns:write")),
):
    rule = db.query(AutoPauseRule).filter(AutoPauseRule.id == rule_id).first()
    if not rule:
        raise HTTPException(404, "Rule not found")
    if current_user.allowed_account_ids() is not None:
        _assert_account_allowed(current_user, rule.adset.fb_account_id if rule.adset else None)
    if body.is_active is not None:
        rule.is_active = body.is_active
        if body.is_active:
            rule.last_check_note = None  # an old skip reason shouldn't greet a re-enabled rule
    # metric/operator were accepted by the frontend's edit form and silently
    # dropped here — RulePatch never declared these two fields, so Pydantic's
    # default extra="ignore" discarded them with no error, and the edit still
    # returned a "Rule updated" success toast. A genuinely silent data-loss bug
    # on the very feature meant to replace delete-and-recreate. Caught in
    # pre-push review; validated the same way create_rule validates them.
    if body.metric is not None or body.operator is not None:
        new_metric = body.metric if body.metric is not None else rule.metric
        new_operator = body.operator if body.operator is not None else rule.operator
        _validate_metric_operator(new_metric, new_operator)
        rule.metric = new_metric
        rule.operator = new_operator
    if body.threshold is not None:
        rule.threshold = body.threshold
    if body.min_spend is not None:
        rule.min_spend = body.min_spend
    # Only re-validate numbers when one of the fields they depend on was touched, so toggling
    # is_active on a legacy rule (e.g. min_spend 0) is never blocked by the new bounds.
    # Re-arming (is_active -> True) is validated too, so one toggle can't re-enable a legacy rule that
    # the bounds exist to prevent (e.g. ROAS < 50).
    if body.is_active is True or any(f is not None for f in (body.threshold, body.min_spend, body.metric, body.action)):
        _validate_rule_numbers(rule.metric, rule.threshold, rule.min_spend, body.action if body.action is not None else rule.action)
    # action/budget_adjust_pct are validated together — if either is being changed,
    # re-validate against the resulting combination, not just the new field alone
    # (e.g. patching budget_adjust_pct to null on a rule whose action is still
    # increase_budget must be rejected, not silently accepted).
    duplicate_fields_touched = any(f is not None for f in (
        body.duplicate_all_ads, body.duplicate_name_suffix,
        body.duplicate_append_number, body.duplicate_pause_original, body.duplicate_repeat,
    ))
    # Gate on scope OR fb_ad_id/ad_name alone, not just scope — a PATCH that only
    # retargets an existing ad-scoped rule to a different ad (fb_ad_id changed,
    # scope unchanged) previously matched neither this branch nor the
    # action/budget/duplicate branch below, so the API returned 200 while
    # rule.fb_ad_id silently kept its old value — the next _run_check would
    # evaluate/pause the WRONG ad while the operator believed they'd
    # retargeted it (pre-push review, HIGH — real spend-risk bug, not a
    # hypothetical, since it doesn't need scope to also change to trigger).
    scope_or_target_touched = body.scope is not None or body.fb_ad_id is not None or body.ad_name is not None
    if scope_or_target_touched and not (body.action is not None or body.budget_adjust_pct is not None or duplicate_fields_touched):
        new_scope = body.scope if body.scope is not None else (rule.scope or 'adset')
        _validate_action(rule.action, rule.budget_adjust_pct, new_scope)
        if new_scope == 'ad' and not (body.fb_ad_id or rule.fb_ad_id):
            raise HTTPException(400, "fb_ad_id is required for ad-scoped rules")
        rule.scope = new_scope
        if body.fb_ad_id is not None:
            rule.fb_ad_id = body.fb_ad_id
        if body.ad_name is not None:
            rule.ad_name = body.ad_name
    if body.action is not None or body.budget_adjust_pct is not None or duplicate_fields_touched:
        new_action = body.action if body.action is not None else rule.action
        new_pct = body.budget_adjust_pct if body.budget_adjust_pct is not None else rule.budget_adjust_pct
        new_scope = body.scope if body.scope is not None else (rule.scope or 'adset')
        _validate_action(new_action, new_pct, new_scope)
        if new_scope == 'ad' and not (body.fb_ad_id or rule.fb_ad_id):
            raise HTTPException(400, "fb_ad_id is required for ad-scoped rules")
        rule.action = new_action
        rule.scope = new_scope
        if body.fb_ad_id is not None:
            rule.fb_ad_id = body.fb_ad_id
        if body.ad_name is not None:
            rule.ad_name = body.ad_name
        rule.budget_adjust_pct = new_pct if new_action in PERCENT_ACTIONS else None
        if new_action == 'duplicate':
            rule.duplicate_all_ads = body.duplicate_all_ads if body.duplicate_all_ads is not None else (rule.duplicate_all_ads if rule.duplicate_all_ads is not None else True)
            rule.duplicate_name_suffix = body.duplicate_name_suffix if body.duplicate_name_suffix is not None else (rule.duplicate_name_suffix or '- Copy')
            rule.duplicate_append_number = body.duplicate_append_number if body.duplicate_append_number is not None else (rule.duplicate_append_number or False)
            rule.duplicate_pause_original = body.duplicate_pause_original if body.duplicate_pause_original is not None else (rule.duplicate_pause_original or False)
            rule.duplicate_repeat = body.duplicate_repeat if body.duplicate_repeat is not None else (rule.duplicate_repeat or False)
        else:
            rule.duplicate_all_ads = None
            rule.duplicate_name_suffix = None
            rule.duplicate_append_number = None
            rule.duplicate_pause_original = None
            rule.duplicate_repeat = None
    window_sent = {"window_start_hour", "window_end_hour", "window_days"} & body.model_fields_set
    if window_sent:
        # Unsent window fields keep their stored value; an explicit null clears that part.
        start = body.window_start_hour if "window_start_hour" in window_sent else rule.window_start_hour
        end = body.window_end_hour if "window_end_hour" in window_sent else rule.window_end_hour
        days = body.window_days if "window_days" in window_sent else _window_days_list(rule)
        rule.window_start_hour, rule.window_end_hour, rule.window_days = _normalize_window(start, end, days)
    if "lookback" in body.model_fields_set:
        # Explicit null resets to the default (last 7 days).
        rule.lookback = _normalize_lookback(body.lookback)
    db.commit()
    return {"message": "Rule updated"}


@router.delete("/rules/{rule_id}", status_code=204)
def delete_rule(
    rule_id: str,
    db: Session = Depends(get_db),
    current_user=Depends(require_permission("campaigns:write")),
):
    rule = db.query(AutoPauseRule).filter(AutoPauseRule.id == rule_id).first()
    if not rule:
        raise HTTPException(404, "Rule not found")
    if current_user.allowed_account_ids() is not None:
        _assert_account_allowed(current_user, rule.adset.fb_account_id if rule.adset else None)
    db.delete(rule)
    db.commit()


@router.get("/insights/{fb_adset_id}")
def get_insights(
    fb_adset_id: str,
    date_preset: str = Query("last_7d"),
    ad_account_id: Optional[str] = Query(None),
    db: Session = Depends(get_db),
    current_user=Depends(get_current_active_user),
):
    """Fetch live Meta Insights + cached RedTrack data for one ad set."""
    svc = FacebookService()
    svc.initialize()  # ensure svc.api is set so the resolver's Meta fallback works
    _assert_adset_allowed(current_user, fb_adset_id, db, svc)
    try:
        meta = svc.get_adset_insights(fb_adset_id, date_preset=date_preset)
    except RuntimeError as e:
        raise HTTPException(400, str(e))

    # Attach cached RedTrack data if available
    from app.models import RedTrackCache
    from datetime import date
    from app.services.redtrack_service import RedTrackService
    date_from_str, date_to_str = RedTrackService.preset_to_dates(date_preset)
    rt_row = (
        db.query(RedTrackCache)
        .filter(
            RedTrackCache.fb_adset_id == fb_adset_id,
            RedTrackCache.date_from == date.fromisoformat(date_from_str),
            RedTrackCache.date_to == date.fromisoformat(date_to_str),
        )
        .first()
    )
    rt = None
    if rt_row:
        rt = {
            "conversions":   rt_row.conversions,
            "revenue":       float(rt_row.revenue)  if rt_row.revenue  is not None else None,
            "cost":          float(rt_row.cost)      if rt_row.cost     is not None else None,
            "profit":        float(rt_row.profit)    if rt_row.profit   is not None else None,
            "roas":          float(rt_row.roas)      if rt_row.roas     is not None else None,
            "cpl":           float(rt_row.cpl)       if rt_row.cpl      is not None else None,
            "clicks":        rt_row.clicks,
            "quality_rate":  float(rt_row.quality_rate) if rt_row.quality_rate is not None else None,
            "synced_at":     rt_row.synced_at.isoformat() if rt_row.synced_at else None,
        }

    return {**meta, "redtrack": rt}


@router.get("/insights-bulk")
def get_insights_bulk(
    response: Response,
    ad_account_id: Optional[str] = Query(None),
    date_preset: str = Query("last_7d"),
    date_from: Optional[str] = Query(None),
    date_to: Optional[str] = Query(None),
    refresh: bool = Query(False),
    include_niche_summary: bool = Query(False),
    db: Session = Depends(get_db),
    current_user=Depends(get_current_active_user),
):
    """Fetch Meta Insights for ALL ad sets in a single API call, merged with
    cached RedTrack data. Returns a dict keyed by fb_adset_id.

    Accepts either date_preset OR explicit date_from/date_to (YYYY-MM-DD).
    Use this instead of calling /insights/{id} per row — dramatically faster.
    """
    ad_account_id = _resolve_scoped_default_account(current_user, ad_account_id)
    # Billable revenue (niche summary, and the Everflow revenue on BHM-offer accounts' rows) needs pnl:read.
    can_read_pnl = current_user.has_permission("pnl:read")
    if include_niche_summary and ad_account_id:
        norm = normalize_account_id(ad_account_id)
        # Only accounts we actually have ad sets for are worth warming (an arbitrary id would just fail every 5 min).
        if norm not in _recent_dashboard_accounts and db.query(FacebookAdSet.id).filter(FacebookAdSet.fb_account_id == norm).first() is None:
            pass
        else:
            _recent_dashboard_accounts[norm] = time.monotonic()
    result, pulled_at = build_insights_bulk(db, ad_account_id, date_preset, date_from, date_to, refresh, include_niche_summary, can_read_pnl, with_pulled_at=True)
    if response is not None and pulled_at:
        response.headers["X-Meta-Pulled-At"] = pulled_at
    return result


def build_insights_bulk(db, ad_account_id, date_preset="last_7d", date_from=None, date_to=None, refresh=False,
                        include_niche_summary=False, can_read_pnl=None, warm_ttl: Optional[int] = None,
                        with_pulled_at: bool = False):
    """The insights-bulk payload, shared by the endpoint and the Dashboard warm job. `warm_ttl` (scheduler
    only) refreshes the cache entry and lets it be served for that many seconds."""
    # Resolve before the Meta pull so an identical account/range can be served
    # from the short-lived cache without making any external request.
    from app.models import RedTrackCache
    from datetime import date
    from app.services.redtrack_service import RedTrackService
    if date_from and date_to:
        date_from_str, date_to_str = date_from, date_to
    else:
        date_from_str, date_to_str = RedTrackService.preset_to_dates(date_preset)

    from app.api.v1.pnl import _revenue_provider_for_account
    bhm_revenue_account = bool(ad_account_id) and _revenue_provider_for_account(ad_account_id) == "bhm_everflow"
    cache_key = (
        normalize_account_id(ad_account_id) if ad_account_id else ad_account_id,   # same key for "123" and "act_123"
        date_from_str,
        date_to_str,
        include_niche_summary,
        bool(can_read_pnl) if (include_niche_summary or bhm_revenue_account) else None,
    )
    cached = _read_insights_bulk_cache(cache_key, refresh or warm_ttl is not None)
    if cached is not None:
        return (cached, _insights_bulk_pulled_at.get(cache_key)) if with_pulled_at else cached
    request_started_at = time.monotonic()

    svc = FacebookService()
    try:
        bulk = svc.get_account_insights_bulk(
            ad_account_id=ad_account_id,
            # The niche table joins Meta and Everflow by the same explicit
            # Pacific calendar dates. Avoid letting Meta's account timezone
            # choose a different window for today/yesterday presets.
            # BHM-revenue accounts too: Everflow revenue is read for date_from_str..date_to_str, and Meta's own
            # last_Nd presets exclude today, which would set today's revenue against spend that leaves it out.
            date_preset=date_preset if not (include_niche_summary or bhm_revenue_account) else "custom",
            date_from=date_from if not (include_niche_summary or bhm_revenue_account) else date_from_str,
            date_to=date_to if not (include_niche_summary or bhm_revenue_account) else date_to_str,
            refresh=refresh,
        )
    except RuntimeError as e:
        raise HTTPException(400, str(e))

    # Attach all RedTrack cache rows in one query

    base_rt_query = (
        db.query(RedTrackCache)
        .filter(
            RedTrackCache.date_from == date.fromisoformat(date_from_str),
            RedTrackCache.date_to   == date.fromisoformat(date_to_str),
        )
    )
    cache_has_rows = base_rt_query.first() is not None
    rt_query = base_rt_query

    scoped_rt_adset_ids = None
    norm_account = normalize_account_id(ad_account_id) if ad_account_id else None
    if norm_account:
        local_ids = {
            row[0] for row in (
                db.query(FacebookAdSet.fb_adset_id)
                .filter(
                    FacebookAdSet.fb_account_id == norm_account,
                    FacebookAdSet.fb_adset_id.isnot(None),
                )
                .all()
            )
            if row[0]
        }
        scoped_rt_adset_ids = local_ids | set(bulk.keys())
        rt_query = rt_query.filter(RedTrackCache.fb_adset_id.in_(scoped_rt_adset_ids or ["__none__"]))

    rt_rows = rt_query.all()

    # Cache miss — fetch live from RedTrack and persist for future loads.
    # Wrapped in try/except: RT is supplementary — a RedTrack API error must
    # never crash the insights-bulk endpoint and wipe out Meta stats.
    if not cache_has_rows:
        try:
            rt_svc = RedTrackService()
            if rt_svc.is_configured():
                import uuid, logging as _log
                _logger = _log.getLogger(__name__)
                live = rt_svc.get_report_by_adset(date_from_str, date_to_str)
                if live:
                    _logger.info("RT live fetch for %s→%s: %d rows; caching.", date_from_str, date_to_str, len(live))
                    d_from = date.fromisoformat(date_from_str)
                    d_to   = date.fromisoformat(date_to_str)
                    # Wipe any stale rows for this range then insert fresh
                    db.query(RedTrackCache).filter(
                        RedTrackCache.date_from == d_from,
                        RedTrackCache.date_to   == d_to,
                    ).delete()
                    for fb_adset_id, metrics in live.items():
                        db.add(RedTrackCache(
                            id=str(uuid.uuid4()),
                            fb_adset_id=fb_adset_id,
                            date_from=d_from,
                            date_to=d_to,
                            **metrics,
                        ))
                    db.commit()
                    # Re-query so rt_rows is populated for the merge below
                    rt_query = (
                        db.query(RedTrackCache)
                        .filter(
                            RedTrackCache.date_from == d_from,
                            RedTrackCache.date_to   == d_to,
                        )
                    )
                    if scoped_rt_adset_ids is not None:
                        rt_query = rt_query.filter(RedTrackCache.fb_adset_id.in_(scoped_rt_adset_ids or ["__none__"]))
                    rt_rows = rt_query.all()
        except Exception as _rt_exc:
            import logging as _log
            _log.getLogger(__name__).warning(
                "RT live fetch failed for %s→%s (non-fatal): %s",
                date_from_str, date_to_str, _rt_exc
            )
            # rt_rows stays empty — Meta data still returned, RT column shows blank

    rt_by_adset = {}
    for rt in rt_rows:
        rt_by_adset[rt.fb_adset_id] = {
            "conversions":  rt.conversions,
            "revenue":      float(rt.revenue)      if rt.revenue      is not None else None,
            "cost":         float(rt.cost)          if rt.cost         is not None else None,
            "profit":       float(rt.profit)        if rt.profit       is not None else None,
            "roas":         float(rt.roas)          if rt.roas         is not None else None,
            "cpl":          float(rt.cpl)           if rt.cpl          is not None else None,
            "clicks":       rt.clicks,
            "quality_rate": float(rt.quality_rate)  if rt.quality_rate is not None else None,
            "synced_at":    rt.synced_at.isoformat() if rt.synced_at   else None,
        }

    # LoanDepot / Home Equity accounts (2026-11-30): RedTrack doesn't track these offers, so the rows read BHM's own
    # Everflow instead: the same per-ad-set revenue (sub3 = ad set id, internal affiliates, Eastern days) that the
    # P&L and the daily close use. It goes in the same `redtrack` slot the page already reads, tagged
    # source="everflow". If Everflow can't be read the slot stays empty ("--"), never $0.
    if bhm_revenue_account:
        rt_by_adset = {}
        if can_read_pnl:
            from app.services.proposal_service import RevenueUnavailable, revenue_by_adset_day
            total_spend = sum(float((m or {}).get("spend") or 0) for m in bulk.values())
            try:
                by_day = revenue_by_adset_day(db, ad_account_id, date.fromisoformat(date_from_str),
                                              date.fromisoformat(date_to_str), total_spend=total_spend)
            except RevenueUnavailable as exc:
                logger.warning("BHM Everflow row revenue unavailable for %s: %s", ad_account_id, exc)
            except Exception:   # a malformed row must blank revenue, never 500 the Meta stats
                logger.exception("BHM Everflow row revenue failed for %s", ad_account_id)
            else:
                # Only this account's ad sets (Meta rows + ones we've synced), as the P&L does.
                known = scoped_rt_adset_ids if scoped_rt_adset_ids is not None else set(bulk)
                ef_rev = {aid: sum(days.values()) for aid, days in by_day.items() if aid in known}
                for fb_adset_id in set(bulk) | set(ef_rev):
                    spend = float((bulk.get(fb_adset_id) or {}).get("spend") or 0)
                    revenue = round(ef_rev.get(fb_adset_id, 0.0), 2)
                    rt_by_adset[fb_adset_id] = {
                        "conversions": None, "revenue": revenue, "cost": None,
                        "profit": round(revenue - spend, 2),
                        "roas": round(revenue / spend, 4) if spend > 0 else None,
                        "cpl": None, "clicks": None, "quality_rate": None, "synced_at": None,
                        "source": "everflow",
                    }

    # Merge redtrack into each bulk row; also include adsets with no Meta spend
    result = {}
    for fb_adset_id, meta in bulk.items():
        result[fb_adset_id] = {**meta, "redtrack": rt_by_adset.get(fb_adset_id)}

    # Include RT-only adsets (edge case: RT has data, Meta row missing due to 0 spend)
    for fb_adset_id, rt in rt_by_adset.items():
        if fb_adset_id not in result:
            result[fb_adset_id] = {
                "spend": 0, "leads": 0, "cpl": None,
                "impressions": 0, "reach": 0, "frequency": 0,
                "clicks": 0, "ctr": 0, "revenue": None, "roas": None,
                "date_preset": date_preset,
                "redtrack": rt,
            }

    if include_niche_summary:
        account_id = normalize_account_id(ad_account_id) if ad_account_id else ad_account_id
        context_by_adset = {
            str(fb_adset_id): {"adset_name": adset_name or "", "campaign_name": campaign_name or ""}
            for fb_adset_id, adset_name, campaign_name in (
                db.query(FacebookAdSet.fb_adset_id, FacebookAdSet.name, FacebookCampaign.name)
                .join(FacebookCampaign, FacebookAdSet.campaign_id == FacebookCampaign.id)
                .filter(FacebookAdSet.fb_account_id == account_id)
                .all()
            )
            if fb_adset_id
        }

        revenue_status = "not_tracked"
        billable_by_adset: dict[str, float] = {}
        if can_read_pnl:
            from app.api.v1.pnl import _everflow_offer_names_for_account, _recover_macro_adsets, _revenue_provider_for_account, niche_revenue_status
            offer_names = _everflow_offer_names_for_account(account_id)
            if _revenue_provider_for_account(account_id) == "everflow" and offer_names:
                revenue_status = "unavailable"
                revenue_service = EverflowService()
                if revenue_service.is_configured():
                    try:
                        report = revenue_service.get_revenue_by_adset(
                            date_from_str,
                            date_to_str,
                            timezone_id=90,
                            offer_names=offer_names,
                            row_transform=lambda rows: _recover_macro_adsets(db, rows),
                        )
                        known_adset_ids = set(context_by_adset)
                        billable_by_adset = {
                            str(adset_id): float(metrics.get("revenue") or 0)
                            for adset_id, metrics in (report.get("adsets") or {}).items()
                            if str(adset_id) in known_adset_ids
                        }
                        revenue_status = niche_revenue_status(report, known_adset_ids, result, billable_by_adset)
                    except Exception as exc:
                        logger.warning("Bulk niche billable revenue unavailable for %s: %s", account_id, exc)

        for fb_adset_id, row in result.items():
            if not isinstance(row, dict):
                continue
            context = context_by_adset.get(str(fb_adset_id), {})
            adset_name = row.get("adset_name") or context.get("adset_name") or ""
            row["niche"] = _extract_niche(
                adset_name,
                context.get("campaign_name") or "",
                require_separator=True,
            ) or "General"
            row["billable_revenue"] = billable_by_adset.get(str(fb_adset_id)) if revenue_status in {"exact_adset_attributed", "partial"} else None
            row["niche_revenue_status"] = revenue_status

    _write_insights_bulk_cache(cache_key, result, request_started_at)
    pulled_at = datetime.now(timezone.utc).isoformat()
    _insights_bulk_pulled_at[cache_key] = pulled_at
    if warm_ttl is not None:
        _insights_bulk_ttl[cache_key] = warm_ttl
    else:
        _insights_bulk_ttl.pop(cache_key, None)   # long TTLs only for entries the warm job keeps refreshing
    return (result, pulled_at) if with_pulled_at else result


def recent_dashboard_accounts(window_seconds: int = 24 * 3600, limit: int = 4) -> list[str]:
    cutoff = time.monotonic() - window_seconds
    snapshot = list(_recent_dashboard_accounts.items())
    for account_id, t in snapshot:
        if t < cutoff:
            _recent_dashboard_accounts.pop(account_id, None)
    return [a for t, a in sorted(((t, a) for a, t in snapshot if t >= cutoff), reverse=True)[:limit]]


def warm_dashboard_insights(db, accounts: list[str], presets: list[tuple[str, int]]) -> dict:
    """Scheduler: pre-build the Dashboard's insights for each account and (preset, ttl), for both
    revenue-permission variants (the Meta pull is shared between them via FacebookService's cache).
    Never raises; returns per-key outcomes for the log."""
    out = {}
    for account_id in accounts:
        if _warm_backoff_until.get(account_id, 0) > time.monotonic():
            out[f"{account_id}:*"] = "skipped: Meta throttled recently"
            continue
        for preset, ttl in presets:
            for can_read_pnl in (True, False):
                key = f"{account_id}:{preset}:{'pnl' if can_read_pnl else 'nopnl'}"
                try:
                    build_insights_bulk(db, account_id, preset, None, None, False, True, can_read_pnl, warm_ttl=ttl)
                    out[key] = "ok"
                except Exception as exc:
                    try:
                        db.rollback()
                    except Exception:
                        pass
                    text = str(exc)
                    out[key] = f"failed: {text[:120]}"
                    if any(m in text.lower() for m in ("request limit", "too many calls", "(#17)", "(#4)", "code 17", "rate limit")):
                        # Never keep poking a throttled account: Campaign Performance and pauses need that budget.
                        _warm_backoff_until[account_id] = time.monotonic() + WARM_THROTTLE_BACKOFF_SECONDS
    return out


@router.get('/state-performance')
def get_state_performance(
    campaign_id: str = Query(..., min_length=1),
    ad_account_id: Optional[str] = Query(None),
    date_preset: str = Query('last_7d'),
    date_from: Optional[str] = Query(None),
    date_to: Optional[str] = Query(None),
    db: Session = Depends(get_db),
    current_user=Depends(get_current_active_user),
):
    """Read-only Meta state breakdown for one campaign and date window.

    Revenue is intentionally absent: the app's attribution sources are not
    state-granular, so this endpoint must not suggest state-level ROAS/profit.
    """
    ad_account_id = _resolve_scoped_default_account(current_user, ad_account_id)
    _assert_account_allowed(current_user, ad_account_id)
    _assert_campaign_allowed(current_user, campaign_id, db)
    if bool(date_from) != bool(date_to):
        raise HTTPException(400, 'Provide both date_from and date_to for a custom range.')
    try:
        states = FacebookService().get_campaign_state_insights(
            campaign_id=campaign_id,
            ad_account_id=ad_account_id,
            date_preset=date_preset,
            date_from=date_from,
            date_to=date_to,
        )
    except RuntimeError as exc:
        # Meta delivery reads can time out or be temporarily unavailable;
        # that is upstream availability, not a malformed buyer request.
        raise HTTPException(502, str(exc)) from exc

    total_spend = sum(row['spend'] for row in states)
    total_leads = sum(row['leads'] for row in states)
    blended_cpl = round(total_spend / total_leads, 2) if total_leads else None
    # A flag is evidence, never an automatic state exclusion. Require meaningful
    # spend and a 50% CPL gap so one low-volume lead cannot look like a verdict.
    for row in states:
        row['spend_share'] = round(row['spend'] / total_spend, 4) if total_spend else 0
        row['is_dragging'] = bool(
            blended_cpl is not None
            and row['spend'] >= 50
            and row['leads'] >= 2
            and row['cpl'] is not None
            and row['cpl'] >= blended_cpl * 1.5
        )
    return {
        'campaign_id': campaign_id,
        'date_preset': date_preset,
        'date_from': date_from,
        'date_to': date_to,
        'source': 'Meta Insights delivery breakdown',
        'revenue_available': False,
        'blended_cpl': blended_cpl,
        'total_spend': round(total_spend, 2),
        'total_leads': total_leads,
        'states': states,
    }


@router.get("/ads-bulk")
def get_ads_bulk(
    ad_account_id: Optional[str] = Query(None),
    date_preset: str = Query("last_7d"),
    date_from: Optional[str] = Query(None),
    date_to: Optional[str] = Query(None),
    include_all: bool = Query(False),
    include_status: bool = Query(False),
    db: Session = Depends(get_db),
    current_user=Depends(get_current_active_user),
):
    """Fetch Meta Insights for ALL ads in a single API call.

    Accepts either date_preset OR explicit date_from/date_to (YYYY-MM-DD).
    Returns a dict keyed by fb_adset_id → list of ads sorted by spend desc:
      { fb_adset_id: [ { ad_id, ad_name, spend, leads, cpl, impressions, clicks, ctr, roas } ] }
    """
    ad_account_id = _resolve_scoped_default_account(current_user, ad_account_id)
    svc = FacebookService()
    try:
        # Same short-lived cache the adset bulk endpoint uses: expanding several ad sets or
        # navigating back reuses the Meta result instead of re-paginating every ad.
        cache_key = ('ads-bulk', ad_account_id, date_preset, date_from, date_to)
        started = time.monotonic()
        result = _read_insights_bulk_cache(cache_key, False)
        if result is None:
            result = svc.get_account_ads_insights_bulk(
                ad_account_id=ad_account_id,
                date_preset=date_preset,
                date_from=date_from,
                date_to=date_to,
            )
            _write_insights_bulk_cache(cache_key, result, started)
        if include_all:
            # Insights omits ads with no delivery in the requested period. Add
            # the ACTIVE/PAUSED inventory so a paused or zero-spend ad can still
            # be selected as a rule target; its metrics remain zero/null until it
            # has delivery. This is one account-level metadata call, not one call
            # per ad or ad set.
            for ad in svc.get_account_ads_with_creative(ad_account_id=ad_account_id, include_empty=True):
                adset_id = ad.get('fb_adset_id')
                ad_id = ad.get('fb_ad_id')
                if not adset_id or not ad_id:
                    continue
                rows = result.setdefault(adset_id, [])
                if any(row.get('ad_id') == ad_id for row in rows):
                    continue
                rows.append({
                    'ad_id': ad_id,
                    'ad_name': ad.get('ad_name') or ad_id,
                    'spend': 0,
                    'leads': 0,
                    'cpl': None,
                    'impressions': 0,
                    'clicks': 0,
                    'ctr': 0,
                    'roas': None,
                })
            for rows in result.values():
                rows.sort(key=lambda row: row.get('spend', 0), reverse=True)
        if include_status:
            # Insights rows carry no delivery status, so the UI used to render EVERY ad as ACTIVE
            # (a paused ad showed "Pause"). One account-level read adds real status; ads Meta
            # doesn't return (parent paused, archived) or a failed read stay status=None = UNKNOWN.
            try:
                # 60s cache per account: the call is sequential after insights and, on a big account on a
                # throttled ad account, repeated page loads would otherwise each pay it again.
                cached = _ad_status_cache.get(ad_account_id)
                if cached and (time.time() - cached[0]) < 60:
                    statuses = cached[1]
                else:
                    # Unfiltered pagination has no natural bound on huge accounts and ads-bulk runs on a
                    # single worker, so cap it: a timeout degrades to "status unknown", never a hung page.
                    from concurrent.futures import ThreadPoolExecutor
                    _ex = ThreadPoolExecutor(max_workers=1)
                    try:
                        statuses = _ex.submit(svc.get_account_ad_statuses, ad_account_id=ad_account_id).result(timeout=25)
                    finally:
                        _ex.shutdown(wait=False)
                    _ad_status_cache[ad_account_id] = (time.time(), statuses)
            except Exception as exc:
                logger.warning("ads-bulk: ad status lookup failed, rows left as unknown: %s", exc)
                statuses = {}
            for rows in result.values():
                for row in rows:
                    info = statuses.get(str(row.get('ad_id')))
                    row['status'] = info.get('status') if info else None
                    row['effective_status'] = info.get('effective_status') if info else None

        # Meta supplies delivery results, while the launcher owns the durable
        # source context. Merge only records from this account and only for ads
        # already present in Meta's insight response; no additional Meta call or
        # fallback matching by name is allowed.
        # Provenance is decoration on top of Meta's numbers: if this lookup fails
        # (DB hiccup, migration not applied yet) the ads table must still load.
        try:
            visible_ad_ids = {
                str(row.get('ad_id'))
                for rows in result.values()
                for row in rows
                if row.get('ad_id')
            }
            if visible_ad_ids:
                local_rows = (
                    db.query(
                        FacebookAd.fb_ad_id,
                        FacebookAd.creative_name,
                        FacebookAd.source_type,
                        FacebookAd.source_category,
                        FacebookAdSet.fb_account_id,
                    )
                    .join(FacebookAdSet, FacebookAd.adset_id == FacebookAdSet.id)
                    .filter(FacebookAd.fb_ad_id.in_(visible_ad_ids))
                    .all()
                )
                account_id = normalize_account_id(ad_account_id)
                launch_context = {
                    str(row.fb_ad_id): {
                        'source_type': row.source_type,
                        'source_category': row.source_category,
                        'source_file_name': row.creative_name,
                    }
                    for row in local_rows
                    if normalize_account_id(row.fb_account_id) == account_id
                }
                for rows in result.values():
                    for row in rows:
                        context = launch_context.get(str(row.get('ad_id')))
                        if context:
                            row['launch_context'] = context
        except Exception as exc:
            logger.warning("ads-bulk: Drive launch context lookup failed, returning rows without it: %s", exc)
            db.rollback()
        return result
    except RuntimeError as e:
        raise HTTPException(400, str(e))


@router.get("/insights-raw/{fb_adset_id}")
def get_insights_raw(
    fb_adset_id: str,
    date_preset: str = Query("last_7d"),
    db: Session = Depends(get_db),
    current_user=Depends(get_current_active_user),
):
    """Return the unprocessed Meta Insights API response for debugging.
    Shows every action type, action_value, and field exactly as Meta returns it.
    """
    from facebook_business.adobjects.adset import AdSet
    from facebook_business.exceptions import FacebookRequestError

    svc = FacebookService()
    svc.initialize()
    _assert_adset_allowed(current_user, fb_adset_id, db, svc)

    adset = AdSet(fbid=fb_adset_id)
    fields = [
        'spend', 'impressions', 'reach', 'frequency',
        'clicks', 'ctr',
        'actions', 'action_values',
        'cost_per_action_type',
        'purchase_roas',
    ]
    try:
        results = adset.get_insights(fields=fields, params={'date_preset': date_preset})
    except FacebookRequestError as e:
        body = e.body() if hasattr(e, 'body') and callable(e.body) else {}
        raise HTTPException(400, str(body))

    if not results:
        return {"message": "No data returned for this ad set / date range", "fb_adset_id": fb_adset_id}

    row = dict(results[0])
    return {
        "fb_adset_id": fb_adset_id,
        "date_preset": date_preset,
        "raw": row,
        # Pull out the key arrays for easy reading
        "actions": row.get("actions", []),
        "action_values": row.get("action_values", []),
        "cost_per_action_type": row.get("cost_per_action_type", []),
        "purchase_roas": row.get("purchase_roas", []),
    }


def _skip_note(rule, now, note: str) -> None:
    """Record that this cycle looked at the rule but didn't judge it, and why (shown on the rule row)."""
    rule.last_checked_at = now
    rule.last_check_note = note[:255]


@router.get("/account-timezone")
def account_timezone(
    ad_account_id: str = Query(...),
    current_user=Depends(get_current_active_user),
):
    """The ad account's Meta timezone, so the time-window form can name the clock it runs on.
    Same 6-hour cache as the check itself; a failed lookup returns null instead of an error."""
    _assert_account_allowed(current_user, ad_account_id)
    acct = normalize_account_id(ad_account_id)
    if not acct or not re.fullmatch(r"act_\d+", acct):
        raise HTTPException(422, "ad_account_id must be a Meta ad account id")
    try:
        from app.api.v1.intelligence import _get_account_timezone_cached
        svc = FacebookService()
        svc.initialize()
        tz_name = _get_account_timezone_cached(svc._get_account(acct), acct)
    except Exception as e:
        logger.error("Account timezone lookup failed for %s: %s", acct, e)
        tz_name = None
    return {"ad_account_id": acct, "timezone_name": tz_name}


@router.post("/check")
def check_and_enforce(
    ad_account_id: Optional[str] = Query(None),
    db: Session = Depends(get_db),
    current_user=Depends(get_current_active_user),
):
    """Evaluate all active rules. Pause ad sets that breach their threshold.
    Returns a summary of actions taken.

    The manual HTTP trigger is superuser-only: _run_check evaluates rules
    system-wide (across all accounts), so a scoped user must not be able to
    pause ad sets outside their accounts. The APScheduler path calls _run_check
    directly and is unaffected.
    """
    if not getattr(current_user, "is_superuser", False):
        raise HTTPException(status_code=403, detail="Only admins can run the enforcement check manually.")
    return _run_check(db, ad_account_id=ad_account_id)


def _run_check(db: Session, ad_account_id: Optional[str] = None) -> dict:
    """Core enforcement logic — called by endpoint and by APScheduler.

    Uses a bulk Meta API call per account instead of one call per rule to
    avoid N×latency when many rules are active.
    """
    rules_query = db.query(AutoPauseRule).filter(AutoPauseRule.is_active == True)
    if ad_account_id:
        rules_query = rules_query.join(
            FacebookAdSet, AutoPauseRule.adset_id == FacebookAdSet.id
        ).filter(FacebookAdSet.fb_account_id == normalize_account_id(ad_account_id))
    rules = rules_query.all()

    paused = []
    notified = []
    budget_adjusted = []
    bid_adjusted = []
    duplicated = []
    skipped = []
    errors = []
    now = datetime.now(timezone.utc)

    svc = FacebookService()

    # Auto-pause rules can span multiple Meta ad accounts, but a single bulk
    # insights call only ever covers ONE account (Meta's Insights API is
    # account-scoped). The scheduler's production path (main.py's
    # scheduled_check) calls _run_check(db) with no ad_account_id at all —
    # previously that meant every rule outside the service's single
    # configured default account was silently skipped as "not in bulk
    # results" and never actually evaluated, every 30 minutes, forever
    # (audit finding 2026-08-21). Fetch bulk insights once per DISTINCT
    # account represented among the active rules instead of once total.
    #
    # Each rule is judged on its own lookback (today / last 3 days / last 7 days), so the
    # fetches are keyed by (account, lookback): one bulk call per pair actually in use.
    def _rule_account(rule):
        return ad_account_id if ad_account_id else (rule.adset.fb_account_id or None)

    target_keys = sorted(
        {(_rule_account(rule), _rule_lookback(rule)) for rule in rules if rule.adset and rule.adset.fb_adset_id},
        key=lambda k: (k[0] or '', k[1]),
    )
    if not target_keys:
        target_keys = [(ad_account_id, DEFAULT_LOOKBACK)]

    bulk_insights = {}       # (account, lookback) -> {fb_adset_id: insights}
    bulk_ads_insights = {}   # (account, lookback) -> {fb_adset_id: [ad insights]}
    failed_accounts = set()  # (account, lookback) pairs whose bulk ad set fetch failed
    failed_ads_accounts = set()
    for account, lookback in target_keys:
        try:
            # refresh: pause/budget decisions always read Meta now (the result still warms the shared cache).
            bulk_insights[(account, lookback)] = svc.get_account_insights_bulk(
                ad_account_id=account, date_preset=lookback, refresh=True)
        except Exception as e:
            logger.error("Bulk insights fetch failed for account %s (%s): %s", account or "(default)", lookback, e)
            failed_accounts.add((account, lookback))
    # `rules` is already filtered to `ad_account_id`'s own rules when that param
    # is given (see rules_query above), so checking it directly here — rather
    # than unconditionally using [ad_account_id] — is enough to tell whether
    # this account actually has any ad-scoped rules at all. The prior version
    # fired a full extra get_account_ads_insights_bulk call on every
    # per-account check regardless, which is exactly the kind of avoidable API
    # volume that caused the 09-13 Marketing API Access Tier rejection
    # (project_adbuilder_meta_app_review_rejection) — pre-push review, MEDIUM.
    ad_rule_keys = sorted(
        {(_rule_account(rule), _rule_lookback(rule)) for rule in rules
         if (rule.scope or 'adset') == 'ad' and rule.adset},
        key=lambda k: (k[0] or '', k[1]),
    )
    for account, lookback in ad_rule_keys:
        try:
            bulk_ads_insights[(account, lookback)] = svc.get_account_ads_insights_bulk(
                ad_account_id=account, date_preset=lookback)
        except Exception as e:
            logger.error("Bulk ad insights fetch failed for account %s (%s): %s", account or "(default)", lookback, e)
            failed_ads_accounts.add((account, lookback))

    for acct, lookback in sorted(failed_accounts | failed_ads_accounts, key=lambda k: (k[0] or '', k[1])):
        errors.append({"error": f"Meta insights fetch failed for account {acct or '(default)'} ({LOOKBACK_LABELS[lookback]}) — falling back to per-ad-set reads where possible; ad-scoped rules on it were skipped this cycle"})

    # Time windows are in each ad account's own timezone. Only accounts with a windowed rule pay for the
    # (cached) lookup; if it fails, those rules are skipped this cycle rather than acting at the wrong hour.
    account_tz = {}
    for acct in sorted({(r.adset.fb_account_id or None) for r in rules if r.adset and _has_window(r)}, key=lambda a: a or ''):
        try:
            from zoneinfo import ZoneInfo
            from app.api.v1.intelligence import _get_account_timezone_cached
            tz_name = _get_account_timezone_cached(svc._get_account(acct), acct)
            account_tz[acct] = ZoneInfo(tz_name) if tz_name else None
        except Exception as e:
            logger.error("Account timezone lookup failed for %s: %s", acct or "(default)", e)
            account_tz[acct] = None
        if account_tz[acct] is None:
            errors.append({"error": f"Couldn't read the timezone for account {acct or '(default)'}; its time-window rules were skipped this cycle"})

    for rule in rules:
        adset = rule.adset
        if not adset or not adset.fb_adset_id:
            skipped.append({"rule_id": rule.id, "reason": "no fb_adset_id"})
            continue

        if _has_window(rule):
            tz = account_tz.get(adset.fb_account_id or None)
            if tz is None:
                _skip_note(rule, now, "Skipped: couldn't read the ad account's timezone, so its time window can't be checked")
                skipped.append({"rule_id": rule.id, "adset": adset.name, "reason": "account timezone unavailable"})
                db.commit()
                continue
            if not _in_window(rule, now.astimezone(tz)):
                _skip_note(rule, now, f"Skipped: outside its time window ({_window_label(rule)})")
                skipped.append({"rule_id": rule.id, "adset": adset.name, "reason": f"outside its time window ({_window_label(rule)})"})
                db.commit()
                continue

        rule_scope = rule.scope or 'adset'

        if rule_scope == 'ad' and rule.action not in {'pause', 'notify'}:
            msg = f"Action {rule.action!r} is not supported for ad-scoped rules"
            rule.is_active = False
            rule.trigger_reason = f"Disabled — {msg}"
            errors.append({"rule_id": rule.id, "adset": adset.name, "ad": rule.ad_name or rule.fb_ad_id, "error": msg})
            db.commit()
            continue

        # Skip if already paused locally. Pausing the parent makes an ad-level
        # rule non-actionable too, and avoids an unnecessary Meta call.
        if adset.status == 'PAUSED':
            _skip_note(rule, now, "Skipped: the ad set is already paused")
            skipped.append({"rule_id": rule.id, "adset": adset.name, "reason": "already paused"})
            db.commit()
            continue

        rule_lookback = _rule_lookback(rule)
        fetch_key = (_rule_account(rule), rule_lookback)
        try:
            if rule_scope == 'ad':
                ad_matches = bulk_ads_insights.get(fetch_key, {}).get(adset.fb_adset_id, [])
                insights = next((item for item in ad_matches if item.get('ad_id') == rule.fb_ad_id), None)
                if insights is None:
                    reason = "ad insights unavailable" if fetch_key in failed_ads_accounts else "ad not in bulk results"
                    if fetch_key not in failed_ads_accounts:  # a Meta read error leaves the row alone
                        _skip_note(rule, now, "Skipped: Meta didn't return data for this ad")
                        db.commit()
                    skipped.append({"rule_id": rule.id, "adset": adset.name, "ad": rule.ad_name or rule.fb_ad_id, "reason": reason})
                    continue
            else:
                insights = bulk_insights.get(fetch_key, {}).get(adset.fb_adset_id)
            if insights is None:
                if fetch_key in failed_accounts:
                    # That account's bulk fetch failed outright — fall back to
                    # a live per-adset call rather than skipping the rule.
                    insights = svc.get_adset_insights(adset.fb_adset_id, date_preset=rule_lookback)
                else:
                    _skip_note(rule, now, "Skipped: Meta didn't return data for this ad set (no delivery in the window?)")
                    db.commit()
                    skipped.append({"rule_id": rule.id, "adset": adset.name, "reason": "not in bulk results"})
                    continue
        except Exception as e:
            logger.error("Insights fetch failed for %s: %s", adset.fb_adset_id, e)
            errors.append({"rule_id": rule.id, "adset": adset.name, "error": str(e)})
            continue

        rule.last_checked_at = now
        spend = insights.get('spend', 0)

        # Don't fire until minimum spend threshold is met
        # Non-notify rules never act below $1 of spend, even legacy rows saved with min_spend 0.
        effective_min = rule.min_spend if rule.action == 'notify' else max(rule.min_spend or 0, 1)
        if spend < effective_min:
            _skip_note(rule, now, f"Skipped: spend ${float(spend):.2f} is below the ${effective_min} minimum ({LOOKBACK_LABELS[rule_lookback]})")
            skipped.append({
                "rule_id": rule.id,
                "adset": adset.name,
                "reason": f"spend ${spend} < min ${rule.min_spend}"
            })
            db.commit()
            continue

        metric_value = _get_metric_value(insights, rule.metric)
        if (
            metric_value is None and rule.metric == 'cpl' and rule.operator == 'greater_than'
            and insights.get('leads') == 0 and not insights.get('roas')
            and spend >= 2 * rule.threshold
            # Not on 'today': same-day leads can report hours late, so zero leads so far isn't proof.
            and _rule_lookback(rule) != 'today'
        ):
            # Spend at 2x the CPL threshold with zero leads (and no purchase/ROAS signal, so a
            # converting purchase ad set isn't caught, and a margin over attribution lag) is the worst
            # CPL case, not "no data". Treat the spend as the cost-per-lead floor so the rule can fire.
            metric_value = float(spend)
        if metric_value is None:
            _skip_note(rule, now, f"Skipped: no {rule.metric.upper()} data yet ({LOOKBACK_LABELS[rule_lookback]})")
            skipped.append({
                "rule_id": rule.id,
                "adset": adset.name,
                "reason": f"no {rule.metric} data yet"
            })
            db.commit()
            continue

        rule.last_check_note = None  # judged normally this cycle
        breached = _evaluate_rule(metric_value, rule.operator, rule.threshold)

        if breached:
            op_label = '>' if rule.operator == 'greater_than' else '<'
            reason = (
                f"{rule.metric.upper()} {_fmt_threshold(rule.metric, metric_value)} "
                f"{op_label} threshold {_fmt_threshold(rule.metric, rule.threshold)} "
                f"(spend ${spend:.2f}, {LOOKBACK_LABELS[_rule_lookback(rule)]})"
            )

            def _log(result: str, detail: Optional[str] = None):
                # Append-only audit trail across ALL action types — distinct from
                # rule.triggered_at/trigger_reason below, which only remember the
                # most recent fire per rule and get overwritten on the next one.
                db.add(AutoPauseRuleLog(
                    rule_id=rule.id,
                    adset_id=adset.id,
                    fb_adset_id=adset.fb_adset_id,
                    action=rule.action,
                    metric=rule.metric,
                    metric_value=metric_value,
                    threshold=rule.threshold,
                    spend=spend,
                    result=result,
                    detail=detail,
                ))

            if rule.action == 'pause':
                try:
                    if rule_scope == 'ad':
                        svc.update_ad_status(rule.fb_ad_id, 'PAUSED')
                        detail = f"Ad paused ({rule.ad_name or rule.fb_ad_id})"
                    else:
                        svc.update_adset_status(adset.fb_adset_id, 'PAUSED')
                        adset.status = 'PAUSED'
                        detail = 'Ad set paused'
                    rule.triggered_at = now
                    rule.trigger_reason = reason
                    rule.is_active = False   # disable rule after firing (prevent re-fire)
                    _log('success', detail)
                    db.commit()
                    paused.append({"adset": adset.name, "ad": rule.ad_name or rule.fb_ad_id if rule_scope == 'ad' else None, "fb_adset_id": adset.fb_adset_id, "fb_ad_id": rule.fb_ad_id if rule_scope == 'ad' else None, "scope": rule_scope, "reason": reason})
                    logger.info("AUTO-PAUSED %s %s — %s", 'ad' if rule_scope == 'ad' else 'adset', rule.fb_ad_id if rule_scope == 'ad' else adset.fb_adset_id, reason)
                    # detail (computed above) distinguishes "Ad paused (name)" from
                    # "Ad set paused" — omitting it here meant every ad-scoped pause
                    # alert read as a generic ad-set pause with no way to tell Joel
                    # actually paused one ad, not the whole set (pre-push review, HIGH).
                    send_rule_action_alert(action='pause', adset_name=adset.name, fb_adset_id=adset.fb_adset_id, reason=reason, detail=detail)
                except Exception as e:
                    # A rule whose target no longer exists (deleted/archived) can never succeed;
                    # retrying every 30 minutes forever while the UI shows it as "armed" is worse
                    # than disabling it loudly. Throttles/transient errors keep the rule active.
                    if _is_object_missing_error(e) and _target_confirmed_gone(svc, rule_scope, adset.fb_adset_id):
                        rule.is_active = False
                        _log('error', f"Rule disabled — ad set is DELETED/ARCHIVED in Meta: {e}")
                        errors.append({"adset": adset.name, "error": f"Rule disabled (ad set deleted/archived in Meta): {e}"})
                        try:
                            send_rule_action_alert(action='pause', adset_name=adset.name, fb_adset_id=adset.fb_adset_id, reason=reason, detail=f"RULE DISABLED — this ad set is deleted or archived in Meta, so the rule can no longer act: {e}")
                        except Exception:
                            logger.exception("Could not send rule-disabled alert")
                    else:
                        _log('error', str(e))
                        errors.append({"adset": adset.name, "error": str(e)})
                    db.commit()

            elif rule.action == 'notify':
                # Notify-only: no state change on the ad set or the rule itself, so
                # it can notify again on the next check if the breach continues —
                # unlike pause/budget actions, re-firing here is the intended
                # behavior, not something to guard against. But with no cooldown at
                # all, a breach that persists for days pings Slack every 30 minutes
                # forever — real alert-fatigue risk (pre-push review P1) right when
                # a budget-rule alert on the same channel actually matters. Skip
                # re-notifying within NOTIFY_COOLDOWN inside a still-active breach;
                # last_checked_at is still updated above so the rule visibly isn't stalled.
                cooled_down = rule.triggered_at is None or (now - rule.triggered_at) >= NOTIFY_COOLDOWN
                if cooled_down:
                    rule.triggered_at = now
                    rule.trigger_reason = reason
                    # Same reasoning as the pause branch above — without this, an
                    # ad-scoped notify alert is indistinguishable from an ad-set one.
                    notify_detail = f"Ad: {rule.ad_name or rule.fb_ad_id}" if rule_scope == 'ad' else None
                    _log('success', 'Notification sent')
                    db.commit()
                    notified.append({"adset": adset.name, "ad": rule.ad_name or rule.fb_ad_id if rule_scope == 'ad' else None, "fb_adset_id": adset.fb_adset_id, "fb_ad_id": rule.fb_ad_id if rule_scope == 'ad' else None, "scope": rule_scope, "reason": reason})
                    logger.info("NOTIFY rule fired for adset %s — %s", adset.name, reason)
                    try:
                        send_rule_action_alert(action='notify', adset_name=adset.name, fb_adset_id=adset.fb_adset_id, reason=reason, detail=notify_detail)
                    except Exception:
                        logger.exception("Notify alert failed for rule %s", rule.id)
                else:
                    skipped.append({
                        "rule_id": rule.id, "adset": adset.name,
                        "reason": f"notify cooldown active ({NOTIFY_COOLDOWN_HOURS}h) — still breached: {reason}"
                    })
                    db.commit()

            elif rule.action in ('increase_budget', 'decrease_budget', 'increase_bid', 'decrease_bid'):
                # Bid actions share this branch with budget actions — same percent-adjust
                # shape, same {level, field, old_cents, new_cents} result, same reporting.
                # Not worth a separate ~30-line copy for what's otherwise identical logic
                # (Phase 2, AdBuilder-BulkRules-Feature-Brief.md §8.1).
                is_bid = rule.action in ('increase_bid', 'decrease_bid')
                percent_change = rule.budget_adjust_pct if rule.action in ('increase_budget', 'increase_bid') else -rule.budget_adjust_pct
                if rule.action.startswith('increase_'):
                    # Never raise spend on something that isn't delivering: the local status can be stale.
                    try:
                        live = svc.get_adset_status(adset.fb_adset_id)
                        live_state = live.get('effective_status') or live.get('status')
                    except Exception as e:
                        skipped.append({"rule_id": rule.id, "adset": adset.name, "reason": f"live status unavailable, increase not applied: {e}"})
                        db.commit()
                        continue
                    if live_state != 'ACTIVE':
                        skipped.append({"rule_id": rule.id, "adset": adset.name, "reason": f"live status is {live_state}, increase not applied"})
                        db.commit()
                        continue
                if not _claim_rule(db, rule):
                    skipped.append({"rule_id": rule.id, "adset": adset.name, "reason": "already handled by another run"})
                    continue
                write_done = False
                try:
                    if is_bid:
                        adjust_result = svc.adjust_adset_bid_by_percent(adset.fb_adset_id, percent_change)
                    else:
                        adjust_result = svc.adjust_adset_budget_by_percent(adset.fb_adset_id, percent_change)
                    write_done = True
                    # Explicit about WHERE the money moved — never let a campaign-level
                    # (CBO) adjustment read identically to an ad-set-level one. This
                    # only fires when the ad set is the sole active one in its CBO
                    # campaign (facebook_service.py refuses otherwise), but Joel should
                    # still see that it was the shared campaign budget that changed,
                    # not something scoped just to this ad set.
                    scope_note = (
                        " (CBO campaign budget, shared with this ad set)"
                        if adjust_result['level'] == 'campaign' else ""
                    )
                    detail = (
                        f"{adjust_result['level']} {adjust_result['field']}{scope_note} "
                        f"${adjust_result['old_cents'] / 100:.2f} → ${adjust_result['new_cents'] / 100:.2f}"
                    )
                    rule.triggered_at = now
                    rule.trigger_reason = reason
                    # Disable after firing, same as pause — an unattended rule that
                    # kept compounding a budget/bid change every 30 minutes without a
                    # human look would be a real money-risk, not a convenience.
                    rule.is_active = False
                    _log('success', detail)
                    db.commit()
                    (bid_adjusted if is_bid else budget_adjusted).append(
                        {"adset": adset.name, "fb_adset_id": adset.fb_adset_id, "reason": reason, "detail": detail}
                    )
                    logger.info("%s %s adset %s — %s (%s)", 'BID' if is_bid else 'BUDGET', rule.action, adset.name, reason, detail)
                    send_rule_action_alert(action=rule.action, adset_name=adset.name, fb_adset_id=adset.fb_adset_id, reason=reason, detail=detail)
                except Exception as e:
                    # A bid rule against an ad set with no bid_amount set (most BHM ad
                    # sets run LOWEST_COST_WITHOUT_CAP — see adjust_adset_bid_by_percent's
                    # docstring) is a PERMANENT condition, not a transient API hiccup —
                    # without this check it would retry silently every 30 minutes
                    # forever, showing a green "Active" pill with no visible error state
                    # short of clicking into fire history (joel-perspective P0). Detect
                    # the specific refusal message and disable the rule instead of
                    # leaving it spinning; anything else (a real transient Meta error,
                    # rate limit, etc.) still retries as before.
                    permanent = 'no bid_amount set' in str(e) or 'no budget field' in str(e) or 'safety ceiling' in str(e)
                    if permanent:
                        rule.trigger_reason = f"Disabled — not actionable: {e}"
                        try:
                            send_rule_action_alert(action=rule.action, adset_name=adset.name, fb_adset_id=adset.fb_adset_id, reason=reason, detail=f"RULE DISABLED — {e}")
                        except Exception:
                            logger.exception("Could not send rule-disabled alert")
                    elif not write_done:
                        rule.is_active = True   # claimed above; nothing was written, so re-arm for the next check
                        rule.trigger_reason = None
                    # write_done: the Meta change landed — stay disabled so it can't compound
                    _log('error', str(e))
                    db.commit()
                    errors.append({"adset": adset.name, "error": str(e)})

            elif rule.action == 'duplicate':
                # Repeat-enabled duplicate rules stay active (is_active never flips
                # to False below), so — unlike every other action here — this branch
                # must gate on a real cooldown or it creates a brand-new real ad set
                # (and, unless "empty" is chosen, a full new batch of ads) on Meta
                # every single 30-minute check for as long as the breach persists.
                # Mirrors notify's cooldown structure exactly (a prior version of
                # this comment claimed that without actually implementing it —
                # caught in pre-push review). One-shot (non-repeat) rules have no
                # `triggered_at` yet the first time they breach, so this never blocks
                # their one real fire; only a repeat rule that already fired within
                # the window gets skipped.
                cooled_down = not rule.duplicate_repeat or rule.triggered_at is None or \
                    (now - rule.triggered_at) >= DUPLICATE_REPEAT_COOLDOWN
                if not cooled_down:
                    skipped.append({
                        "rule_id": rule.id, "adset": adset.name,
                        "reason": f"duplicate repeat cooldown active ({DUPLICATE_REPEAT_COOLDOWN_HOURS}h) — still breached: {reason}"
                    })
                    db.commit()
                else:
                    if not rule.duplicate_repeat and not _claim_rule(db, rule):
                        skipped.append({"rule_id": rule.id, "adset": adset.name, "reason": "already handled by another run"})
                        continue
                    try:
                        dup_result = svc.duplicate_adset(
                            adset.fb_adset_id,
                            name_suffix=rule.duplicate_name_suffix or '- Copy',
                            append_number=bool(rule.duplicate_append_number),
                            duplicate_all_ads=rule.duplicate_all_ads if rule.duplicate_all_ads is not None else True,
                            pause_original=bool(rule.duplicate_pause_original),
                        )
                        ad_count = len(dup_result['created_ad_ids'])
                        detail = f"new ad set '{dup_result['new_adset_name']}' ({dup_result['new_fb_adset_id']}), {ad_count} ad(s)"
                        if dup_result['errors']:
                            # The new ad set (and whichever ads DID succeed) are real and
                            # already exist on Meta — say so explicitly rather than let a
                            # partial failure read as if nothing happened.
                            detail += f" — {len(dup_result['errors'])} ad(s) failed to duplicate: {'; '.join(dup_result['errors'])}"
                        if dup_result['original_paused']:
                            detail += " — original ad set paused"
                        rule.triggered_at = now
                        rule.trigger_reason = reason
                        # One-shot by default (disable after firing, matching pause/budget/
                        # bid) unless duplicate_repeat is set.
                        if not rule.duplicate_repeat:
                            rule.is_active = False
                        # requested_ads is what duplicate_adset was actually asked to
                        # create (0 for an intentionally "empty" duplicate) — only the
                        # all-ads case where every single ad failed (a fully-empty
                        # result Joel did NOT ask for, e.g. every ad was a lead-gen
                        # format get_ad_creative_for_duplication can't yet read) is a
                        # real error. Caught in pre-push review: the prior version only
                        # flagged this for the internal log, while the API response
                        # (and the frontend's "success" toast + violet section) still
                        # counted it as a normal duplicate — Joel would see "Duplicated
                        # 1 ad set" for a duplication that produced zero real ads.
                        fully_failed = bool(dup_result['errors']) and not dup_result['created_ad_ids'] and rule.duplicate_all_ads
                        _log('error' if fully_failed else 'success', detail)
                        db.commit()
                        if fully_failed:
                            errors.append({"adset": adset.name, "error": detail})
                        else:
                            duplicated.append({"adset": adset.name, "fb_adset_id": adset.fb_adset_id, "reason": reason, "detail": detail})
                        logger.info("DUPLICATE adset %s — %s (%s)", adset.name, reason, detail)
                        send_rule_action_alert(action='duplicate', adset_name=adset.name, fb_adset_id=adset.fb_adset_id, reason=reason, detail=detail)
                    except Exception as e:
                        # A failed duplicate may have left a partial copy on Meta; retrying every
                        # 30 min would create another each time. One-shot rules stay disabled (claimed
                        # above); repeat rules start their cooldown.
                        if not rule.duplicate_repeat:
                            rule.trigger_reason = f"Disabled — duplicate attempt failed, check Meta for a partial copy: {e}"
                        else:
                            rule.triggered_at = now
                        _log('error', str(e))
                        db.commit()
                        errors.append({"adset": adset.name, "error": str(e)})
                        try:
                            send_rule_action_alert(action='duplicate', adset_name=adset.name, fb_adset_id=adset.fb_adset_id, reason=reason, detail=f"DUPLICATE FAILED — {e}")
                        except Exception:
                            logger.exception("Could not send duplicate-failed alert")

            else:
                # Defense in depth — VALID_ACTIONS/_validate_action should make this
                # unreachable via the API, but a bad direct DB write or a future bug
                # could still leave an out-of-set action value here. Without this
                # branch that rule would breach every cycle forever with nothing
                # logged, no error surfaced, no Slack alert, and never get disabled —
                # a completely invisible dead rule. Caught in pre-push review.
                unknown_msg = f"Unknown rule action {rule.action!r} — not evaluated"
                _log('error', unknown_msg)
                db.commit()
                errors.append({"adset": adset.name, "error": unknown_msg})
                logger.error("Rule %s has unknown action %r", rule.id, rule.action)
        else:
            db.commit()

    send_check_summary(
        rules_evaluated=len(rules),
        paused_count=len(paused),
        errors=errors,
        notified_count=len(notified),
        budget_adjusted_count=len(budget_adjusted),
        bid_adjusted_count=len(bid_adjusted),
        duplicated_count=len(duplicated),
    )

    return {
        "checked_at": now.isoformat(),
        "rules_evaluated": len(rules),
        "paused": paused,
        "notified": notified,
        "budget_adjusted": budget_adjusted,
        "bid_adjusted": bid_adjusted,
        "duplicated": duplicated,
        "skipped": skipped,
        "errors": errors,
    }
