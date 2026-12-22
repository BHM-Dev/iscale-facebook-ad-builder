"""Rule rows say why the last check didn't judge them (2026-12-22, migration i0d1e2f3a4b5),
and the time-window form can look up the ad account's timezone."""
from datetime import datetime, timezone
from types import SimpleNamespace
from unittest.mock import MagicMock

import pytest
from fastapi import HTTPException

from app.api.v1 import auto_pause as ap
from app.api.v1 import intelligence as intel


def _rule(**kw):
    adset = SimpleNamespace(id="a1", name="Adset 1", fb_adset_id="111", fb_account_id="act_1", status="ACTIVE")
    base = dict(id="r1", adset=adset, window_start_hour=None, window_end_hour=None, window_days=None,
                scope="adset", action="pause", metric="cpl", operator="greater_than", threshold=50,
                min_spend=20, fb_ad_id=None, ad_name=None, last_checked_at=None, lookback=None,
                last_check_note="stale note from an earlier cycle")
    base.update(kw)
    return SimpleNamespace(**base)


@pytest.fixture
def run(monkeypatch):
    state = {"insights": {"111": {"spend": 200.0, "leads": 10}}, "metric": 20.0, "tz": "America/New_York"}
    svc = MagicMock()
    svc.get_account_insights_bulk.side_effect = lambda **k: state["insights"]
    monkeypatch.setattr(ap, "FacebookService", lambda: svc)
    monkeypatch.setattr(ap, "send_check_summary", lambda **k: None)
    monkeypatch.setattr(ap, "send_rule_action_alert", lambda **k: None)
    monkeypatch.setattr(ap, "_get_metric_value", lambda ins, m: state["metric"])
    monkeypatch.setattr(intel, "_get_account_timezone_cached", lambda account, acct: state["tz"])

    def _go(rule, now=datetime(2026, 12, 22, 15, 0, tzinfo=timezone.utc)):   # 10:00 New York, a Tuesday
        class FakeDT(datetime):
            @classmethod
            def now(cls, tz=None):
                return now
        monkeypatch.setattr(ap, "datetime", FakeDT)
        db = MagicMock()
        db.query.return_value.filter.return_value.all.return_value = [rule]
        return ap._run_check(db), svc
    _go.state = state
    return _go


def test_outside_window_is_recorded(run):
    rule = _rule(window_start_hour=18, window_end_hour=22)
    run(rule)
    assert rule.last_check_note.startswith("Skipped: outside its time window")
    assert rule.last_checked_at is not None


def test_unreadable_timezone_is_recorded(run):
    run.state["tz"] = None
    rule = _rule(window_start_hour=9, window_end_hour=17)
    run(rule)
    assert "timezone" in rule.last_check_note
    assert rule.last_checked_at is not None


def test_below_min_spend_is_recorded(run):
    run.state["insights"] = {"111": {"spend": 5.0, "leads": 0}}
    rule = _rule(lookback="today")
    run(rule)
    assert rule.last_check_note == "Skipped: spend $5.00 is below the $20 minimum (today)"


def test_no_delivery_is_recorded(run):
    run.state["insights"] = {}
    rule = _rule()
    run(rule)
    assert "didn't return data" in rule.last_check_note


def test_already_paused_is_recorded(run):
    rule = _rule()
    rule.adset.status = "PAUSED"
    run(rule)
    assert rule.last_check_note == "Skipped: the ad set is already paused"


def test_normal_judgement_clears_the_note(run):
    rule = _rule(window_start_hour=9, window_end_hour=17)          # inside the window, $20 CPL < $50
    out, svc = run(rule)
    assert rule.last_check_note is None
    svc.update_adset_status.assert_not_called()


def test_account_timezone_endpoint(monkeypatch):
    seen = {}
    monkeypatch.setattr(ap, "FacebookService", lambda: MagicMock())
    monkeypatch.setattr(intel, "_get_account_timezone_cached", lambda account, acct: seen.setdefault("acct", acct) and "America/Los_Angeles")
    user = SimpleNamespace(allowed_account_ids=lambda: None)
    out = ap.account_timezone(ad_account_id="123", current_user=user)
    assert out == {"ad_account_id": "act_123", "timezone_name": "America/Los_Angeles"}
    assert seen["acct"] == "act_123"


def test_account_timezone_endpoint_failure_returns_null(monkeypatch):
    def boom(account, acct):
        raise RuntimeError("meta down")
    monkeypatch.setattr(ap, "FacebookService", lambda: MagicMock())
    monkeypatch.setattr(intel, "_get_account_timezone_cached", boom)
    user = SimpleNamespace(allowed_account_ids=lambda: None)
    assert ap.account_timezone(ad_account_id="act_9", current_user=user)["timezone_name"] is None


def test_account_timezone_endpoint_respects_scoping():
    user = SimpleNamespace(allowed_account_ids=lambda: {"act_1"})
    with pytest.raises(HTTPException) as e:
        ap.account_timezone(ad_account_id="act_2", current_user=user)
    assert e.value.status_code == 403


def test_account_timezone_endpoint_rejects_non_account_ids():
    user = SimpleNamespace(allowed_account_ids=lambda: None)
    for bad in ("", "act_", "act_12/insights", "abc"):
        with pytest.raises(HTTPException) as e:
            ap.account_timezone(ad_account_id=bad, current_user=user)
        assert e.value.status_code == 422


def test_failed_ad_fetch_leaves_the_row_alone(monkeypatch):
    svc = MagicMock()
    svc.get_account_insights_bulk.return_value = {}
    svc.get_account_ads_insights_bulk.side_effect = RuntimeError("meta down")
    monkeypatch.setattr(ap, "FacebookService", lambda: svc)
    monkeypatch.setattr(ap, "send_check_summary", lambda **k: None)
    db = MagicMock()
    rule = _rule(scope="ad", fb_ad_id="999", ad_name="Ad 9")
    db.query.return_value.filter.return_value.all.return_value = [rule]
    ap._run_check(db)
    assert rule.last_check_note == "stale note from an earlier cycle"
    assert rule.last_checked_at is None
