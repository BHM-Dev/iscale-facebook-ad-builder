import hashlib
import logging
import os
import threading
import time
import uuid
from app.services.naming_presets import strip_unresolved_tokens
from fastapi import APIRouter, Depends, HTTPException, Query
from requests.exceptions import Timeout as RequestsTimeout
from pydantic import BaseModel, Field
from typing import Dict, Any, Optional
from app.services.facebook_service import FacebookService, FacebookAPIError
from facebook_business.adobjects.adset import AdSet
from facebook_business.adobjects.campaign import Campaign
try:
    from facebook_business.exceptions import FacebookBadObjectError, FacebookRequestError
except ImportError:
    FacebookBadObjectError = Exception  # fallback so catch still works

logger = logging.getLogger(__name__)
from app.models import FacebookAd, FacebookAdSet, FacebookCampaign, User, Brand, GeneratedAd, MetaLaunchRequest, ResearchTestBacklogItem, normalize_account_id
from app.database import get_db
from app.core.deps import get_current_active_user, get_current_superuser, require_permission
from datetime import datetime, timezone
from sqlalchemy import func as sa_func, text as sa_text
from sqlalchemy.exc import IntegrityError
from sqlalchemy.orm import Session

router = APIRouter()


# Accounts hidden from the portal for everyone (unused/legacy). Filtered out of
# the account list regardless of user scope. RHO 3 - Auto Insurance is not in use.
HIDDEN_ACCOUNT_IDS = {"act_1675586233224658"}


# ── Per-user ad account scoping ──────────────────────────────────────────────
# allowed_account_ids() returns None = unrestricted (superuser or unassigned user).
def _assert_account_allowed(current_user: User, ad_account_id):
    """Raise 403 if this user is scoped and the requested account is outside
    their allow-list. No-op for unrestricted users. When ad_account_id is None
    the request falls back to the server default account, which is only reached
    by unrestricted flows — scoped users always pass an explicit account."""
    allowed = current_user.allowed_account_ids()
    if allowed is None:
        return
    if ad_account_id is None:
        # A scoped user must operate on an explicit, allowed account.
        raise HTTPException(status_code=403, detail="Select one of your assigned ad accounts.")
    if normalize_account_id(ad_account_id) not in allowed:
        raise HTTPException(status_code=403, detail="You don't have access to this ad account.")


def _resolve_scoped_default_account(current_user: User, ad_account_id):
    """Resolve missing account params for scoped users to their first allowed account.

    Scoped users have no legitimate all-accounts view. A blank account param is
    therefore interpreted as their default allowed account, while an explicit
    out-of-list account still fails closed.
    """
    allowed = current_user.allowed_account_ids()
    if allowed is None:
        return ad_account_id
    if ad_account_id:
        normalized = normalize_account_id(ad_account_id)
        if normalized not in allowed:
            raise HTTPException(status_code=403, detail="You don't have access to this ad account.")
        return ad_account_id
    return next(iter(allowed), None)


def _filter_accounts_for_user(accounts, current_user: User):
    """Filter a list of account dicts to the user's allow-list (no-op if unrestricted)."""
    allowed = current_user.allowed_account_ids()
    if allowed is None:
        return accounts
    return [a for a in accounts if normalize_account_id(a.get("id") or a.get("account_id")) in allowed]


# ── Object → account resolution (for endpoints keyed by adset/ad/campaign id) ─
# Most write endpoints are keyed by a Meta object id with no account param. To
# enforce per-user scoping we resolve the object's owning ad account: local DB
# first (fb_account_id, populated by /sync for every account), Meta as fallback.
def _resolve_account_for_adset(fb_adset_id, db, service=None):
    row = (
        db.query(FacebookAdSet.fb_account_id)
        .filter(FacebookAdSet.fb_adset_id == str(fb_adset_id))
        .first()
    )
    if row and row[0]:
        return normalize_account_id(row[0])
    if service is not None:
        try:
            data = AdSet(str(fb_adset_id), api=service.api).api_get(fields=['account_id'])
            acc = data.get('account_id')
            return normalize_account_id(acc) if acc else None
        except Exception:
            return None
    return None


def _resolve_account_for_campaign(fb_campaign_id, db, service=None):
    row = (
        db.query(FacebookCampaign.fb_account_id)
        .filter(FacebookCampaign.fb_campaign_id == str(fb_campaign_id))
        .first()
    )
    if row and row[0]:
        return normalize_account_id(row[0])
    if service is not None:
        try:
            data = Campaign(str(fb_campaign_id), api=service.api).api_get(fields=['account_id'])
            acc = data.get('account_id')
            return normalize_account_id(acc) if acc else None
        except Exception:
            return None
    return None


def _resolve_account_for_ad(fb_ad_id, db, service=None):
    # Local: fb_ad_id -> FacebookAd.adset_id (local) -> FacebookAdSet.fb_account_id
    row = (
        db.query(FacebookAdSet.fb_account_id)
        .join(FacebookAd, FacebookAd.adset_id == FacebookAdSet.id)
        .filter(FacebookAd.fb_ad_id == str(fb_ad_id))
        .first()
    )
    if row and row[0]:
        return normalize_account_id(row[0])
    if service is not None:
        try:
            from facebook_business.adobjects.ad import Ad as _Ad
            data = _Ad(str(fb_ad_id), api=service.api).api_get(fields=['account_id'])
            acc = data.get('account_id')
            return normalize_account_id(acc) if acc else None
        except Exception:
            return None
    return None


def _assert_adset_allowed(current_user: User, fb_adset_id, db, service=None):
    """403 if a scoped user's target ad set is outside their accounts. No-op for
    unrestricted users. Fails closed (403) when the account can't be resolved."""
    if current_user.allowed_account_ids() is None:
        return
    acc = _resolve_account_for_adset(fb_adset_id, db, service)
    if acc is None:
        raise HTTPException(status_code=403, detail="Can't verify this ad set's account — re-sync, then retry.")
    _assert_account_allowed(current_user, acc)


def _assert_campaign_allowed(current_user: User, fb_campaign_id, db, service=None):
    if current_user.allowed_account_ids() is None:
        return
    acc = _resolve_account_for_campaign(fb_campaign_id, db, service)
    if acc is None:
        raise HTTPException(status_code=403, detail="Can't verify this campaign's account — re-sync, then retry.")
    _assert_account_allowed(current_user, acc)


def _assert_ad_allowed(current_user: User, fb_ad_id, db, service=None):
    if current_user.allowed_account_ids() is None:
        return
    acc = _resolve_account_for_ad(fb_ad_id, db, service)
    if acc is None:
        raise HTTPException(status_code=403, detail="Can't verify this ad's account — re-sync, then retry.")
    _assert_account_allowed(current_user, acc)

class BudgetUpdateRequest(BaseModel):
    daily_budget_cents: int = Field(..., ge=100)
    # Set by the UI only after the user has seen the live "from" value and the large-change warning.
    confirm_large_change: bool = False

class CampaignBudgetUpdateRequest(BaseModel):
    daily_budget_cents: Optional[int] = Field(None, ge=100)
    budget_optimization: str = Field(..., pattern="^(CBO|ABO)$")
    confirm_large_change: bool = False

# Manual budget-edit guardrails. The client sends an absolute value; without these a 100x typo
# ($50 -> $5,000) goes straight to Meta, which has no cap short of the account spend limit.
try:
    MAX_DAILY_BUDGET_CENTS = int(os.getenv("MAX_DAILY_BUDGET_CENTS", "500000"))  # $5,000/day hard ceiling
except ValueError:  # a malformed env var must not crash app startup
    MAX_DAILY_BUDGET_CENTS = 500000
LARGE_BUDGET_INCREASE_RATIO = 3.0
LARGE_BUDGET_DECREASE_RATIO = 1 / 3  # symmetric with the 3x increase threshold

_THROTTLE_CODES = {4, 17, 32, 613}


def _positive_cents(value):
    try:
        n = int(value)
    except (TypeError, ValueError):
        return None
    return n if n > 0 else None


def _http_error_from_meta(e):
    """Map a Meta write failure to an HTTP status the UI can act on:
    throttle -> 429 (retryable); transient/unknown (1, 2, no code) -> 502, outcome unknown; token problems
    (190/102) -> 502 (server config, NOT 401 — authFetch treats 401 as an expired session);
    permission (10, 200-299) -> 403; anything else Meta rejected -> 400 with Meta's message."""
    code = getattr(e, 'code', None)
    if code in _THROTTLE_CODES or code == 341 or (code is not None and 80000 <= code <= 80014):
        return HTTPException(status_code=429, detail=f"Meta is rate-limiting requests — nothing was changed. Try again shortly. ({e})")
    if code is None or code in (1, 2):
        # Codes 1/2 (and no code) can arrive after Meta already applied the change (review S1),
        # so don't promise "nothing was changed" — tell the user to look before retrying.
        return HTTPException(status_code=502, detail=f"Meta had a temporary problem — the change may or may not have gone through. Reload this page to see the current value in Meta; trying again is safe, since it sets the same value. ({e})")
    if code in (190, 102):
        return HTTPException(status_code=502, detail=f"The Meta connection needs attention (token) — nothing was changed. ({e})")
    if code == 10 or 200 <= code <= 299:
        return HTTPException(status_code=403, detail=f"Meta denied permission for this change. ({e})")
    return HTTPException(status_code=400, detail=str(e))


def _read_live_budget_or_raise(reader, object_id, label):
    """Read the object's live budget from Meta. Fails CLOSED: a budget write must never go
    out blind because the pre-read was throttled or timed out."""
    try:
        return reader(object_id)
    except FacebookAPIError as e:
        if _is_meta_object_missing(e):
            raise HTTPException(status_code=404, detail=f"{label} was not found in Meta.")
        if e.code in _THROTTLE_CODES or (e.code is not None and 80000 <= e.code <= 80014):
            raise HTTPException(status_code=429, detail=f"Meta is rate-limiting requests. The {label.lower()} budget was NOT changed — try again shortly.")
        raise HTTPException(status_code=502, detail=f"Could not read the live {label.lower()} budget from Meta, so nothing was changed: {e}")
    except Exception as e:
        logger.exception("Live budget pre-read failed for %s %s: %s", label, object_id, e)
        raise HTTPException(status_code=502, detail=f"Could not read the live {label.lower()} budget from Meta, so nothing was changed.")


def _enforce_budget_sanity(live_daily_cents, new_cents, confirm_large_change, label):
    if new_cents > MAX_DAILY_BUDGET_CENTS:
        raise HTTPException(status_code=400, detail=f"${new_cents / 100:,.2f}/day exceeds the ${MAX_DAILY_BUDGET_CENTS / 100:,.0f}/day safety ceiling. Edit it in Ads Manager if this is intentional.")
    if live_daily_cents and not confirm_large_change:
        ratio = new_cents / live_daily_cents
        if ratio > LARGE_BUDGET_INCREASE_RATIO or ratio < LARGE_BUDGET_DECREASE_RATIO:
            raise HTTPException(status_code=409, detail={
                "code": "LARGE_BUDGET_CHANGE",
                "message": f"{label} budget would change from ${live_daily_cents / 100:,.2f} to ${new_cents / 100:,.2f}/day ({ratio:.1f}x). Confirm to proceed.",
                "current_cents": live_daily_cents,
                "requested_cents": new_cents,
                "ratio": round(ratio, 2),
            })

def get_facebook_service():
    service = FacebookService()
    try:
        if not service.api:
            service.initialize()
    except Exception as e:
        raise HTTPException(status_code=500, detail=str(e))
    return service

# The ad-account list changes rarely but is the FIRST call every launcher/page makes.
# Meta's app-level throttle (code 4 / subcode 1504022) used to turn a busy hour into
# "can't load accounts" for everyone, even though the answer hasn't changed. Cache the
# last good list: reuse it briefly to cut calls, and serve it stale (max 30 min) if Meta
# throttles. A single refresh runs at a time, and a throttle sets a short backoff so the
# page's parallel mount calls don't all re-hit Meta while it is already limiting us.
_ACCOUNTS_CACHE_TTL_SECONDS = 120
_ACCOUNTS_THROTTLE_BACKOFF_SECONDS = 60
_ACCOUNTS_MAX_STALE_SECONDS = 30 * 60
_accounts_cache = {"data": None, "ts": 0.0, "backoff_until": 0.0}
_accounts_cache_lock = threading.Lock()
_accounts_refresh_lock = threading.Lock()


def _is_meta_throttle(e) -> bool:
    code = getattr(e, "code", None)
    subcode = getattr(e, "subcode", None)
    status = None
    if code is None and callable(getattr(e, "api_error_code", None)):
        try:
            code = e.api_error_code()
            subcode = e.api_error_subcode() if callable(getattr(e, "api_error_subcode", None)) else None
            status = e.http_status() if callable(getattr(e, "http_status", None)) else None
        except Exception:
            pass
    return (
        code in _THROTTLE_CODES
        or code == 341
        or (code is not None and 80000 <= code <= 80014)
        or subcode == 1504022
        or status == 429
        or "1504022" in str(e)
    )


@router.get("/accounts")
def get_ad_accounts(
    service: FacebookService = Depends(get_facebook_service),
    current_user: User = Depends(get_current_active_user)
):
    import time

    def _snapshot():
        with _accounts_cache_lock:
            return _accounts_cache["data"], _accounts_cache["ts"], _accounts_cache["backoff_until"]

    def _fresh(data, ts, backoff_until):
        now = time.monotonic()
        return data is not None and (now - ts < _ACCOUNTS_CACHE_TTL_SECONDS or now < backoff_until)

    def _stale_ok(data, ts):
        return data is not None and time.monotonic() - ts < _ACCOUNTS_MAX_STALE_SECONDS

    data, ts, backoff_until = _snapshot()
    raw = data if _fresh(data, ts, backoff_until) else None
    if raw is None and _stale_ok(data, ts):
        # Serve the cached list now and refresh it in the background (2026-11-18): the account list
        # rarely changes, and a blocking refresh added ~2.3s to whichever page load hit the 2-min expiry.
        raw = data
        if _accounts_refresh_lock.acquire(blocking=False):
            def _background_refresh():
                try:
                    fresh = service.get_ad_accounts()
                    with _accounts_cache_lock:
                        _accounts_cache.update(data=fresh, ts=time.monotonic(), backoff_until=0.0)
                except Exception as e:
                    if _is_meta_throttle(e):
                        with _accounts_cache_lock:
                            _accounts_cache["backoff_until"] = time.monotonic() + _ACCOUNTS_THROTTLE_BACKOFF_SECONDS
                    logger.warning("Background /accounts refresh failed: %s", e)
                finally:
                    _accounts_refresh_lock.release()
            threading.Thread(target=_background_refresh, daemon=True).start()
    if raw is None:
        with _accounts_refresh_lock:  # single-flight: concurrent mounts wait, then reuse
            data, ts, backoff_until = _snapshot()
            if _fresh(data, ts, backoff_until):
                raw = data
            else:
                try:
                    raw = service.get_ad_accounts()
                    with _accounts_cache_lock:
                        _accounts_cache.update(data=raw, ts=time.monotonic(), backoff_until=0.0)
                except Exception as e:
                    if _is_meta_throttle(e):
                        with _accounts_cache_lock:
                            _accounts_cache["backoff_until"] = time.monotonic() + _ACCOUNTS_THROTTLE_BACKOFF_SECONDS
                        if _stale_ok(data, ts):
                            logger.warning("Meta throttled /accounts; serving cached list from %ds ago", int(time.monotonic() - ts))
                            raw = data
                        else:
                            raise HTTPException(status_code=429, detail="Meta is rate-limiting requests right now. Try again in a few minutes.")
                    else:
                        raise HTTPException(status_code=500, detail=str(e))
    accounts = [
        a for a in raw
        if normalize_account_id(a.get("id") or a.get("account_id")) not in HIDDEN_ACCOUNT_IDS
    ]
    return _filter_accounts_for_user(accounts, current_user)

@router.get("/meta-call-stats")
def meta_call_stats(
    hours: int = Query(24, ge=1, le=168),
    db: Session = Depends(get_db),
    current_user: User = Depends(get_current_superuser),
):
    """Who is spending Meta's API budget: Graph calls by caller/endpoint over the last N hours.

    Superuser only. Rows are hourly buckets written by meta_call_telemetry; the current
    minute's calls are not flushed yet, so recent numbers lag by up to ~60s.
    """
    from datetime import datetime, timedelta, timezone
    from sqlalchemy import text
    since = datetime.now(timezone.utc) - timedelta(hours=hours)
    by_caller = db.execute(text("""
        SELECT caller, SUM(calls) AS calls, SUM(errors) AS errors, SUM(throttles) AS throttles,
               SUM(total_ms) AS total_ms, MAX(app_usage_max) AS app_usage_max,
               MAX(account_usage_max) AS account_usage_max
        FROM meta_call_stats WHERE hour_start >= :since
        GROUP BY caller ORDER BY calls DESC LIMIT 50
    """), {"since": since}).mappings().all()
    by_endpoint = db.execute(text("""
        SELECT method, endpoint, SUM(calls) AS calls, SUM(errors) AS errors, SUM(throttles) AS throttles
        FROM meta_call_stats WHERE hour_start >= :since
        GROUP BY method, endpoint ORDER BY calls DESC LIMIT 50
    """), {"since": since}).mappings().all()
    by_hour = db.execute(text("""
        SELECT hour_start, SUM(calls) AS calls, SUM(throttles) AS throttles,
               MAX(app_usage_max) AS app_usage_max
        FROM meta_call_stats WHERE hour_start >= :since
        GROUP BY hour_start ORDER BY hour_start
    """), {"since": since}).mappings().all()

    def _rows(rows):
        return [{k: (v.isoformat() if hasattr(v, "isoformat") else (int(v) if k not in ("caller", "method", "endpoint") and v is not None else v)) for k, v in dict(r).items()} for r in rows]

    return {"hours": hours, "by_caller": _rows(by_caller), "by_endpoint": _rows(by_endpoint), "by_hour": _rows(by_hour)}


@router.get("/campaigns")
def read_campaigns(
    ad_account_id: Optional[str] = None,
    service: FacebookService = Depends(get_facebook_service),
    current_user: User = Depends(get_current_active_user)
):
    ad_account_id = _resolve_scoped_default_account(current_user, ad_account_id)
    try:
        campaigns = service.get_campaigns(ad_account_id)
        # Convert FB objects to dicts
        return [dict(c) for c in campaigns]
    except Exception as e:
        raise HTTPException(status_code=500, detail=str(e))

def _is_meta_object_missing(e) -> bool:
    """Meta returns code 100 for ANY invalid parameter; only subcode 33 (or an explicit
    'does not exist' message) means the object is gone. Archived objects are NOT errors —
    they read back with status/effective_status ARCHIVED and are gated by the frontend."""
    return e.code == 100 and (e.subcode == 33 or 'does not exist' in str(e).lower())


@router.get("/campaigns/{fb_campaign_id}")
def read_campaign_status(
    fb_campaign_id: str,
    service: FacebookService = Depends(get_facebook_service),
    db: Session = Depends(get_db),
    current_user: User = Depends(get_current_active_user),
):
    _assert_campaign_allowed(current_user, fb_campaign_id, db, service)
    try:
        data = service.get_campaign_status(fb_campaign_id)
        return {key: data.get(key) for key in ('id', 'name', 'status', 'effective_status', 'daily_budget', 'lifetime_budget')}
    except FacebookAPIError as e:
        if _is_meta_object_missing(e):
            raise HTTPException(status_code=404, detail={"message": "Campaign was not found in Meta (deleted, or not visible to this connection).", "code": e.code, "subcode": e.subcode})
        if e.code in {4, 17, 32, 613} or (e.code is not None and 80000 <= e.code <= 80014):
            raise HTTPException(status_code=429, detail={"message": "Meta rate-limited the campaign status check. Try again shortly.", "code": e.code, "subcode": e.subcode})
        raise HTTPException(status_code=502, detail={"message": str(e), "code": e.code, "subcode": e.subcode})
    except (TimeoutError, RequestsTimeout) as e:
        raise HTTPException(status_code=504, detail="Campaign status check timed out.") from e
    except Exception as e:
        logger.exception("Campaign status lookup failed: %s", e)
        raise HTTPException(status_code=502, detail="Campaign status check failed.") from e

@router.post("/campaigns")
def create_campaign(
    campaign: Dict[str, Any],
    ad_account_id: Optional[str] = None,
    service: FacebookService = Depends(get_facebook_service),
    current_user: User = Depends(require_permission("campaigns:write"))
):
    _assert_account_allowed(current_user, ad_account_id)
    if "name" in campaign:
        campaign = {**campaign, "name": strip_unresolved_tokens(campaign["name"])}
    try:
        result = service.create_campaign(campaign, ad_account_id)
        return dict(result)
    except FacebookAPIError as e:
        # Structured detail (message/code/subcode), not a flattened string — the
        # frontend's buildFacebookApiError()/isRateLimitError() need the numeric
        # code to actually detect a Meta throttle. FacebookAPIError is a
        # RuntimeError subclass, so this must be caught BEFORE the (ValueError,
        # RuntimeError) branch below or it would fall into the flattened path.
        logger.exception("Create campaign failed: %s", e)
        raise HTTPException(status_code=502, detail={"message": str(e), "code": e.code, "subcode": e.subcode})
    except (ValueError, RuntimeError) as e:
        raise HTTPException(status_code=422, detail=str(e))
    except Exception as e:
        logger.exception("Create campaign failed: %s", e)
        raise HTTPException(status_code=500, detail=str(e))

# Pixels and Pages for an ad account change rarely, but every launch modal asks for them
# (Pages measured at ~2s live, 2026-10-30). Short per-account cache; ?refresh=true skips it.
_META_LIST_CACHE_TTL_SECONDS = 300
_meta_list_cache: dict[tuple[str, str], tuple[float, list]] = {}
_meta_list_cache_lock = threading.Lock()


def _cached_meta_list(kind: str, account_id: Optional[str], refresh: bool, fetch):
    key = (kind, str(account_id or ''))
    if not refresh:
        with _meta_list_cache_lock:
            hit = _meta_list_cache.get(key)
        if hit and time.monotonic() - hit[0] < _META_LIST_CACHE_TTL_SECONDS:
            return [dict(item) for item in hit[1]]
    data = fetch()
    if data:  # never cache an empty list: a just-connected Page/Pixel must show up on the next open
        with _meta_list_cache_lock:
            _meta_list_cache[key] = (time.monotonic(), data)
    return [dict(item) for item in data]


@router.get("/pixels")
def read_pixels(
    ad_account_id: Optional[str] = None,
    refresh: bool = False,
    service: FacebookService = Depends(get_facebook_service),
    current_user: User = Depends(get_current_active_user)
):
    _assert_account_allowed(current_user, ad_account_id)
    ad_account_id = _resolve_scoped_default_account(current_user, ad_account_id)
    try:
        # Convert FB objects to dicts
        return _cached_meta_list("pixels", ad_account_id, refresh,
                                 lambda: [dict(p) for p in service.get_pixels(ad_account_id)])
    except Exception as e:
        raise HTTPException(status_code=500, detail=str(e))

@router.get("/config")
def get_config(
    service: FacebookService = Depends(get_facebook_service),
    current_user: User = Depends(get_current_active_user),
):
    """Return backend-configured Facebook defaults so the frontend never relies on stale localStorage."""
    account_id = (service.ad_account_id or "").replace("act_", "")
    return {"ad_account_id": account_id}


@router.get("/rate-limit-usage")
def get_rate_limit_usage(
    ad_account_id: Optional[str] = None,
    service: FacebookService = Depends(get_facebook_service),
    current_user: User = Depends(get_current_active_user),
):
    """How much of Meta's rate-limit budget this ad account has already used.

    Read before starting a large batch so a media buyer knows whether there is
    room, instead of finding out when the batch dies half-built. Costs one cheap
    Graph call (`fields=id` on the account).

    Never raises for telemetry reasons: if Meta sends no usage headers, or the
    lookup itself fails, this returns `available: false` so the UI can stay
    quiet rather than showing a fabricated 0%.
    """
    ad_account_id = _resolve_scoped_default_account(current_user, ad_account_id)
    try:
        return service.get_rate_limit_usage(ad_account_id=ad_account_id)
    except Exception as e:
        logger.warning("Rate-limit usage lookup failed: %s", e)
        return {
            "account_id": ad_account_id,
            "usage": None,
            "app_usage": None,
            "source": None,
            "available": False,
            "error": str(e),
        }


@router.get("/pages")
def read_pages(
    ad_account_id: Optional[str] = None,
    refresh: bool = False,
    service: FacebookService = Depends(get_facebook_service),
    current_user: User = Depends(get_current_active_user)
):
    _assert_account_allowed(current_user, ad_account_id)
    ad_account_id = _resolve_scoped_default_account(current_user, ad_account_id)
    try:
        # Strip page access_token — sensitive credential, never send it to the browser
        # (stripped before caching, so the cache never holds it either).
        return _cached_meta_list("pages", ad_account_id, refresh, lambda: [
            {k: v for k, v in p.items() if k != 'access_token'} for p in service.get_pages(ad_account_id)
        ])
    except Exception as e:
        raise HTTPException(status_code=500, detail=str(e))


@router.post("/sync")
def sync_from_meta(
    ad_account_id: Optional[str] = None,
    service: FacebookService = Depends(get_facebook_service),
    db: Session = Depends(get_db),
    current_user: User = Depends(get_current_active_user),
):
    """Import all campaigns and ad sets from Meta into the local DB.

    Safe to run multiple times — uses fb_campaign_id / fb_adset_id to upsert,
    so existing records are updated rather than duplicated.
    Returns counts of created vs. updated records.
    """
    # A scoped user may only sync (and thus persist) their own accounts.
    ad_account_id = _resolve_scoped_default_account(current_user, ad_account_id)
    return run_meta_sync(service, db, ad_account_id)


# FacebookAdSet.fb_adset_id has no unique constraint, so two overlapping syncs
# (scheduler + Sync button) could both insert the same new ad set. One uvicorn
# worker means a process-level lock is sufficient.
_meta_sync_lock = threading.Lock()


def run_meta_sync(service: FacebookService, db: Session, ad_account_id: Optional[str] = None) -> Dict[str, Any]:
    """Upsert one ad account's campaigns and ad sets from Meta into the local DB.

    Shared by the Sync button (POST /sync) and the scheduler in main.py so the
    two can never drift apart. Raises HTTPException on a Meta fetch failure.
    """
    with _meta_sync_lock:
        return _run_meta_sync_locked(service, db, ad_account_id)


def _run_meta_sync_locked(service: FacebookService, db: Session, ad_account_id: Optional[str]) -> Dict[str, Any]:
    synced_account = normalize_account_id(ad_account_id or getattr(service, "ad_account_id", None))

    try:
        # ARCHIVED included (not just ACTIVE/PAUSED): this sync is what populates
        # FacebookAdSet, which P&L's Everflow revenue attribution matches ad sets
        # against — an ad set under an archived campaign is still real billable
        # revenue, and excluding it here made that revenue invisible (see
        # FacebookService.get_campaigns docstring).
        # list(): the SDK cursor is lazy, so a page-2 error must surface inside this try.
        campaigns_raw = list(service.get_campaigns(ad_account_id=ad_account_id, effective_status=['ACTIVE', 'PAUSED', 'ARCHIVED']))
    except Exception as e:
        raise HTTPException(500, f"Failed to fetch campaigns from Meta: {e}")

    # Both Meta fetches happen BEFORE any DB write so no transaction (and no row
    # locks on campaigns) stays open across network calls or rate-limit backoff sleeps.
    # Ad sets come from ONE account-level fetch (~2 paginated calls), not one
    # call per campaign. The old per-campaign loop burst straight through Meta's
    # per-ad-account rate limit on a large account — RHO's 92 campaigns lost
    # 57 of 92 calls even running at 2am — which truncated the sync and left
    # real ad sets, and the Everflow revenue P&L attributes to them, missing
    # from the table. See FacebookService.get_all_adsets_for_account for why the
    # fetch needs two passes to be complete.
    try:
        adsets_raw, adset_failures = service.get_all_adsets_for_account(ad_account_id=ad_account_id)
    except Exception as e:
        raise HTTPException(500, f"Failed to fetch ad sets from Meta: {e}")

    from datetime import datetime, timezone
    _sync_now = datetime.now(timezone.utc)  # stamped on every row this sync refreshes
    created_campaigns = 0
    updated_campaigns = 0
    created_adsets = 0
    updated_adsets = 0

    # fb_campaign_id -> local FacebookCampaign row, built as we upsert campaigns
    # so ad sets can be attached without a per-campaign lookup. FacebookAdSet.
    # campaign_id is NOT NULL, so an ad set whose parent is missing here cannot
    # be stored at all — tracked and reported rather than dropped in silence.
    campaign_by_fb_id = {}

    for c in campaigns_raw:
        fb_id = str(c.get("id") or c.get(FacebookCampaign.__table__.c.get("fb_campaign_id", "id"), ""))
        if not fb_id:
            continue

        # Legacy data has duplicate local rows per Meta id (some untagged). Refreshing only .first()
        # left the other copies stale forever, so every copy is refreshed. An explicit tag for a
        # DIFFERENT account is never overwritten.
        existing_rows = db.query(FacebookCampaign).filter(FacebookCampaign.fb_campaign_id == fb_id).order_by(FacebookCampaign.created_at.desc()).all()
        # Parent for newly created ad sets: row tagged for this account, else an untagged one, else newest.
        existing = (
            next((row for row in existing_rows if row.fb_account_id == synced_account), None)
            or next((row for row in existing_rows if row.fb_account_id is None), None)
            or (existing_rows[0] if existing_rows else None)
        )
        budget_type = "CBO" if _positive_cents(c.get("daily_budget")) or _positive_cents(c.get("lifetime_budget")) else "ABO"
        if existing:
            for row in existing_rows:
                row.name = c.get("name", row.name)
                row.status = c.get("status", row.status)
                row.budget_type = budget_type
                row.daily_budget = _positive_cents(c.get("daily_budget"))
                row.lifetime_budget = _positive_cents(c.get("lifetime_budget"))
                row.synced_at = _sync_now
                if synced_account and row.fb_account_id in (None, synced_account):
                    row.fb_account_id = synced_account
            updated_campaigns += 1
            campaign_db = existing
        else:
            campaign_db = FacebookCampaign(
                id=str(uuid.uuid4()),
                name=c.get("name", "Imported Campaign"),
                objective=c.get("objective", "OUTCOME_LEADS"),
                budget_type=budget_type,
                budget_schedule_type="DAILY" if _positive_cents(c.get("daily_budget")) else None,
                daily_budget=_positive_cents(c.get("daily_budget")),
                synced_at=_sync_now,
                status=c.get("status", "PAUSED"),
                fb_campaign_id=fb_id,
                fb_account_id=synced_account,
                special_ad_categories=c.get("special_ad_categories", []),
            )
            db.add(campaign_db)
            created_campaigns += 1

        db.flush()  # ensure campaign_db.id is available
        campaign_by_fb_id[fb_id] = campaign_db

    orphan_adsets = 0
    for a in adsets_raw:
        fb_adset_id = str(a.get("id") or "")
        if not fb_adset_id:
            continue

        existing_as_rows = db.query(FacebookAdSet).filter(FacebookAdSet.fb_adset_id == fb_adset_id).all()
        if existing_as_rows:
            for existing_as in existing_as_rows:
                existing_as.name = a.get("name", existing_as.name)
                existing_as.status = a.get("status", existing_as.status)
                existing_as.fb_adset_id = fb_adset_id
                # Budgets drift whenever someone edits in Ads Manager or a rule scales; the Campaign
                # Performance budget editor and its confirm read these columns, so refresh them.
                existing_as.daily_budget = _positive_cents(a.get("daily_budget"))
                existing_as.lifetime_budget = _positive_cents(a.get("lifetime_budget"))
                existing_as.synced_at = _sync_now
                existing_as.budget_schedule_type = "DAILY" if existing_as.daily_budget else ("LIFETIME" if existing_as.lifetime_budget else existing_as.budget_schedule_type)
                if synced_account and existing_as.fb_account_id in (None, synced_account):
                    existing_as.fb_account_id = synced_account
            updated_adsets += 1
            continue

        # New ad set: it needs a local parent campaign row to satisfy the FK.
        parent = campaign_by_fb_id.get(str(a.get("campaign_id") or ""))
        if parent is None:
            # Parent campaign wasn't in the ACTIVE/PAUSED/ARCHIVED campaign
            # fetch (a deleted campaign, most likely). Counted and reported —
            # an unexplained gap in this table is what caused the original
            # revenue undercount, so it must not pass unnoticed.
            orphan_adsets += 1
            continue

        db.add(FacebookAdSet(
            id=str(uuid.uuid4()),
            campaign_id=parent.id,
            name=a.get("name", "Imported Ad Set"),
            optimization_goal=a.get("optimization_goal", "LEAD_GENERATION"),
            status=a.get("status", "PAUSED"),
            fb_adset_id=fb_adset_id,
            fb_account_id=synced_account,
            daily_budget=_positive_cents(a.get("daily_budget")),
            lifetime_budget=_positive_cents(a.get("lifetime_budget")),
            synced_at=_sync_now,
            budget_schedule_type="DAILY" if _positive_cents(a.get("daily_budget")) else "LIFETIME",
        ))
        created_adsets += 1

    db.commit()

    if adset_failures:
        logger.warning("facebook.sync: incomplete ad set fetch for %s: %s", synced_account, adset_failures)
    if orphan_adsets:
        logger.warning("facebook.sync: %s ad sets skipped for %s (parent campaign not in local DB)", orphan_adsets, synced_account)

    return {
        # "Sync complete" only when nothing was lost — a partial sync that
        # reports success is how ~$8.8k/month of RHO revenue went unnoticed.
        "message": "Sync complete" if not adset_failures else "Sync incomplete — some ad sets could not be fetched",
        "complete": not adset_failures,
        "campaigns": {"created": created_campaigns, "updated": updated_campaigns},
        "adsets": {
            "created": created_adsets,
            "updated": updated_adsets,
            "fetched": len(adsets_raw),
            "skipped_no_parent_campaign": orphan_adsets,
        },
        "errors": adset_failures,
    }


def _budget_stats(rows):
    """Median/max/count of daily budgets in dollars, one value per Meta object."""
    seen, values = set(), []
    for i, (fb_id, cents) in enumerate(rows):
        key = fb_id or f"row-{i}"  # unsynced rows have no Meta id; count each once
        if key in seen or not cents or cents <= 0:
            continue
        seen.add(key)
        values.append(cents / 100)
    values.sort()
    n = len(values)
    median = (values[n // 2] if n % 2 else (values[n // 2 - 1] + values[n // 2]) / 2) if n else None
    return {"median": median, "max": values[-1] if n else None, "count": n, "total": round(sum(values), 2)}


@router.get("/budget-baseline")
def read_budget_baseline(
    ad_account_id: str,
    db: Session = Depends(get_db),
    current_user: User = Depends(get_current_active_user),
):
    """What this account normally spends per ACTIVE ad set and CBO campaign (local DB, no Meta call).
    The launcher uses it to flag a budget that looks like a typo (e.g. 20 typed after a pre-filled 10)."""
    norm_account = normalize_account_id(ad_account_id)
    allowed = current_user.allowed_account_ids()
    if allowed is not None and norm_account not in allowed:
        raise HTTPException(status_code=403, detail="You don't have access to this ad account.")
    # Only ad sets that can actually spend: their parent campaign must be ACTIVE too.
    adsets = db.query(FacebookAdSet.fb_adset_id, FacebookAdSet.daily_budget).join(
        FacebookCampaign, FacebookAdSet.campaign_id == FacebookCampaign.id
    ).filter(
        FacebookAdSet.fb_account_id == norm_account,
        FacebookAdSet.status == 'ACTIVE',
        FacebookCampaign.status == 'ACTIVE',
        FacebookAdSet.daily_budget > 0,
    ).all()
    campaigns = db.query(FacebookCampaign.fb_campaign_id, FacebookCampaign.daily_budget).filter(
        FacebookCampaign.fb_account_id == norm_account,
        FacebookCampaign.status == 'ACTIVE',
        FacebookCampaign.daily_budget > 0,
    ).all()
    adset_stats = _budget_stats(adsets)
    cbo_stats = _budget_stats(campaigns)
    return {
        "ad_account_id": norm_account,
        "adset": adset_stats,
        "cbo": cbo_stats,
        # Active ABO ad sets + active CBO campaigns: what the account spends per day today.
        "active_daily_total": round(adset_stats["total"] + cbo_stats["total"], 2),
    }


@router.get("/adsets/saved")
def read_saved_adsets(
    campaign_id: Optional[str] = None,
    ad_account_id: Optional[str] = None,
    db: Session = Depends(get_db),
    current_user: User = Depends(get_current_active_user)
):
    """Return ad sets stored in our DB (includes fb_adset_id for live insights lookup).
    Deduplicates by fb_adset_id — if the same fb_adset_id appears more than once,
    only the most recently created entry is returned.

    When ad_account_id is passed, the list is scoped to that Meta account. Rows
    with a NULL fb_account_id (not yet re-synced under the tagging build) are
    treated as unscoped and still shown, so nothing disappears before a backfill
    re-sync. Once every row is tagged the NULL branch becomes a no-op.
    """
    from sqlalchemy.orm import joinedload
    q = db.query(FacebookAdSet).options(
        joinedload(FacebookAdSet.brand),
        joinedload(FacebookAdSet.campaign)
    )
    if campaign_id:
        q = q.filter(FacebookAdSet.campaign_id == campaign_id)
    norm_account = normalize_account_id(ad_account_id) if ad_account_id else None
    allowed = current_user.allowed_account_ids()
    if allowed is not None:
        # Scoped user: hard-restrict to their accounts — no NULL/unscoped leak.
        if norm_account:
            if norm_account not in allowed:
                raise HTTPException(status_code=403, detail="You don't have access to this ad account.")
            q = q.filter(FacebookAdSet.fb_account_id == norm_account)
        else:
            q = q.filter(FacebookAdSet.fb_account_id.in_(list(allowed)))
    elif norm_account:
        # Unrestricted admin: transitional declutter view — matching account plus
        # not-yet-tagged (NULL) rows, which the scheduler backfills within a cycle.
        q = q.filter(
            (FacebookAdSet.fb_account_id == norm_account)
            | (FacebookAdSet.fb_account_id.is_(None))
        )
    all_adsets = q.order_by(FacebookAdSet.created_at.desc()).all()

    # Deduplicate by fb_adset_id — keep the first (most recent) occurrence
    seen_fb_ids = set()
    adsets = []
    for a in all_adsets:
        key = a.fb_adset_id or a.id  # fallback to id for rows with no fb_adset_id
        if key not in seen_fb_ids:
            seen_fb_ids.add(key)
            adsets.append(a)

    return [
        {
            "id": a.id,
            "fb_account_id": a.fb_account_id,
            "name": a.name,
            "fb_adset_id": a.fb_adset_id,
            "status": a.status,
            "campaign_id": a.campaign_id,
            "fb_campaign_id": a.campaign.fb_campaign_id if a.campaign else None,
            "campaign_name": a.campaign.name if a.campaign else None,
            "campaign_status": a.campaign.status if a.campaign else None,
            "campaign_budget_optimization": (
                a.campaign.budget_type or ('CBO' if a.campaign.daily_budget else None)
            ) if a.campaign else None,
            "campaign_daily_budget": a.campaign.daily_budget if a.campaign else None,
            "campaign_lifetime_budget": a.campaign.lifetime_budget if a.campaign else None,
            "daily_budget": a.daily_budget,
            "lifetime_budget": a.lifetime_budget,
            "synced_at": a.synced_at.isoformat() if a.synced_at else None,
            "campaign_synced_at": a.campaign.synced_at.isoformat() if a.campaign and a.campaign.synced_at else None,
            "start_time": a.start_time.isoformat() if a.start_time else None,
            "brand_id": a.brand_id,
            "brand_name": a.brand.name if a.brand else None,
        }
        for a in adsets
    ]

@router.get("/ads/status-bulk")
def read_ads_status_bulk(
    ad_account_id: Optional[str] = Query(None),
    service: FacebookService = Depends(get_facebook_service),
    current_user: User = Depends(get_current_active_user),
):
    """Return live active/total child-ad counts by ad set for dashboard actions."""
    ad_account_id = _resolve_scoped_default_account(current_user, ad_account_id)
    try:
        return service.get_account_ad_status_bulk(ad_account_id)
    except RuntimeError as e:
        raise HTTPException(status_code=400, detail=str(e))


@router.patch("/adsets/{fb_adset_id}/budget")
def update_adset_budget(
    fb_adset_id: str,
    body: BudgetUpdateRequest,
    service: FacebookService = Depends(get_facebook_service),
    db: Session = Depends(get_db),
    current_user: User = Depends(require_permission("campaigns:write")),
):
    """Update an ad set's daily budget directly in Meta and mirror it locally when present."""
    _assert_adset_allowed(current_user, fb_adset_id, db, service)
    live = _read_live_budget_or_raise(service.get_adset_status, fb_adset_id, "Ad set")
    live_daily = _positive_cents(live.get("daily_budget"))
    live_lifetime = _positive_cents(live.get("lifetime_budget"))
    if live_lifetime and not live_daily:
        raise HTTPException(status_code=400, detail="This ad set uses a lifetime budget. Edit it in Ads Manager — a daily budget can't be set here.")
    if not live_daily:
        raise HTTPException(status_code=400, detail="Meta returned no budget for this ad set — usually because its campaign uses CBO. Change the campaign budget (or check Ads Manager) instead.")
    _enforce_budget_sanity(live_daily, int(body.daily_budget_cents), body.confirm_large_change, "Ad set")
    try:
        adset = AdSet(fbid=fb_adset_id, api=service.api)
        adset.api_update(fields=[], params={"daily_budget": int(body.daily_budget_cents)})

        local_adset = db.query(FacebookAdSet).filter(FacebookAdSet.fb_adset_id == fb_adset_id).first()
        if local_adset:
            local_adset.daily_budget = int(body.daily_budget_cents)
            local_adset.budget_schedule_type = "DAILY"
            db.commit()

        return {"success": True, "fb_adset_id": fb_adset_id, "daily_budget_cents": body.daily_budget_cents, "previous_daily_budget_cents": live_daily}
    except HTTPException:
        raise
    except FacebookAPIError as e:
        db.rollback()
        raise _http_error_from_meta(e)
    except Exception as e:
        db.rollback()
        logger.exception("Update ad set budget failed: %s", e)
        raise HTTPException(status_code=500, detail=str(e))


@router.patch("/campaigns/{fb_campaign_id}/budget")
def update_campaign_budget(
    fb_campaign_id: str,
    body: CampaignBudgetUpdateRequest,
    service: FacebookService = Depends(get_facebook_service),
    db: Session = Depends(get_db),
    current_user: User = Depends(require_permission("campaigns:write")),
):
    """Update a campaign's budget mode directly in Meta and mirror it locally when present."""
    _assert_campaign_allowed(current_user, fb_campaign_id, db, service)
    if body.budget_optimization == "CBO":
        if body.daily_budget_cents is None:
            raise HTTPException(status_code=400, detail="daily_budget_cents is required for CBO")
        live = _read_live_budget_or_raise(service.get_campaign_status, fb_campaign_id, "Campaign")
        live_daily = _positive_cents(live.get("daily_budget"))
        if _positive_cents(live.get("lifetime_budget")) and not live_daily:
            raise HTTPException(status_code=400, detail="This campaign uses a lifetime budget. Edit it in Ads Manager — a daily budget can't be set here.")
        _enforce_budget_sanity(live_daily, int(body.daily_budget_cents), body.confirm_large_change, "Campaign")
    try:
        campaign = Campaign(fbid=fb_campaign_id, api=service.api)
        if body.budget_optimization == "CBO":
            campaign.api_update(fields=[], params={"daily_budget": int(body.daily_budget_cents)})
        else:
            # Switch to ABO: remove campaign-level budget optimization
            campaign.api_update(fields=[], params={"campaign_budget_optimization": False})

        local_campaign = db.query(FacebookCampaign).filter(FacebookCampaign.fb_campaign_id == fb_campaign_id).first()
        if local_campaign:
            local_campaign.budget_type = body.budget_optimization
            if body.budget_optimization == "CBO":
                local_campaign.daily_budget = int(body.daily_budget_cents)
                local_campaign.budget_schedule_type = "DAILY"
            else:
                local_campaign.daily_budget = None
                local_campaign.budget_schedule_type = None
            db.commit()

        return {
            "success": True,
            "fb_campaign_id": fb_campaign_id,
            "budget_optimization": body.budget_optimization,
            "daily_budget_cents": body.daily_budget_cents,
        }
    except HTTPException:
        raise
    except FacebookAPIError as e:
        db.rollback()
        raise _http_error_from_meta(e)
    except Exception as e:
        db.rollback()
        logger.exception("Update campaign budget failed: %s", e)
        raise HTTPException(status_code=500, detail=str(e))


@router.delete("/adsets/saved/{adset_id}")
def delete_saved_adset(
    adset_id: str,
    db: Session = Depends(get_db),
    current_user: User = Depends(require_permission("campaigns:write")),
):
    """Remove a saved ad set from the local DB (does not affect Meta). Cascades to its ads and
    auto-pause rules, so it is account-scoped like every other write route."""
    adset = db.query(FacebookAdSet).filter(FacebookAdSet.id == adset_id).first()
    if not adset:
        raise HTTPException(status_code=404, detail="Ad set not found")
    if current_user.allowed_account_ids() is not None:
        _assert_account_allowed(current_user, adset.fb_account_id)
    try:
        db.delete(adset)
        db.commit()
    except Exception as e:
        db.rollback()
        logger.exception("Delete saved ad set failed: %s", e)
        raise HTTPException(status_code=500, detail="Could not remove the ad set.")
    return {"success": True, "deleted_id": adset_id}


@router.post("/sync/cleanup")
def cleanup_duplicate_adsets(
    db: Session = Depends(get_db),
    current_user: User = Depends(require_permission("campaigns:write")),
):
    """Remove duplicate ad set rows that share the same fb_adset_id.
    Keeps the most recently created row for each fb_adset_id.
    Returns count of rows deleted.
    """
    from sqlalchemy import func

    # Cross-account maintenance: account-scoped users must not run it.
    if current_user.allowed_account_ids() is not None:
        raise HTTPException(status_code=403, detail="Not available for account-scoped users.")

    # Find fb_adset_ids that appear more than once
    dupes = (
        db.query(FacebookAdSet.fb_adset_id)
        .filter(FacebookAdSet.fb_adset_id.isnot(None))
        .group_by(FacebookAdSet.fb_adset_id)
        .having(func.count(FacebookAdSet.id) > 1)
        .all()
    )

    deleted = 0
    for (fb_id,) in dupes:
        rows = (
            db.query(FacebookAdSet)
            .filter(FacebookAdSet.fb_adset_id == fb_id)
            .order_by(FacebookAdSet.created_at.desc())
            .all()
        )
        # Keep first (most recent), delete the rest
        for row in rows[1:]:
            db.delete(row)
            deleted += 1

    db.commit()
    return {"deleted": deleted, "message": f"Removed {deleted} duplicate ad set row(s)"}


@router.get("/adsets")
def read_adsets(
    ad_account_id: Optional[str] = None,
    campaign_id: Optional[str] = None,
    service: FacebookService = Depends(get_facebook_service),
    current_user: User = Depends(get_current_active_user)
):
    ad_account_id = _resolve_scoped_default_account(current_user, ad_account_id)
    try:
        adsets = service.get_adsets(ad_account_id, campaign_id)
        return [dict(a) for a in adsets]
    except Exception as e:
        raise HTTPException(status_code=500, detail=str(e))

@router.get("/adsets/{fb_adset_id}")
def read_adset_status(
    fb_adset_id: str,
    service: FacebookService = Depends(get_facebook_service),
    db: Session = Depends(get_db),
    current_user: User = Depends(get_current_active_user),
):
    _assert_adset_allowed(current_user, fb_adset_id, db, service)
    try:
        data = service.get_adset_status(fb_adset_id)
        return {key: data.get(key) for key in ('id', 'name', 'status', 'effective_status', 'daily_budget', 'lifetime_budget', 'start_time')}
    except FacebookAPIError as e:
        if _is_meta_object_missing(e):
            raise HTTPException(status_code=404, detail={"message": "Ad set was not found in Meta (deleted, or not visible to this connection).", "code": e.code, "subcode": e.subcode})
        if e.code in {4, 17, 32, 613} or (e.code is not None and 80000 <= e.code <= 80014):
            raise HTTPException(status_code=429, detail={"message": "Meta rate-limited the ad-set status check. Try again shortly.", "code": e.code, "subcode": e.subcode})
        raise HTTPException(status_code=502, detail={"message": str(e), "code": e.code, "subcode": e.subcode})
    except (TimeoutError, RequestsTimeout) as e:
        raise HTTPException(status_code=504, detail="Ad-set status check timed out.") from e
    except Exception as e:
        logger.exception("Ad-set status lookup failed: %s", e)
        raise HTTPException(status_code=502, detail="Ad-set status check failed.") from e


@router.get("/adsets/{fb_adset_id}/pages")
def read_adset_pages(
    fb_adset_id: str,
    service: FacebookService = Depends(get_facebook_service),
    db: Session = Depends(get_db),
    current_user: User = Depends(get_current_active_user),
):
    """Return Pages while resolving the account from the selected ad set."""
    _assert_adset_allowed(current_user, fb_adset_id, db, service)
    ad_account_id = _resolve_account_for_adset(fb_adset_id, db, service)
    if not ad_account_id:
        raise HTTPException(status_code=400, detail="Can't resolve this ad set's account. Re-sync and retry.")
    try:
        return [{k: v for k, v in page.items() if k != 'access_token'} for page in service.get_pages(ad_account_id)]
    except Exception as exc:
        raise HTTPException(status_code=500, detail=str(exc))

@router.post("/adsets")
def create_adset(
    adset: Dict[str, Any],
    ad_account_id: Optional[str] = None,
    service: FacebookService = Depends(get_facebook_service),
    current_user: User = Depends(require_permission("campaigns:write"))
):
    _assert_account_allowed(current_user, ad_account_id)
    if "name" in adset:
        adset = {**adset, "name": strip_unresolved_tokens(adset["name"])}
    try:
        result = service.create_adset(adset, ad_account_id)
        return dict(result)
    except FacebookAPIError as e:
        # Same fix as /campaigns above — structured detail so the frontend can
        # actually detect a Meta throttle here. Must come before (ValueError,
        # RuntimeError) since FacebookAPIError subclasses RuntimeError.
        logger.exception("Create adset failed: %s", e)
        raise HTTPException(status_code=502, detail={"message": str(e), "code": e.code, "subcode": e.subcode})
    except (ValueError, RuntimeError) as e:
        raise HTTPException(status_code=422, detail=str(e))
    except Exception as e:
        logger.exception("Create adset failed: %s", e)
        raise HTTPException(status_code=500, detail=str(e))

@router.post("/creatives")
def create_creative(
    creative: Dict[str, Any],
    ad_account_id: Optional[str] = None,
    service: FacebookService = Depends(get_facebook_service),
    current_user: User = Depends(require_permission("campaigns:write"))
):
    _assert_account_allowed(current_user, ad_account_id)
    try:
        result = service.create_creative(creative, ad_account_id)
        return dict(result)
    except ValueError as e:
        raise HTTPException(status_code=400, detail=str(e))
    except FacebookAPIError as e:
        logger.exception("Create creative failed: %s", e)
        raise HTTPException(status_code=502, detail={"message": str(e), "code": e.code, "subcode": e.subcode})
    except Exception as e:
        logger.exception("Create creative failed: %s", e)
        raise HTTPException(status_code=500, detail=str(e))

@router.post("/ads")
def create_ad(
    ad: Dict[str, Any],
    ad_account_id: Optional[str] = None,
    service: FacebookService = Depends(get_facebook_service),
    current_user: User = Depends(require_permission("campaigns:write"))
):
    _assert_account_allowed(current_user, ad_account_id)
    if "name" in ad:
        ad = {**ad, "name": strip_unresolved_tokens(ad["name"])}
    try:
        result = service.create_ad(ad, ad_account_id)
        return dict(result)
    except ValueError as e:
        raise HTTPException(status_code=400, detail=str(e))
    except FacebookAPIError as e:
        logger.exception("Create ad failed: %s", e)
        raise HTTPException(status_code=502, detail={"message": str(e), "code": e.code, "subcode": e.subcode})
    except Exception as e:
        logger.exception("Create ad failed: %s", e)
        raise HTTPException(status_code=500, detail=str(e))

@router.get("/ads")
def read_ads(
    adset_id: str,
    service: FacebookService = Depends(get_facebook_service),
    db: Session = Depends(get_db),
    current_user: User = Depends(get_current_active_user)
):
    _assert_adset_allowed(current_user, adset_id, db, service)
    try:
        ads = service.get_ads(adset_id)
        return [dict(a) for a in ads]
    except Exception as e:
        raise HTTPException(status_code=500, detail=str(e))

@router.post("/campaigns/save")
def save_campaign_locally(
    campaign_data: Dict[str, Any],
    db: Session = Depends(get_db),
    current_user: User = Depends(require_permission("campaigns:write"))
):
    try:
        # Check if exists
        existing = db.query(FacebookCampaign).filter(FacebookCampaign.id == campaign_data.get('id')).first()
        if existing:
            return {"message": "Campaign already exists", "id": existing.id}

        daily_budget = campaign_data.get('dailyBudget')
        if daily_budget is not None:
            daily_budget = int(float(daily_budget))

        lifetime_budget = campaign_data.get('lifetimeBudget')
        if lifetime_budget is not None:
            lifetime_budget = int(float(lifetime_budget))

        end_time = None
        end_time_raw = campaign_data.get('endTime')
        if end_time_raw:
            try:
                from datetime import datetime as _dt
                end_time = _dt.fromisoformat(str(end_time_raw).replace('Z', '+00:00'))
            except Exception:
                end_time = None

        special_ad_categories = campaign_data.get('specialAdCategories') or []
        if isinstance(special_ad_categories, str):
            special_ad_categories = [special_ad_categories] if special_ad_categories else []

        new_campaign = FacebookCampaign(
            id=campaign_data.get('id'),
            name=strip_unresolved_tokens(campaign_data.get('name')),
            objective=campaign_data.get('objective'),
            budget_type=campaign_data.get('budgetType', 'ABO'),
            budget_schedule_type=campaign_data.get('budgetScheduleType', 'DAILY'),
            daily_budget=daily_budget,
            lifetime_budget=lifetime_budget,
            end_time=end_time,
            bid_strategy=campaign_data.get('bidStrategy'),
            special_ad_categories=special_ad_categories,
            status=campaign_data.get('status'),
            fb_campaign_id=campaign_data.get('fbCampaignId')
        )
        db.add(new_campaign)
        db.commit()
        db.refresh(new_campaign)
        return {"message": "Campaign saved locally", "id": new_campaign.id}
    except Exception as e:
        db.rollback()
        print(f"Error saving campaign locally: {e}")
        raise HTTPException(status_code=500, detail=str(e))

@router.post("/adsets/save")
def save_adset_locally(
    adset_data: Dict[str, Any],
    db: Session = Depends(get_db),
    current_user: User = Depends(require_permission("campaigns:write"))
):
    try:
        campaign_ref = adset_data.get('campaignId')
        if not campaign_ref:
            raise HTTPException(status_code=400, detail="campaignId is required")
        campaign = db.query(FacebookCampaign).filter(
            (FacebookCampaign.id == campaign_ref) |
            (FacebookCampaign.fb_campaign_id == str(campaign_ref))
        ).first()
        if not campaign:
            raise HTTPException(status_code=409, detail="Campaign must be saved locally before saving its ad set")
        existing = db.query(FacebookAdSet).filter(FacebookAdSet.id == adset_data.get('id')).first()
        if existing is None and adset_data.get('fbAdsetId'):
            existing = db.query(FacebookAdSet).filter(FacebookAdSet.fb_adset_id == adset_data['fbAdsetId']).first()
        if existing:
            return {"message": "AdSet already exists", "id": existing.id}
            
        # Ensure campaign exists (FK check)
        campaign_id = campaign.id
             
        # We assume campaign is already saved by the frontend calling /campaigns/save first

        daily_budget = adset_data.get('dailyBudget')
        if daily_budget is not None:
            daily_budget = int(float(daily_budget))

        lifetime_budget = adset_data.get('lifetimeBudget')
        if lifetime_budget is not None:
            lifetime_budget = int(float(lifetime_budget))

        bid_amount = adset_data.get('bidAmount')
        if bid_amount is not None:
            bid_amount = int(float(bid_amount))

        end_time = None
        end_time_raw = adset_data.get('endTime')
        if end_time_raw:
            try:
                from datetime import datetime as _dt
                end_time = _dt.fromisoformat(str(end_time_raw).replace('Z', '+00:00'))
            except Exception:
                end_time = None

        start_time = None
        start_time_raw = adset_data.get('startTime') or adset_data.get('start_time')
        if start_time_raw:
            try:
                from datetime import datetime as _dt
                start_time = _dt.fromisoformat(str(start_time_raw).replace('Z', '+00:00'))
            except Exception:
                start_time = None

        new_adset = FacebookAdSet(
            id=adset_data.get('id'),
            campaign_id=campaign_id,
            name=strip_unresolved_tokens(adset_data.get('name')),
            optimization_goal=adset_data.get('optimizationGoal'),
            budget_schedule_type=adset_data.get('budgetScheduleType', 'DAILY'),
            daily_budget=daily_budget,
            lifetime_budget=lifetime_budget,
            start_time=start_time,
            end_time=end_time,
            bid_strategy=adset_data.get('bidStrategy'),
            bid_amount=bid_amount,
            targeting=adset_data.get('targeting'),
            pixel_id=adset_data.get('pixelId'),
            conversion_event=adset_data.get('conversionEvent'),
            status=adset_data.get('status'),
            fb_adset_id=adset_data.get('fbAdsetId')
        )
        db.add(new_adset)
        db.commit()
        db.refresh(new_adset)
        return {"message": "AdSet saved locally", "id": new_adset.id}
    except HTTPException:
        db.rollback()
        raise
    except Exception as e:
        db.rollback()
        print(f"Error saving adset locally: {e}")
        raise HTTPException(status_code=500, detail=str(e))

@router.post("/ads/save")
def save_ad_locally(
    ad_data: Dict[str, Any],
    db: Session = Depends(get_db),
    current_user: User = Depends(require_permission("campaigns:write"))
):
    try:
        # A Meta ad can be created successfully immediately before the client
        # loses the local-save response. Replaying the save must update the same
        # local row rather than creating a second record. Prefer the client-side
        # id (stable across a retry), then fall back to Meta's ad id.
        local_ad = db.query(FacebookAd).filter(FacebookAd.id == ad_data['id']).first() if ad_data.get('id') else None
        by_fb_id = db.query(FacebookAd).filter(FacebookAd.fb_ad_id == ad_data['fbAdId']).first() if ad_data.get('fbAdId') else None
        if local_ad and by_fb_id and local_ad.id != by_fb_id.id:
            raise HTTPException(status_code=409, detail="Local ad ID and Meta ad ID refer to different ads")
        if local_ad and local_ad.fb_ad_id and ad_data.get('fbAdId') and local_ad.fb_ad_id != ad_data['fbAdId']:
            raise HTTPException(status_code=409, detail="Local ad is already linked to a different Meta ad")
        if local_ad is None:
            local_ad = by_fb_id
        if local_ad is None:
            local_ad = FacebookAd(id=ad_data.get('id'))
            db.add(local_ad)

        local_ad.adset_id = ad_data.get('adsetId')
        local_ad.name = strip_unresolved_tokens(ad_data.get('name'))
        local_ad.creative_name = ad_data.get('creativeName')
        local_ad.image_url = ad_data.get('imageUrl')
        # Video support fields
        local_ad.media_type = ad_data.get('mediaType', 'image')
        local_ad.video_url = ad_data.get('videoUrl')
        local_ad.video_id = ad_data.get('videoId')
        local_ad.thumbnail_url = ad_data.get('thumbnailUrl')
        local_ad.bodies = ad_data.get('bodies')
        local_ad.headlines = ad_data.get('headlines')
        local_ad.description = ad_data.get('description')
        local_ad.cta = ad_data.get('cta')
        local_ad.website_url = ad_data.get('websiteUrl')
        local_ad.status = ad_data.get('status')
        local_ad.fb_ad_id = ad_data.get('fbAdId')
        local_ad.fb_creative_id = ad_data.get('fbCreativeId')
        # Bulk Match Import fields. secondary_image_url is the durable URL
        # of the 9x16 asset the frontend uploads to Meta via
        # createCompleteAd/create_creative's asset_feed_spec path, for the
        # Story placement — stored here for traceability. Not yet
        # confirmed against a live Meta API response — pending live-test
        # verification (see the url_tags comment in create_creative for
        # the same caveat).
        local_ad.secondary_image_url = ad_data.get('secondaryImageUrl')
        local_ad.secondary_video_url = ad_data.get('secondaryVideoUrl')
        local_ad.secondary_video_id = ad_data.get('secondaryVideoId')
        local_ad.ad_number = ad_data.get('adNumber')
        # Older launcher clients do not send provenance. Keep any existing
        # source record on an idempotent local-save replay from those clients.
        if 'sourceType' in ad_data:
            local_ad.source_type = ad_data.get('sourceType')
        if 'sourceCategory' in ad_data:
            local_ad.source_category = ad_data.get('sourceCategory')
        db.commit()
        db.refresh(local_ad)
        return {"message": "Ad saved locally", "id": local_ad.id}
    except HTTPException:
        db.rollback()
        raise
    except Exception as e:
        db.rollback()
        print(f"Error saving ad locally: {e}")
        raise HTTPException(status_code=500, detail=str(e))

def _require_http_image_url(image_url: str) -> str:
    """An image URL must be http(s). Anything else used to reach the SDK's local-file upload and could read a file
    off this server's disk (12/01 review M5). Returns the stripped URL; raises 400 otherwise."""
    cleaned = str(image_url or "").strip()
    if not cleaned.lower().startswith(("http://", "https://")):
        raise HTTPException(status_code=400, detail="image_url must be an http(s) URL")
    return cleaned


@router.post("/upload-image")
def upload_image(
    data: Dict[str, str],
    ad_account_id: Optional[str] = None,
    service: FacebookService = Depends(get_facebook_service),
    current_user: User = Depends(require_permission("campaigns:write"))
):
    _assert_account_allowed(current_user, ad_account_id)
    try:
        image_url = data.get("image_url")
        if not image_url:
            raise HTTPException(status_code=400, detail="image_url is required")
        image_url = _require_http_image_url(image_url)
        image_hash = service.upload_image(image_url, ad_account_id)
        return {"image_hash": image_hash}
    except HTTPException:
        raise
    except FacebookAPIError as e:
        # Structured detail so the frontend can read the numeric code and detect
        # a throttle — image upload is inside the per-ad bulk loop.
        logger.exception("Upload image failed: %s", e)
        raise HTTPException(status_code=502, detail={"message": str(e), "code": e.code, "subcode": e.subcode})
    except Exception as e:
        raise HTTPException(status_code=500, detail=str(e))

@router.post("/upload-video")
def upload_video(
    data: Dict[str, Any],
    ad_account_id: Optional[str] = None,
    service: FacebookService = Depends(get_facebook_service),
    current_user: User = Depends(require_permission("campaigns:write"))
):
    _assert_account_allowed(current_user, ad_account_id)
    """Upload a video to Facebook Ad Library.

    Request body:
        video_url: URL of the video to upload
        wait_for_ready: Whether to wait for processing (default True)
        timeout: Max seconds to wait (default 600)

    Returns:
        video_id: Facebook video ID
        status: 'processing', 'ready', or 'error'
        thumbnails: List of auto-generated thumbnail URLs (if ready)
    """
    video_url = data.get("video_url")
    if not video_url:
        raise HTTPException(status_code=400, detail="video_url is required")

    try:
        wait_for_ready = data.get("wait_for_ready", True)
        timeout = data.get("timeout", 600)

        result = service.upload_video(
            video_url,
            ad_account_id,
            wait_for_ready=wait_for_ready,
            timeout=timeout
        )
        return result
    except HTTPException:
        raise
    except FacebookAPIError as e:
        # Structured so a throttle during video upload reaches the bulk loop
        # with its numeric code, same as the image/creative/ad routes.
        logger.exception("Upload video failed: %s", e)
        raise HTTPException(status_code=502, detail={"message": str(e), "code": e.code, "subcode": e.subcode})
    except Exception as e:
        raise HTTPException(status_code=500, detail=str(e))

@router.get("/video-status/{video_id}")
def get_video_status(
    video_id: str,
    service: FacebookService = Depends(get_facebook_service),
    current_user: User = Depends(get_current_active_user)
):
    """Check the processing status of a video.

    Returns:
        status: 'processing', 'ready', or 'error'
        video_id: The video ID
        length: Video duration in seconds (if ready)
    """
    try:
        return service.get_video_status(video_id)
    except Exception as e:
        raise HTTPException(status_code=500, detail=str(e))

@router.get("/video-thumbnails/{video_id}")
def get_video_thumbnails(
    video_id: str,
    service: FacebookService = Depends(get_facebook_service),
    current_user: User = Depends(get_current_active_user)
):
    """Get auto-generated thumbnails for a video.

    Returns:
        thumbnails: List of thumbnail URLs
    """
    try:
        thumbnails = service.get_video_thumbnails(video_id)
        return {"thumbnails": thumbnails}
    except Exception as e:
        raise HTTPException(status_code=500, detail=str(e))

@router.get("/locations/search")
def search_locations(
    q: str,
    type: str = "city",
    limit: int = 10,
    ad_account_id: Optional[str] = None,
    service: FacebookService = Depends(get_facebook_service),
    current_user: User = Depends(get_current_active_user)
):
    try:
        locations = service.search_locations(q, type, limit, ad_account_id)
        return [dict(loc) for loc in locations]
    except Exception as e:
        raise HTTPException(status_code=500, detail=str(e))


@router.patch("/adsets/{fb_adset_id}/status")
def update_adset_status(
    fb_adset_id: str,
    body: dict,
    db: Session = Depends(get_db),
    service: FacebookService = Depends(get_facebook_service),
    current_user: User = Depends(require_permission("campaigns:write")),
):
    """Pause or resume an ad set on Meta and sync status to local DB."""
    status = body.get("status")
    if status not in ("ACTIVE", "PAUSED"):
        raise HTTPException(status_code=400, detail="status must be ACTIVE or PAUSED")
    _assert_adset_allowed(current_user, fb_adset_id, db, service)
    try:
        service.update_adset_status(fb_adset_id, status)
        adset = db.query(FacebookAdSet).filter(FacebookAdSet.fb_adset_id == fb_adset_id).first()
        if adset:
            adset.status = status
            db.commit()
        return {"fb_adset_id": fb_adset_id, "status": status}
    except FacebookAPIError as e:
        raise _http_error_from_meta(e)
    except RuntimeError as e:
        raise HTTPException(status_code=400, detail=str(e))
    except Exception as e:
        raise HTTPException(status_code=500, detail=str(e))


@router.patch("/ads/{fb_ad_id}/status")
def update_ad_status(
    fb_ad_id: str,
    body: dict,
    db: Session = Depends(get_db),
    service: FacebookService = Depends(get_facebook_service),
    current_user: User = Depends(require_permission("campaigns:write")),
):
    """Pause or resume an individual ad on Meta and sync status to local DB."""
    status = body.get("status")
    if status not in ("ACTIVE", "PAUSED"):
        raise HTTPException(status_code=400, detail="status must be ACTIVE or PAUSED")
    _assert_ad_allowed(current_user, fb_ad_id, db, service)
    try:
        service.update_ad_status(fb_ad_id, status)
        # The ads-bulk status cache (60s) would otherwise show the pre-toggle status on a quick re-expand.
        try:
            from app.api.v1.auto_pause import _ad_status_cache
            _ad_status_cache.clear()
        except Exception:
            logger.warning("could not clear ad status cache", exc_info=True)
        ad = db.query(FacebookAd).filter(FacebookAd.fb_ad_id == fb_ad_id).first()
        if ad:
            ad.status = status
            db.commit()
        return {"fb_ad_id": fb_ad_id, "status": status}
    except FacebookAPIError as e:
        raise _http_error_from_meta(e)
    except RuntimeError as e:
        raise HTTPException(status_code=400, detail=str(e))
    except Exception as e:
        raise HTTPException(status_code=500, detail=str(e))


@router.patch("/campaigns/{campaign_id}/brand")
def assign_campaign_brand(
    campaign_id: str,
    body: dict,
    db: Session = Depends(get_db),
    current_user: User = Depends(get_current_active_user),
):
    """Assign (or clear) a brand on a synced Facebook campaign.
    Body: { "brand_id": "<uuid>" } or { "brand_id": null } to unassign.
    """
    brand_id = body.get("brand_id")
    campaign = db.query(FacebookCampaign).filter(FacebookCampaign.id == campaign_id).first()
    if not campaign:
        raise HTTPException(status_code=404, detail="Campaign not found")
    if current_user.allowed_account_ids() is not None:
        _assert_account_allowed(current_user, campaign.fb_account_id)
    if brand_id:
        brand = db.query(Brand).filter(Brand.id == brand_id).first()
        if not brand:
            raise HTTPException(status_code=404, detail="Brand not found")
    campaign.brand_id = brand_id
    db.commit()
    db.refresh(campaign)
    return {
        "id": campaign.id,
        "brand_id": campaign.brand_id,
        "brand_name": campaign.brand.name if campaign.brand else None,
    }


@router.patch("/adsets/{adset_id}/brand")
def assign_brand_to_adset(
    adset_id: str,
    body: Dict[str, Any],
    db: Session = Depends(get_db),
    current_user: User = Depends(get_current_active_user),
):
    """Assign or clear a brand on an ad set.

    Body: { "brand_id": "<uuid>" } or { "brand_id": null } to unassign.
    Brand assignment is stored at the ad set level so different ad sets
    within the same campaign can have different brands.
    """
    brand_id = body.get("brand_id")
    adset = db.query(FacebookAdSet).filter(FacebookAdSet.id == adset_id).first()
    if not adset:
        raise HTTPException(status_code=404, detail="Ad set not found")
    if current_user.allowed_account_ids() is not None:
        _assert_account_allowed(current_user, adset.fb_account_id)
    if brand_id:
        brand = db.query(Brand).filter(Brand.id == brand_id).first()
        if not brand:
            raise HTTPException(status_code=404, detail="Brand not found")
    adset.brand_id = brand_id
    db.commit()
    db.refresh(adset)
    return {
        "adset_id": adset_id,
        "brand_id": adset.brand_id,
        "brand_name": adset.brand.name if adset.brand else None,
    }


@router.get("/ads/{fb_ad_id}/creative")
def get_ad_creative(
    fb_ad_id: str,
    db: Session = Depends(get_db),
    service: FacebookService = Depends(get_facebook_service),
    current_user: User = Depends(get_current_active_user),
):
    """Fetch headline, body, CTA, and image URL for a single ad — used to pre-populate Ad Remix and Iterate.
    Also enriches the response with overlay fields (offer line, logo URL) from the local DB if available.
    """
    _assert_ad_allowed(current_user, fb_ad_id, db, service)
    try:
        creative = service.get_ad_creative(fb_ad_id)
        # Ads launched by Ad Builder have an exact per-ad copy record. Prefer it
        # over Meta's reconstructed creative response: asset-feed creatives can
        # expose only one representative title/body, while the local row retains
        # the copy selected for this specific ad.
        local_ad = db.query(FacebookAd).filter(FacebookAd.fb_ad_id == fb_ad_id).first()
        if local_ad:
            if local_ad.headlines:
                creative["headlines"] = local_ad.headlines
                creative["headline"] = local_ad.headlines[0]
            elif creative.get("headline"):
                creative["headlines"] = [creative["headline"]]
            if local_ad.bodies:
                creative["bodies"] = local_ad.bodies
                creative["body"] = local_ad.bodies[0]
            elif creative.get("body"):
                creative["bodies"] = [creative["body"]]
            if local_ad.description is not None:
                creative["description"] = local_ad.description
            if local_ad.cta:
                creative["cta"] = local_ad.cta
            if local_ad.website_url:
                creative["website_url"] = local_ad.website_url
                creative["link_url"] = local_ad.website_url
        # Enrich with the local GeneratedAd record as a fallback for creatives
        # pushed through BatchPushModal. Those pushes intentionally link the
        # generated asset instead of creating a FacebookAd row, so without this
        # fallback Iterate would depend on Meta's reconstructed/representative
        # copy even though the exact copy is already local.
        # This restores the offer line and logo URL on Iterate so Joel doesn't have to retype them.
        db_ad = db.query(GeneratedAd).filter(GeneratedAd.fb_ad_id == fb_ad_id).first()
        if db_ad:
            if not local_ad:
                if db_ad.headline:
                    creative["headline"] = db_ad.headline
                    creative["headlines"] = [db_ad.headline]
                if db_ad.body:
                    creative["body"] = db_ad.body
                    creative["bodies"] = [db_ad.body]
                if db_ad.description is not None:
                    creative["description"] = db_ad.description
                if db_ad.cta:
                    creative["cta"] = db_ad.cta
                # Meta commonly returns a small thumbnail for this lookup. The
                # local GeneratedAd image is the original full-resolution asset
                # created by BatchGenerate, so prefer it whenever available.
                if db_ad.image_url:
                    creative["image_url"] = db_ad.image_url
        creative["overlay_offer_line"] = db_ad.overlay_offer_line if db_ad else None
        creative["overlay_logo_url"] = db_ad.overlay_logo_url if db_ad else None
        return creative
    except RuntimeError as e:
        raise HTTPException(status_code=400, detail=str(e))
    except Exception as e:
        raise HTTPException(status_code=500, detail=str(e))


@router.get("/lead-forms")
def get_lead_forms(
    page_id: str = Query(..., min_length=1),
    service: FacebookService = Depends(get_facebook_service),
    current_user: User = Depends(get_current_active_user),
):
    """Fetch active lead gen forms for a Facebook Page — used when pushing to OUTCOME_LEADS ad sets."""
    try:
        return service.get_lead_forms(page_id)
    except Exception as e:
        raise HTTPException(status_code=500, detail=str(e))


# CTA label → Meta API enum
CTA_MAP = {
    "learn more": "LEARN_MORE",
    "get quote": "GET_QUOTE",
    "get my quote": "GET_QUOTE",
    "get a free quote": "GET_QUOTE",
    "see my rate": "GET_QUOTE",
    "compare rates": "GET_QUOTE",
    "check if i qualify": "GET_QUOTE",
    "see options": "LEARN_MORE",
    "find out now": "LEARN_MORE",
    "sign up": "SIGN_UP",
    "contact us": "CONTACT_US",
    "apply now": "APPLY_NOW",
    "get started": "GET_STARTED",
    "book now": "BOOK_TRAVEL",
    "download": "DOWNLOAD",
    "subscribe": "SUBSCRIBE",
    "shop now": "SHOP_NOW",
}

def resolve_cta(cta_text: str) -> str:
    """Map a human-readable CTA string to a Meta CTA type enum. Defaults to LEARN_MORE."""
    return CTA_MAP.get(cta_text.lower().strip(), "LEARN_MORE")


def _release_research_test_claim(db: Session, research_test, request_id: str) -> None:
    """Release a research test's launch_claim_id back to None.

    Only call this when the failure is unambiguous (nothing spend-bearing
    happened yet, or the ad already exists and only bookkeeping failed).
    Without this, ANY failure between the claim and success — a bad image,
    a rejected creative, a transient network error — left the claim set
    forever: no other code path ever cleared it, so every retry (which mints
    a fresh request_id on modal reopen) hit "already claimed by another
    launch" indefinitely, even though it was the buyer's own dead attempt.
    """
    if not research_test:
        return
    db.query(ResearchTestBacklogItem).filter(
        ResearchTestBacklogItem.id == research_test.id,
        ResearchTestBacklogItem.launch_claim_id == request_id,
    ).update({ResearchTestBacklogItem.launch_claim_id: None}, synchronize_session=False)
    db.commit()


def _resolve_push_campaign_id(db: Session, service, adset_id: str, fallback: Optional[str]) -> Optional[str]:
    """Campaign id for the attribution row written after a push. Never raises.

    The ad already exists on Meta when this runs, so a throttled or failed lookup must not take the
    whole GeneratedAd row (the revenue join) down with it. Local DB first — an ad set never changes
    campaign, and it saves a Meta call on the response path; Meta only if the ad set isn't synced.
    """
    try:
        row = (
            db.query(FacebookCampaign.fb_campaign_id)
            .join(FacebookAdSet, FacebookAdSet.campaign_id == FacebookCampaign.id)
            .filter(FacebookAdSet.fb_adset_id == str(adset_id), FacebookCampaign.fb_campaign_id.isnot(None))
            .first()
        )
        if row and row[0]:
            return row[0]
    except Exception as e:
        try:
            db.rollback()
        except Exception:
            pass
        logging.warning("push-to-meta: local campaign lookup for ad set %s failed: %s", adset_id, e)
    try:
        cid = AdSet(adset_id, api=service.api).api_get(fields=['campaign_id']).get('campaign_id')
        if cid:
            return cid
    except Exception as e:
        logging.warning("push-to-meta: Meta campaign lookup for ad set %s failed: %s", adset_id, e)
        # Don't trust the browser-sent campaign id for a revenue row once Meta couldn't confirm it: the
        # row is still written (fb_ad_id is the RedTrack join key) with the campaign left blank.
        logging.warning("push-to-meta: ad set %s campaign unresolved (client sent %s) — stored blank", adset_id, fallback)
        return None
    return fallback or None


# ── push-to-meta duplicate-ad guard (12/01 review H1/H2) ─────────────────────
# A launch row in "preparing" younger than this is treated as still running. Older ones are a dead attempt
# and may be reclaimed. The image upload is the slow step; 10 min is far beyond a healthy push.
_PUSH_PREPARING_TTL_SECONDS = 600
# Unknown/temporary errors plus throttles: Meta can answer these while a write is still being applied, and a wrong
# "definitive" here means a duplicate live ad, while a wrong "ambiguous" only costs one extra lookup.
_AMBIGUOUS_META_CODES = {1, 2, 4, 17, 32, 341, 613} | set(range(80000, 80015))


def _push_fingerprint(adset_id, image_url, headline, body_copy, ad_name) -> str:
    """Identity of one ad (ignoring status): the same creative into the same ad set is a duplicate however it is retried."""
    raw = "\x1f".join(str(x or "").strip() for x in (adset_id, image_url, headline, body_copy, ad_name))
    return hashlib.sha256(raw.encode("utf-8")).hexdigest()


def _launch_row_age_seconds(row) -> float:
    # A 'started' row is as old as its ad-create write, not its row (the upload before it can take minutes).
    created = (getattr(row, "started_at", None) if row.status == "started" else None) or getattr(row, "created_at", None)
    if created is None:
        return 0.0  # unknown age: treat as fresh (blocks, never reclaims)
    if created.tzinfo is None:
        created = created.replace(tzinfo=timezone.utc)
    return (datetime.now(timezone.utc) - created).total_seconds()


def _launch_row_blocks(row) -> bool:
    if row.status == "started":
        return True
    return row.status == "preparing" and _launch_row_age_seconds(row) < _PUSH_PREPARING_TTL_SECONDS


# service.get_ads() only lists ACTIVE/PAUSED. An ad under a paused ad set/campaign, or still in review, has a
# different effective_status and would look "missing", which would let the guard release and allow a duplicate.
# DELETED is deliberately absent: a buyer-deleted ad is gone.
_ANY_LIVE_AD_STATUS = [
    "ACTIVE", "PAUSED", "PENDING_REVIEW", "DISAPPROVED", "PREAPPROVED", "PENDING_BILLING_INFO",
    "CAMPAIGN_PAUSED", "ADSET_PAUSED", "IN_PROCESS", "WITH_ISSUES", "ARCHIVED",
]


def _find_ad_for_creative(service, adset_id: str, creative_id: str):
    """(listing_ok, ad_id). ad_id is the ad in this ad set that uses the creative, if any. Never raises."""
    try:
        ads = AdSet(adset_id, api=service.api).get_ads(
            fields=["id", "creative"], params={"effective_status": _ANY_LIVE_AD_STATUS, "limit": 200},
        )
        for ad in ads:
            creative = ad.get("creative") or {}
            if str(creative.get("id") or "") == str(creative_id):
                return True, ad.get("id")
        return True, None
    except Exception as e:
        logging.warning("push-to-meta: couldn't list ads of ad set %s to reconcile a launch: %s", adset_id, e)
        return False, None


def _reconcile_blocking_launch(db: Session, service, row):
    """Ask Meta whether a 'started' launch actually created its ad. Returns ("completed", replay_payload),
    ("released", None) when Meta confirms (after the TTL) that no ad exists, or (None, None) when unresolved."""
    if row.status != "started" or not row.fb_creative_id or not row.adset_id:
        return None, None
    listing_ok, ad_id = _find_ad_for_creative(service, row.adset_id, row.fb_creative_id)
    if ad_id:
        db.query(MetaLaunchRequest).filter(
            MetaLaunchRequest.id == row.id, MetaLaunchRequest.status == "started",
        ).update({"status": "completed", "fb_ad_id": ad_id, "completed_at": sa_func.now()}, synchronize_session=False)
        db.commit()
        return "completed", {
            "success": True, "replayed": True, "reconciled": True, "ad_id": ad_id,
            "creative_id": row.fb_creative_id, "generated_ad_id": row.generated_ad_id,
            "attribution_linked": row.generated_ad_id is not None,
        }
    if listing_ok and _launch_row_age_seconds(row) >= _PUSH_PREPARING_TTL_SECONDS:
        # Meta answered and the creative has no ad (past the window in which a slow write could still land).
        db.query(MetaLaunchRequest).filter(
            MetaLaunchRequest.id == row.id, MetaLaunchRequest.status == "started",
        ).delete(synchronize_session=False)
        db.commit()
        return "released", None
    return None, None


def _meta_error_code(exc):
    code = getattr(exc, "code", None)
    if code is None and callable(getattr(exc, "api_error_code", None)):
        try:
            code = exc.api_error_code()
        except Exception:
            code = None
    try:
        return int(code)
    except (TypeError, ValueError):
        return None


def _push_failure_is_definitive(exc) -> bool:
    """After the ad-create write started: True only when Meta clearly REJECTED it, so no ad exists.
    Codes 1/2, 5xx, timeouts, a missing id in the response, anything unrecognised: ambiguous."""
    if not isinstance(exc, (FacebookAPIError, FacebookRequestError)):
        return False
    code = _meta_error_code(exc)
    if code is None or code in _AMBIGUOUS_META_CODES:
        return False
    # FacebookAPIError is raised `from` the original FacebookRequestError, whose body can say is_transient.
    origin = exc if isinstance(exc, FacebookRequestError) else getattr(exc, "__cause__", None)
    if callable(getattr(origin, "body", None)):
        try:
            err = (origin.body() or {}).get("error", {})
            if isinstance(err, dict) and err.get("is_transient"):
                return False
        except Exception:
            return False
    http = None
    if callable(getattr(exc, "http_status", None)):
        try:
            http = exc.http_status()
        except Exception:
            http = None
    return not (isinstance(http, int) and http >= 500)


def _abandon_preparing_launch(db: Session, request_id: str, attempt_token: str) -> None:
    """Remove this attempt's own 'preparing' row after a failure that happened before any ad write, so an
    immediate retry isn't blocked. Conditional on the token: never touches a row another attempt now owns."""
    try:
        db.rollback()
        db.query(MetaLaunchRequest).filter(
            MetaLaunchRequest.id == request_id,
            MetaLaunchRequest.attempt_token == attempt_token,
            MetaLaunchRequest.status == "preparing",
        ).delete(synchronize_session=False)
        db.commit()
    except Exception as e:
        logging.warning("push-to-meta: couldn't clear preparing row %s: %s", request_id, e)
        try:
            db.rollback()
        except Exception:
            pass


def _link_generated_ad(db, *, body, image_url, headline, body_copy, cta_label, adset_id, ad_id, creative_id,
                       research_test, claim_id, campaign_id):
    """Write + link the GeneratedAd attribution row (generated_ads.fb_ad_id -> RedTrack sub1). Never raises:
    the ad already exists on Meta, so a bookkeeping failure must not undo or hide the push."""
    try:
        ga = GeneratedAd(
            id=str(uuid.uuid4()),
            brand_id=body.get("brand_id") or None,
            product_id=body.get("product_id") or None,
            profile_id=body.get("profile_id") or None,
            image_url=image_url or None,
            headline=headline or None,
            body=body_copy or None,
            cta=cta_label or None,
            niche=body.get("niche") or None,
            angle=body.get("angle") or None,
            source_ad_id=body.get("source_ad_id") or None,
            fb_ad_id=ad_id,
            fb_adset_id=adset_id,
            fb_campaign_id=campaign_id,
            fb_creative_id=creative_id,
        )
        db.add(ga)
        if research_test:
            research_test.generated_ad_id = ga.id
            research_test.launch_claim_id = None
        db.commit()
        return ga.id
    except Exception as link_err:
        db.rollback()
        logging.warning("push-to-meta: ad %s created on Meta but GeneratedAd link failed: %s", ad_id, link_err)
        # The rollback also undid the claim release; free it in its own statement so a real launch success
        # can't leave the test stuck behind a failed attribution link.
        _release_research_test_claim(db, research_test, claim_id)
        return None


@router.post("/push-to-meta")
def push_to_meta(
    body: Dict[str, Any],
    service: FacebookService = Depends(get_facebook_service),
    # Creating an ad on Meta (it can be ACTIVE and spend) needs the same write permission as every other create route;
    # this one used to accept any logged-in user, including read-only roles.
    current_user: User = Depends(require_permission("campaigns:write")),
    db: Session = Depends(get_db),
):
    """
    Push a remix concept directly to Meta as a new ad (status=PAUSED by default).

    Required fields:
      - adset_id       : Facebook ad set ID to attach the ad to
      - page_id        : Facebook Page ID for the creative
      - website_url    : Destination URL for the ad
      - headline       : Ad headline (from remix concept)
      - body_copy      : Ad body copy (from remix concept)
      - cta_button     : CTA label (mapped to Meta enum)
      - image_url      : URL of the generated image (from R2/kie.ai)

    Optional:
      - ad_name        : Name for the ad in Meta (defaults to headline)
      - status         : PAUSED (default, safe) or ACTIVE

    Optional attribution metadata — when provided, a GeneratedAd record is created
    and linked to the pushed Meta ad so revenue can be attributed later
    (generated_ads.fb_ad_id -> RedTrack sub1):
      - brand_id, product_id, profile_id, niche, angle, source_ad_id
      - campaign_id    : Meta campaign ID (for rollups)
    """
    adset_id      = body.get("adset_id")
    page_id       = body.get("page_id")
    website_url   = (body.get("website_url") or "").strip()
    lead_form_id  = (body.get("lead_form_id") or "").strip()
    headline      = body.get("headline", "").strip()
    body_copy     = body.get("body_copy", "").strip()
    cta_label     = body.get("cta_button", "Learn More")
    image_url     = str(body.get("image_url") or "").strip()
    ad_name       = body.get("ad_name") or headline[:40] or "Remix Ad"
    status        = body.get("status", "PAUSED")
    request_id    = (body.get("request_id") or "").strip()
    research_test_backlog_id = (body.get("research_test_backlog_id") or "").strip() or None

    # Only the two statuses a launch may create, normalised (a client sending null/lower-case/DELETED/ARCHIVED used to
    # reach Meta unchecked, and the response echoed it back as if it had been applied).
    status = (str(status).strip().upper() if status is not None else "") or "PAUSED"   # null/blank -> the safe default
    if status not in {"ACTIVE", "PAUSED"}:
        raise HTTPException(status_code=400, detail="status must be ACTIVE or PAUSED")

    if not adset_id:
        raise HTTPException(status_code=400, detail="adset_id is required")
    if not request_id:
        raise HTTPException(status_code=400, detail="request_id is required")
    if image_url:   # a missing one is reported with the other required fields below
        _require_http_image_url(image_url)
    prior = db.query(MetaLaunchRequest).filter(MetaLaunchRequest.id == request_id).first()
    if prior:
        if prior.status == "completed":
            return {
                "success": True, "replayed": True, "ad_id": prior.fb_ad_id,
                "creative_id": prior.fb_creative_id, "generated_ad_id": prior.generated_ad_id,
                "attribution_linked": prior.generated_ad_id is not None,
            }
        if prior.status == "preparing":
            if _launch_row_age_seconds(prior) < _PUSH_PREPARING_TTL_SECONDS:
                # Never delete a live attempt's row: a second pipeline would reach create_ad twice (12/01 H1).
                raise HTTPException(status_code=409, detail="This push is already running. Wait for it to finish before trying again.")
            # Dead attempt (older than the TTL). Free its stale research-test claim; the row itself is reclaimed
            # with a conditional UPDATE below, never delete + re-insert.
            db.query(ResearchTestBacklogItem).filter(
                ResearchTestBacklogItem.launch_claim_id == request_id,
                ResearchTestBacklogItem.created_by == current_user.id,
            ).update({ResearchTestBacklogItem.launch_claim_id: None}, synchronize_session=False)
            db.commit()
        # "started" falls through to the reconcile step below.
    # Highest-consequence endpoint (creates a live ad) — enforce that a scoped
    # user can only push into an ad set within their assigned accounts.
    _assert_adset_allowed(current_user, adset_id, db, service)
    # Any unresolved launch of this same ad (same request_id, or a NEW request_id with identical content, which
    # is what reopening the modal produces) blocks a second create. 'started' rows are checked against Meta first.
    fingerprint = _push_fingerprint(adset_id, image_url, headline, body_copy, ad_name)
    try:
        if db.get_bind().dialect.name == "postgresql":
            # Serialise two first-calls for the SAME ad (different request_ids, e.g. two tabs or two buyers):
            # the lock holds until the claim row below is committed, so the second one sees it.
            lock_key = int(hashlib.sha256(f"push:{adset_id}:{fingerprint}".encode()).hexdigest()[:15], 16)
            db.execute(sa_text("SELECT pg_advisory_xact_lock(:k)"), {"k": lock_key})
    except Exception as lock_err:
        logging.warning("push-to-meta: advisory lock unavailable (%s); continuing without it", lock_err)
    candidates = db.query(MetaLaunchRequest).filter(
        MetaLaunchRequest.adset_id == str(adset_id),
        MetaLaunchRequest.fingerprint == fingerprint,
        MetaLaunchRequest.status.in_(("started", "preparing")),
    ).all()
    if prior and prior.id not in {c.id for c in candidates}:
        candidates.append(prior)
    still_blocked = []
    for blocker in [c for c in candidates if _launch_row_blocks(c)]:
        blocker_id = blocker.id  # read before reconcile: it may delete the row and expire this object
        kind, replay = _reconcile_blocking_launch(db, service, blocker)
        if kind == "completed":
            # The first attempt never got to write the attribution row. This request carries the same
            # attribution metadata, so write it now (revenue joins on generated_ads.fb_ad_id).
            claimed_test = None
            if research_test_backlog_id:
                claimed_test = db.query(ResearchTestBacklogItem).filter(
                    ResearchTestBacklogItem.id == research_test_backlog_id,
                    ResearchTestBacklogItem.created_by == current_user.id,
                    ResearchTestBacklogItem.generated_ad_id.is_(None),
                ).first()
            ga_id = replay["generated_ad_id"] or _link_generated_ad(
                db, body=body, image_url=image_url, headline=headline, body_copy=body_copy, cta_label=cta_label,
                adset_id=adset_id, ad_id=replay["ad_id"], creative_id=replay["creative_id"],
                research_test=claimed_test, claim_id=blocker_id,
                campaign_id=_resolve_push_campaign_id(db, service, adset_id, body.get("campaign_id")),
            )
            if ga_id and not replay["generated_ad_id"]:
                db.query(MetaLaunchRequest).filter(MetaLaunchRequest.id == blocker_id).update(
                    {"generated_ad_id": ga_id}, synchronize_session=False)
                db.commit()
            replay["generated_ad_id"] = ga_id
            replay["attribution_linked"] = ga_id is not None
            return replay
        if kind == "released":
            # Meta confirmed no ad exists: the dead launch's research-test claim must not outlive it.
            db.query(ResearchTestBacklogItem).filter(
                ResearchTestBacklogItem.launch_claim_id == blocker_id,
                ResearchTestBacklogItem.created_by == current_user.id,
            ).update({ResearchTestBacklogItem.launch_claim_id: None}, synchronize_session=False)
            db.commit()
        else:
            still_blocked.append(blocker)
    if still_blocked:
        if any(b.status == "started" for b in still_blocked):
            raise HTTPException(status_code=409, detail="This push may already have reached Meta, and Meta hasn't confirmed either way yet. Check Ads Manager, or try again in a few minutes. Nothing was created now.")
        raise HTTPException(status_code=409, detail="This push is already running. Wait for it to finish before trying again.")
    prior = db.query(MetaLaunchRequest).filter(MetaLaunchRequest.id == request_id).first()
    # Resolve buyer-owned research context only after the idempotency replay
    # path. A completed retry must remain replayable even if the buyer later
    # archives or removes its local test record.
    research_test = None
    if research_test_backlog_id:
        research_test = db.query(ResearchTestBacklogItem).filter(
            ResearchTestBacklogItem.id == research_test_backlog_id,
            ResearchTestBacklogItem.created_by == current_user.id,
        ).first()
        if not research_test:
            raise HTTPException(status_code=404, detail="Research test backlog item not found")
        if research_test.generated_ad_id:
            raise HTTPException(status_code=409, detail="This research test is already linked to a BHM ad. Create a new test decision before launching another variation.")
        if research_test.launch_claim_id:
            raise HTTPException(status_code=409, detail="This research test already has a launch in progress or awaiting reconciliation.")
    # The ad set is the authoritative scope for this one-click flow.  Never
    # use the server's default account just because the browser omitted it:
    # that can upload/create against a different account than the selected ad set.
    ad_account_id = _resolve_account_for_adset(adset_id, db, service)
    if not ad_account_id:
        raise HTTPException(status_code=400, detail="Can't resolve the selected ad set's ad account. Re-sync and retry.")
    if not page_id:
        raise HTTPException(status_code=400, detail="page_id is required")
    if not image_url:
        raise HTTPException(status_code=400, detail="image_url is required")
    if not headline:
        raise HTTPException(status_code=400, detail="headline is required")
    if not body_copy:
        raise HTTPException(status_code=400, detail="body_copy is required")
    # For lead gen campaigns, lead_form_id replaces website_url
    if not lead_form_id and (not website_url or not website_url.startswith("http")):
        raise HTTPException(status_code=400, detail="website_url is required for non-lead-gen campaigns")

    # Claim the test and create a durable request record in one transaction
    # before any external write. This closes the cross-browser race where two
    # launches both observe an unlinked test and reach Meta.
    if research_test:
        claimed = db.query(ResearchTestBacklogItem).filter(
            ResearchTestBacklogItem.id == research_test.id,
            ResearchTestBacklogItem.created_by == current_user.id,
            ResearchTestBacklogItem.generated_ad_id.is_(None),
            ResearchTestBacklogItem.launch_claim_id.is_(None),
        ).update({ResearchTestBacklogItem.launch_claim_id: request_id}, synchronize_session=False)
        if claimed != 1:
            db.rollback()
            raise HTTPException(status_code=409, detail="This research test was claimed by another launch. Reconcile it before retrying.")
    # Create a durable request record before work begins. It remains safely
    # retryable while preparing; it becomes a reconciliation guard immediately
    # before the final ad-create write.
    attempt_token = uuid.uuid4().hex
    if prior:
        # Reclaim a dead 'preparing' row atomically (the TTL check above already passed for it).
        token_match = (MetaLaunchRequest.attempt_token == prior.attempt_token
                       if prior.attempt_token is not None else MetaLaunchRequest.attempt_token.is_(None))
        reclaimed = db.query(MetaLaunchRequest).filter(
            MetaLaunchRequest.id == request_id, MetaLaunchRequest.status == "preparing", token_match,
        ).update({
            "attempt_token": attempt_token, "created_at": sa_func.now(), "adset_id": str(adset_id),
            "fingerprint": fingerprint, "user_id": str(current_user.id),
        }, synchronize_session=False)
        if reclaimed != 1:
            db.rollback()
            raise HTTPException(status_code=409, detail="This push is already running. Wait for it to finish before trying again.")
        db.commit()
    else:
        try:
            db.add(MetaLaunchRequest(
                id=request_id, status="preparing", attempt_token=attempt_token, adset_id=str(adset_id),
                fingerprint=fingerprint, user_id=str(current_user.id),
            ))
            db.commit()
        except IntegrityError:
            db.rollback()
            raise HTTPException(status_code=409, detail="This push is already running. Wait for it to finish before trying again.")

    # Tracks whether the ad-create step may have already reached Meta. Before
    # this flips, any failure is unambiguous (nothing was spend-bearing yet)
    # and it's safe to release the research-test claim so an ordinary retry
    # isn't permanently blocked. After it flips, a Meta response can be
    # ambiguous (see the "started" comment below) — the claim must stay in
    # place, matching the deliberate MetaLaunchRequest "started" reconciliation
    # guard, so a fresh request_id can't bypass it and risk a real duplicate ad.
    ad_create_ambiguous = False
    try:
        # Step 1: Upload image → get image hash
        image_hash = service.upload_image(image_url, ad_account_id)

        # Step 2: Create ad creative (lead gen or standard link-click)
        creative_payload = {
            "page_id": page_id,
            "image_hash": image_hash,
            "headline": headline,
            "primary_text": body_copy,
            "cta": resolve_cta(cta_label),
            "creative_name": f"Creative — {ad_name}",
        }
        if lead_form_id:
            creative_payload["lead_gen_form_id"] = lead_form_id
        else:
            creative_payload["website_url"] = website_url

        creative = service.create_creative(creative_payload, ad_account_id)
        creative_id = creative.get_id_assured()

        # From this point forward an ad-create response can be ambiguous.
        # Persist the guard immediately before that final spend-bearing write.
        # Conditional on this attempt's token: a displaced attempt matches zero rows and must not reach Meta.
        advanced = db.query(MetaLaunchRequest).filter(
            MetaLaunchRequest.id == request_id,
            MetaLaunchRequest.attempt_token == attempt_token,
            MetaLaunchRequest.status == "preparing",
        ).update({"status": "started", "fb_creative_id": creative_id, "started_at": sa_func.now()}, synchronize_session=False)
        if advanced != 1:
            db.rollback()
            raise HTTPException(status_code=409, detail="This push was taken over by another attempt. Nothing was created here.")
        db.commit()
        ad_create_ambiguous = True

        # Step 3: Create ad (PAUSED by default — Joel activates in Meta after review).
        # RedTrack macros are already set on the creative's url_tags (Step 2).
        ad = service.create_ad({
            "adset_id": adset_id,
            "creative_id": creative_id,
            "name": strip_unresolved_tokens(ad_name),
            "status": status,
        }, ad_account_id)

        ad_id = ad.get_id_assured()
        account_id_clean = ad_account_id.replace('act_', '')

        # Persist + link a GeneratedAd so this remix creative can be attributed to revenue.
        # fb_ad_id is the primary RedTrack sub1 join key. Never let a bookkeeping failure
        # undo a successful Meta push — the ad already exists on Meta at this point.
        generated_ad_id = _link_generated_ad(
            db, body=body, image_url=image_url, headline=headline, body_copy=body_copy, cta_label=cta_label,
            adset_id=adset_id, ad_id=ad_id, creative_id=creative_id, research_test=research_test,
            claim_id=request_id,
            campaign_id=_resolve_push_campaign_id(db, service, adset_id, body.get("campaign_id")),
        )

        launch = db.query(MetaLaunchRequest).filter(MetaLaunchRequest.id == request_id).first()
        launch.status = "completed"
        launch.fb_ad_id = ad_id
        launch.fb_creative_id = creative_id
        launch.generated_ad_id = generated_ad_id
        db.commit()

        return {
            "success": True,
            "ad_id": ad_id,
            "creative_id": creative_id,
            "image_hash": image_hash,
            "status": status,
            "generated_ad_id": generated_ad_id,
            "research_test_backlog_id": research_test_backlog_id if generated_ad_id else None,
            "attribution_linked": generated_ad_id is not None,
            "meta_url": f"https://www.facebook.com/adsmanager/manage/ads?act={account_id_clean}&selected_ad_ids={ad_id}"
        }

    except HTTPException:
        # Raised above (displaced attempt). Its research claim and row belong to the attempt that took over.
        raise
    except Exception as e:
        if isinstance(e, FacebookRequestError):
            try:
                meta_body = e.body()
                meta_msg = meta_body.get("error", {}).get("message") or str(e)
            except Exception:
                meta_msg = str(e)
        else:
            meta_msg = str(e)
        if not ad_create_ambiguous:
            # Nothing spend-bearing happened: free the claim and this attempt's row so a retry works at once.
            _release_research_test_claim(db, research_test, request_id)
            _abandon_preparing_launch(db, request_id, attempt_token)
            if isinstance(e, FacebookRequestError):
                raise HTTPException(status_code=400, detail=f"Meta API error: {meta_msg}")
            if isinstance(e, (ValueError, RuntimeError, FacebookBadObjectError)):
                raise HTTPException(status_code=400, detail=str(e))
            raise HTTPException(status_code=500, detail=f"Push to Meta failed: {str(e)}")
        if _push_failure_is_definitive(e):
            # Meta explicitly rejected the create (e.g. invalid parameter): no ad exists, so release the guard.
            try:
                db.rollback()
                db.query(MetaLaunchRequest).filter(
                    MetaLaunchRequest.id == request_id, MetaLaunchRequest.status == "started",
                ).delete(synchronize_session=False)
                db.commit()
            except Exception:
                db.rollback()
            _release_research_test_claim(db, research_test, request_id)
            raise HTTPException(status_code=400, detail=f"Meta API error: {meta_msg}")
        # Ambiguous: the ad may exist. Row stays 'started' (and the research claim stays) so the next attempt
        # checks Meta before it can create anything. 502 = "unknown", not "rejected".
        logging.warning("push-to-meta: ambiguous create_ad failure for %s: %s", request_id, e)
        raise HTTPException(
            status_code=502,
            detail="Meta didn't confirm whether this ad was created. Don't retry yet: the next attempt checks Meta first, and nothing is duplicated.",
        )
