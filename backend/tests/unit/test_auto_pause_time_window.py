"""Auto-pause rule time windows (2026-12-02): hours + weekdays in the ad account's timezone."""
from datetime import datetime, timezone
from types import SimpleNamespace
from unittest.mock import MagicMock
from zoneinfo import ZoneInfo

import pytest
from fastapi import HTTPException

from app.api.v1 import auto_pause as ap

NY = ZoneInfo("America/New_York")


def _rule(start=None, end=None, days=None, **kw):
    adset = SimpleNamespace(id="a1", name="Adset 1", fb_adset_id="111", fb_account_id="act_1", status="ACTIVE")
    base = dict(id="r1", adset=adset, window_start_hour=start, window_end_hour=end, window_days=days,
                scope="adset", action="pause", metric="cpl", operator="greater_than", threshold=50,
                min_spend=20, fb_ad_id=None, ad_name=None, last_checked_at=None)
    base.update(kw)
    return SimpleNamespace(**base)


def at(y, mo, d, h):  # local New York time
    return datetime(y, mo, d, h, 30, tzinfo=NY)


# ---- validation -------------------------------------------------------------

def test_normalize_window_accepts_and_stores():
    assert ap._normalize_window(None, None, None) == (None, None, None)
    assert ap._normalize_window(9, 17, [4, 0, 0]) == (9, 17, "0,4")
    assert ap._normalize_window(22, 2, None) == (22, 2, None)
    # All seven days is the same as no day filter
    assert ap._normalize_window(None, None, list(range(7))) == (None, None, None)


@pytest.mark.parametrize("start,end,days", [
    (9, None, None), (None, 17, None), (9, 9, None), (-1, 5, None), (9, 24, None), (None, None, []), (None, None, [7]),
])
def test_normalize_window_rejects(start, end, days):
    with pytest.raises(HTTPException):
        ap._normalize_window(start, end, days)


# ---- in-window logic ---------------------------------------------------------

def test_daytime_window():
    r = _rule(9, 17)
    assert not ap._in_window(r, at(2026, 12, 2, 8))
    assert ap._in_window(r, at(2026, 12, 2, 9))
    assert ap._in_window(r, at(2026, 12, 2, 16))
    assert not ap._in_window(r, at(2026, 12, 2, 17))   # end hour is exclusive


def test_overnight_window_wraps_and_keeps_start_day():
    r = _rule(22, 2, "4")   # Friday nights only
    assert ap._in_window(r, at(2026, 12, 4, 23))        # Fri 23:30
    assert ap._in_window(r, at(2026, 12, 5, 1))         # Sat 01:30 still Friday's window
    assert not ap._in_window(r, at(2026, 12, 5, 23))    # Sat night is not Friday
    assert not ap._in_window(r, at(2026, 12, 4, 12))


def test_days_only_window():
    r = _rule(days="0,1,2,3,4")   # weekdays, any hour
    assert ap._in_window(r, at(2026, 12, 2, 3))         # Wednesday
    assert not ap._in_window(r, at(2026, 12, 6, 12))    # Sunday


# ---- enforcement ---------------------------------------------------------------

@pytest.fixture
def run(monkeypatch):
    svc = MagicMock()
    svc.get_account_insights_bulk.return_value = {"111": {"spend": 200.0, "leads": 1}}
    monkeypatch.setattr(ap, "FacebookService", lambda: svc)
    monkeypatch.setattr(ap, "send_check_summary", lambda **k: None)
    monkeypatch.setattr(ap, "send_rule_action_alert", lambda **k: None)
    monkeypatch.setattr(ap, "_get_metric_value", lambda ins, m: 200.0)
    tz = {"name": "America/New_York"}
    import app.api.v1.intelligence as intel
    monkeypatch.setattr(intel, "_get_account_timezone_cached", lambda account, acct: tz["name"])

    def _go(rule, utc_now):
        class FakeDT(datetime):
            @classmethod
            def now(cls, tz=None):
                return utc_now
        monkeypatch.setattr(ap, "datetime", FakeDT)
        db = MagicMock()
        db.query.return_value.filter.return_value.all.return_value = [rule]
        return ap._run_check(db), svc
    _go.tz = tz
    return _go


def test_outside_window_skips_without_touching_meta(run):
    rule = _rule(9, 17)
    out, svc = run(rule, datetime(2026, 12, 2, 23, 0, tzinfo=timezone.utc))   # 18:00 New York
    assert out["paused"] == []
    assert "outside its time window" in out["skipped"][0]["reason"]
    svc.update_adset_status.assert_not_called()


def test_inside_window_acts(run):
    rule = _rule(9, 17)
    out, svc = run(rule, datetime(2026, 12, 2, 15, 0, tzinfo=timezone.utc))   # 10:00 New York
    svc.update_adset_status.assert_called_once_with("111", "PAUSED")
    assert len(out["paused"]) == 1


def test_unknown_timezone_skips_loudly(run):
    run.tz["name"] = None
    rule = _rule(9, 17)
    out, svc = run(rule, datetime(2026, 12, 2, 15, 0, tzinfo=timezone.utc))
    svc.update_adset_status.assert_not_called()
    assert out["skipped"][0]["reason"] == "account timezone unavailable"
    assert any("timezone" in e["error"] for e in out["errors"])


def test_rule_without_window_needs_no_timezone(run):
    run.tz["name"] = None   # would fail if looked up
    rule = _rule()
    out, svc = run(rule, datetime(2026, 12, 2, 23, 0, tzinfo=timezone.utc))
    svc.update_adset_status.assert_called_once()
    assert out["errors"] == []
