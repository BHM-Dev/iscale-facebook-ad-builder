"""Read-only winning-creative performance endpoint."""
from datetime import date
import logging
from typing import Literal, Optional

from fastapi import APIRouter, Depends, HTTPException, Query
from sqlalchemy.exc import IntegrityError
from sqlalchemy.orm import Session

from app.api.v1.facebook import _resolve_scoped_default_account
from app.core.deps import get_current_active_user
from app.database import get_db
from pydantic import BaseModel
from app.models import CreativeAwarenessTag, normalize_account_id
from app.services.winners_service import (
    AWARENESS_LEVELS, concept_tag_key, get_winner_base_rows, rank_winner_rows, rollup_by_awareness, rollup_by_format,
)

router = APIRouter()
logger = logging.getLogger(__name__)


def _validate_request(current_user, ad_account_id, date_preset, date_from, date_to):
    """Shared account + date validation for every winners endpoint. Returns (account_id, date_preset)."""
    account_id = _resolve_scoped_default_account(current_user, ad_account_id)
    if not account_id:
        raise HTTPException(status_code=400, detail="Select an ad account.")
    if bool(date_from) != bool(date_to):
        raise HTTPException(status_code=400, detail="date_from and date_to must be provided together.")
    if date_from and date_to:
        try:
            start, end = date.fromisoformat(date_from), date.fromisoformat(date_to)
        except ValueError as exc:
            raise HTTPException(status_code=400, detail="Dates must use YYYY-MM-DD.") from exc
        if start > end:
            raise HTTPException(status_code=400, detail="date_from must be on or before date_to.")
        # Explicit dates are the Meta contract; the placeholder preset must not
        # produce a separate cache entry for the same range.
        date_preset = "custom"
    return account_id, date_preset


def _awareness_tags(db: Session, account_id: str) -> dict[str, str]:
    """{concept_key: level} for one account. Read per request, never cached with the base rows."""
    rows = db.query(CreativeAwarenessTag).filter(CreativeAwarenessTag.ad_account_id == normalize_account_id(account_id)).all()
    return {row.concept_key: row.awareness_level for row in rows}


@router.get("")
def get_winners(
    ad_account_id: Optional[str] = Query(None),
    date_preset: str = Query("last_14d"),
    date_from: Optional[str] = Query(None),
    date_to: Optional[str] = Query(None),
    group_by: Literal["creative", "concept", "headline"] = Query("creative"),
    min_leads: int = Query(10, ge=1, le=10000),
    db: Session = Depends(get_db),
    current_user=Depends(get_current_active_user),
):
    account_id, date_preset = _validate_request(current_user, ad_account_id, date_preset, date_from, date_to)
    try:
        payload, cache_hit = get_winner_base_rows(
            db, normalize_account_id(account_id), date_preset, date_from, date_to, group_by
        )
    except Exception as exc:
        logger.exception("Could not load winning ads for %s", normalize_account_id(account_id))
        raise HTTPException(status_code=502, detail="Could not load winning ads right now.") from exc

    rows = rank_winner_rows(payload["rows"], min_leads, payload["max_cpl_available"])
    # Revenue and profit follow the same permission as the P&L; without it the page still ranks by leads/CPL.
    if not current_user.has_permission("pnl:read"):
        for row in rows:
            for field in ("est_revenue", "est_profit", "rt_revenue"):
                row[field] = None
    if group_by != "headline":
        tags = _awareness_tags(db, account_id)
        rows = [{**row, "awareness": tags.get(concept_tag_key(row))} for row in rows]
    ranked_count = sum(1 for row in rows if row["enough_data"])
    return {
        **{key: value for key, value in payload.items() if key != "rows"},
        "ad_account_id": normalize_account_id(account_id),
        "min_leads": min_leads,
        "ranked_count": ranked_count,
        "total_count": len(rows),
        "cache_hit": cache_hit,
        "rows": rows,
    }



@router.get("/variables")
def get_winner_variables(
    ad_account_id: Optional[str] = Query(None),
    date_preset: str = Query("last_14d"),
    date_from: Optional[str] = Query(None),
    date_to: Optional[str] = Query(None),
    dimension: Literal["format", "awareness"] = Query("format"),
    min_leads: int = Query(10, ge=1, le=10000),
    db: Session = Depends(get_db),
    current_user=Depends(get_current_active_user),
):
    """Spend, leads and estimated profit rolled up by a creative variable (read-only).

    `format` is parsed from the creative name. `awareness` comes only from tags a person set on
    the concept (untagged spend is its own bucket). Rolls up the same creative-grain rows (and 15-minute cache) as `GET /winners`.
    """
    account_id, date_preset = _validate_request(current_user, ad_account_id, date_preset, date_from, date_to)
    try:
        payload, cache_hit = get_winner_base_rows(
            db, normalize_account_id(account_id), date_preset, date_from, date_to, "creative"
        )
    except Exception as exc:
        logger.exception("Could not load creative variables for %s", normalize_account_id(account_id))
        raise HTTPException(status_code=502, detail="Could not load creative variables right now.") from exc

    if dimension == "awareness":
        result = rollup_by_awareness(payload["rows"], _awareness_tags(db, account_id), min_leads)
    else:
        result = rollup_by_format(payload["rows"], min_leads)
    # Profit follows the P&L permission, same as GET /winners.
    if not current_user.has_permission("pnl:read"):
        for row in result["rows"]:
            row["est_profit"] = None
            row["profit_per_dollar"] = None
    return {
        **result,
        "ad_account_id": normalize_account_id(account_id),
        "min_leads": min_leads,
        "date_preset": payload["date_preset"],
        "date_from": payload["date_from"],
        "date_to": payload["date_to"],
        "max_cpl_available": payload["max_cpl_available"],
        "max_cpl_reason": payload["max_cpl_reason"],
        "profit_hidden": not current_user.has_permission("pnl:read"),
        "cache_hit": cache_hit,
    }


class AwarenessTagIn(BaseModel):
    ad_account_id: Optional[str] = None
    concept: str
    level: Optional[str]  # required: an explicit null clears the tag, an omitted field is a 422


@router.put("/awareness")
def set_awareness_tag(
    body: AwarenessTagIn,
    db: Session = Depends(get_db),
    current_user=Depends(get_current_active_user),
):
    """Set or clear the awareness level of one concept in one ad account."""
    account_id = _resolve_scoped_default_account(current_user, body.ad_account_id)
    if not account_id:
        raise HTTPException(status_code=400, detail="Select an ad account.")
    account_id = normalize_account_id(account_id)
    key = str(body.concept or "").strip().casefold()
    if not key:
        raise HTTPException(status_code=400, detail="Concept is required.")
    if body.level is not None and body.level not in AWARENESS_LEVELS:
        raise HTTPException(status_code=400, detail=f"level must be one of: {', '.join(AWARENESS_LEVELS)}.")
    existing = db.query(CreativeAwarenessTag).filter_by(ad_account_id=account_id, concept_key=key).first()
    if body.level is None:
        if existing:
            db.delete(existing)
            db.commit()
        return {"concept_key": key, "level": None}
    tagged_by = getattr(current_user, "email", None)
    if existing:
        existing.awareness_level = body.level
        existing.tagged_by = tagged_by
    else:
        db.add(CreativeAwarenessTag(
            ad_account_id=account_id, concept_key=key, concept_label=body.concept.strip()[:200],
            awareness_level=body.level, tagged_by=tagged_by,
        ))
    try:
        db.commit()
    except IntegrityError:
        # Two first-time writes for the same concept (e.g. 1x1 and 4x5 rows tagged back to back).
        db.rollback()
        existing = db.query(CreativeAwarenessTag).filter_by(ad_account_id=account_id, concept_key=key).first()
        if not existing:
            raise
        existing.awareness_level = body.level
        existing.tagged_by = tagged_by
        db.commit()
    return {"concept_key": key, "level": body.level}
