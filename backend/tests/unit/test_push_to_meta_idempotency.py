"""push-to-meta: one request / one ad must never reach Meta's create_ad twice (12/01 review H1, H2).

Runs the real handler against an in-memory SQLite copy of the launch tables with a fake Meta service.
"""
from datetime import datetime, timedelta, timezone
from types import SimpleNamespace
from unittest.mock import MagicMock

import pytest
from fastapi import HTTPException
from sqlalchemy import create_engine
from sqlalchemy.orm import sessionmaker
from sqlalchemy.pool import StaticPool

from app.api.v1 import facebook as fb
from app.models import GeneratedAd, MetaLaunchRequest, ResearchTestBacklogItem
from app.services.facebook_service import FacebookAPIError

ADSET = "120000000000001"
USER = SimpleNamespace(id="user-1")


@pytest.fixture
def db():
    engine = create_engine("sqlite://", poolclass=StaticPool, connect_args={"check_same_thread": False})
    for model in (MetaLaunchRequest, ResearchTestBacklogItem, GeneratedAd):
        model.__table__.create(engine)
    session = sessionmaker(bind=engine)()
    yield session
    session.close()


def _meta_ads(monkeypatch, ads=None, exc=None):
    """What Meta's ad-set ads listing returns (or raises). Records the query it was asked."""
    calls = []

    def get_ads(**kw):
        calls.append(kw)
        if exc:
            raise exc
        return ads or []

    monkeypatch.setattr(fb, "AdSet", lambda *a, **k: SimpleNamespace(get_ads=get_ads))
    return calls


@pytest.fixture(autouse=True)
def _no_scope_or_meta_lookups(monkeypatch):
    monkeypatch.setattr(fb, "_assert_adset_allowed", lambda *a, **k: None)
    monkeypatch.setattr(fb, "_resolve_account_for_adset", lambda *a, **k: "act_1")
    monkeypatch.setattr(fb, "_resolve_push_campaign_id", lambda *a, **k: "cmp_1")
    _meta_ads(monkeypatch)


def _service():
    svc = MagicMock()
    svc.upload_image.return_value = "hash1"
    creative = MagicMock()
    creative.get_id_assured.return_value = "creative_1"
    svc.create_creative.return_value = creative
    ad = MagicMock()
    ad.get_id_assured.return_value = "ad_1"
    svc.create_ad.return_value = ad
    return svc


def _body(request_id="req-1", **over):
    b = {
        "adset_id": ADSET, "page_id": "page1", "website_url": "https://example.com/lp",
        "image_url": "https://img.example.com/a.png", "headline": "Cheaper cover",
        "body_copy": "Get a quote today", "cta_button": "Learn More",
        "status": "PAUSED", "request_id": request_id,
    }
    b.update(over)
    return b


def _push(db, svc, **body_over):
    return fb.push_to_meta(_body(**body_over), service=svc, current_user=USER, db=db)


def _fingerprint():
    return fb._push_fingerprint(ADSET, "https://img.example.com/a.png", "Cheaper cover", "Get a quote today", "Cheaper cover")


def _row(db, request_id="req-1", status="preparing", age_seconds=0, token="tok-old", creative_id=None,
         fingerprint=None, row_age_seconds=None):
    """age_seconds = how long ago the current phase began (created for preparing, started_at for started).
    row_age_seconds overrides how long ago the row itself was created."""
    now = datetime.now(timezone.utc)
    db.add(MetaLaunchRequest(
        id=request_id, status=status, attempt_token=token, adset_id=ADSET,
        fingerprint=fingerprint or _fingerprint(), user_id="user-1", fb_creative_id=creative_id,
        created_at=now - timedelta(seconds=row_age_seconds if row_age_seconds is not None else age_seconds),
        started_at=(now - timedelta(seconds=age_seconds)) if status == "started" else None,
    ))
    db.commit()


def _get(db, request_id="req-1"):
    db.expire_all()
    return db.query(MetaLaunchRequest).filter(MetaLaunchRequest.id == request_id).first()


def _status(exc_info):
    return exc_info.value.status_code


def test_happy_path_creates_once_and_completes(db):
    svc = _service()
    out = _push(db, svc)
    assert out["success"] is True and out["ad_id"] == "ad_1"
    assert svc.create_ad.call_count == 1
    assert _get(db).status == "completed"


def test_completed_request_replays_without_touching_meta(db):
    svc = _service()
    _push(db, svc)
    svc2 = _service()
    out = _push(db, svc2)
    assert out["replayed"] is True and out["ad_id"] == "ad_1"
    svc2.upload_image.assert_not_called()
    svc2.create_ad.assert_not_called()


def test_same_request_still_preparing_is_409_and_row_is_kept(db):
    _row(db, status="preparing", age_seconds=5)
    svc = _service()
    with pytest.raises(HTTPException) as e:
        _push(db, svc)
    assert _status(e) == 409
    svc.upload_image.assert_not_called()
    svc.create_ad.assert_not_called()
    assert _get(db).attempt_token == "tok-old"  # the live attempt's row was not deleted or re-claimed


def test_displaced_attempt_cannot_reach_create_ad(db):
    svc = _service()

    def other_attempt_takes_over(*_a, **_k):
        db.query(MetaLaunchRequest).filter(MetaLaunchRequest.id == "req-1").update(
            {"attempt_token": "someone-else"}, synchronize_session=False)
        db.commit()
        return svc.create_creative.return_value

    svc.create_creative.side_effect = other_attempt_takes_over
    with pytest.raises(HTTPException) as e:
        _push(db, svc)
    assert _status(e) == 409
    svc.create_ad.assert_not_called()
    assert _get(db).attempt_token == "someone-else"  # not cleaned up from under the new owner


def test_stale_preparing_row_is_reclaimed_and_completes(db):
    _row(db, status="preparing", age_seconds=fb._PUSH_PREPARING_TTL_SECONDS + 60)
    svc = _service()
    out = _push(db, svc)
    assert out["success"] is True
    assert svc.create_ad.call_count == 1
    row = _get(db)
    assert row.status == "completed" and row.attempt_token != "tok-old"


def test_new_request_id_same_content_is_blocked_by_a_started_launch(db):
    _row(db, request_id="req-old", status="started", age_seconds=30, creative_id="creative_1")
    svc = _service()  # Meta shows no ad yet, but it is too soon to say it never landed
    with pytest.raises(HTTPException) as e:
        _push(db, svc, request_id="req-new")
    assert _status(e) == 409
    svc.create_ad.assert_not_called()
    svc.create_creative.assert_not_called()


def test_started_launch_is_reconciled_when_meta_has_the_ad(db, monkeypatch):
    _row(db, request_id="req-old", status="started", age_seconds=30, creative_id="creative_1")
    calls = _meta_ads(monkeypatch, ads=[{"id": "ad_real", "creative": {"id": "creative_1"}}])
    svc = _service()
    out = _push(db, svc, request_id="req-new")
    # the lookup must see ads under a paused ad set/campaign and ads in review, not only ACTIVE/PAUSED
    statuses = calls[0]["params"]["effective_status"]
    assert {"ADSET_PAUSED", "CAMPAIGN_PAUSED", "PENDING_REVIEW"} <= set(statuses)
    assert out["replayed"] is True and out["reconciled"] is True and out["ad_id"] == "ad_real"
    svc.create_ad.assert_not_called()
    old = _get(db, "req-old")
    assert old.status == "completed" and old.fb_ad_id == "ad_real"


def test_old_started_launch_with_no_ad_on_meta_is_released_and_retry_proceeds(db, monkeypatch):
    _row(db, request_id="req-old", status="started", age_seconds=fb._PUSH_PREPARING_TTL_SECONDS + 60, creative_id="creative_1")
    _meta_ads(monkeypatch, ads=[{"id": "other", "creative": {"id": "unrelated"}}])
    svc = _service()
    out = _push(db, svc, request_id="req-new")
    assert out["success"] is True and svc.create_ad.call_count == 1
    assert _get(db, "req-old") is None


def test_started_launch_stays_blocked_when_meta_listing_fails(db, monkeypatch):
    _row(db, request_id="req-old", status="started", age_seconds=fb._PUSH_PREPARING_TTL_SECONDS + 60, creative_id="creative_1")
    _meta_ads(monkeypatch, exc=RuntimeError("throttled"))
    svc = _service()
    with pytest.raises(HTTPException) as e:
        _push(db, svc, request_id="req-new")
    assert _status(e) == 409
    svc.create_ad.assert_not_called()


def test_different_content_is_not_blocked(db):
    _row(db, request_id="req-old", status="started", age_seconds=30, creative_id="creative_1")
    svc = _service()
    out = _push(db, svc, request_id="req-new", headline="A different ad")
    assert out["success"] is True and svc.create_ad.call_count == 1


@pytest.mark.parametrize("code", [1, 2, 17, 613, 80004])
def test_ambiguous_meta_error_after_write_started_is_502_and_keeps_the_guard(db, code):
    svc = _service()
    svc.create_ad.side_effect = FacebookAPIError("Facebook API: unknown error", code=code)
    with pytest.raises(HTTPException) as e:
        _push(db, svc)
    assert _status(e) == 502
    assert _get(db).status == "started"


def test_timeout_after_write_started_is_502(db):
    svc = _service()
    svc.create_ad.side_effect = fb.RequestsTimeout("read timed out")
    with pytest.raises(HTTPException) as e:
        _push(db, svc)
    assert _status(e) == 502
    assert _get(db).status == "started"


def test_clear_meta_rejection_after_write_started_is_400_and_frees_the_retry(db):
    svc = _service()
    svc.create_ad.side_effect = FacebookAPIError("Facebook API: invalid parameter", code=100)
    with pytest.raises(HTTPException) as e:
        _push(db, svc)
    assert _status(e) == 400
    assert _get(db) is None
    # the retry is not blocked
    out = _push(db, _service(), request_id="req-2")
    assert out["success"] is True


def test_failure_before_the_ad_write_clears_the_row_so_retry_works_immediately(db):
    svc = _service()
    svc.create_creative.side_effect = RuntimeError("bad image")
    with pytest.raises(HTTPException) as e:
        _push(db, svc)
    assert _status(e) == 400
    assert _get(db) is None
    svc.create_ad.assert_not_called()
    out = _push(db, _service())
    assert out["success"] is True


def test_transient_flag_makes_an_otherwise_definitive_code_ambiguous(db):
    svc = _service()
    cause = fb.FacebookRequestError("boom", {}, 400, {}, '{"error":{"code":100,"is_transient":true}}')
    err = FacebookAPIError("Facebook API: invalid parameter", code=100)
    err.__cause__ = cause
    svc.create_ad.side_effect = err
    with pytest.raises(HTTPException) as e:
        _push(db, svc)
    assert _status(e) == 502
    assert _get(db).status == "started"


def test_started_row_age_runs_from_when_the_write_began_not_from_row_creation(db, monkeypatch):
    # created 12 min ago (slow upload) but create_ad began 30 s ago: Meta's empty listing proves nothing yet
    _row(db, request_id="req-old", status="started", age_seconds=30, row_age_seconds=720, creative_id="creative_1")
    _meta_ads(monkeypatch, ads=[])
    svc = _service()
    with pytest.raises(HTTPException) as e:
        _push(db, svc, request_id="req-new")
    assert _status(e) == 409
    svc.create_ad.assert_not_called()
    assert _get(db, "req-old") is not None


def _research_item(db, claim):
    db.add(ResearchTestBacklogItem(id="rt-1", vertical_id="v", hypothesis="h", created_by="user-1", launch_claim_id=claim))
    db.commit()


def test_released_launch_frees_its_research_test_claim(db, monkeypatch):
    _row(db, request_id="req-old", status="started", age_seconds=fb._PUSH_PREPARING_TTL_SECONDS + 60, creative_id="creative_1")
    _research_item(db, claim="req-old")
    _meta_ads(monkeypatch, ads=[])
    svc = _service()
    out = _push(db, svc, request_id="req-new", research_test_backlog_id="rt-1")
    assert out["success"] is True and svc.create_ad.call_count == 1
    db.expire_all()
    item = db.query(ResearchTestBacklogItem).get("rt-1")
    assert item.launch_claim_id is None and item.generated_ad_id == out["generated_ad_id"]


def test_reconciled_launch_writes_the_attribution_row_and_links_the_research_test(db, monkeypatch):
    _row(db, request_id="req-old", status="started", age_seconds=30, creative_id="creative_1")
    _research_item(db, claim="req-old")
    _meta_ads(monkeypatch, ads=[{"id": "ad_real", "creative": {"id": "creative_1"}}])
    out = _push(db, _service(), request_id="req-new", research_test_backlog_id="rt-1", brand_id="brand-1", niche="commercial")
    assert out["reconciled"] is True and out["attribution_linked"] is True
    ga = db.query(GeneratedAd).one()
    assert ga.fb_ad_id == "ad_real" and ga.brand_id == "brand-1" and ga.niche == "commercial"
    db.expire_all()
    item = db.query(ResearchTestBacklogItem).get("rt-1")
    assert item.generated_ad_id == ga.id and item.launch_claim_id is None
    assert _get(db, "req-old").generated_ad_id == ga.id
