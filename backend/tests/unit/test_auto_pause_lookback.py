"""Auto-pause rule lookback window + decimal thresholds (2026-12-22, migration h9c0d1e2f3a4)."""
from datetime import datetime, timezone
from types import SimpleNamespace
from unittest.mock import MagicMock

import pytest
from fastapi import HTTPException

from app.api.v1 import auto_pause as ap

NOW = datetime(2026, 12, 22, 15, 0, tzinfo=timezone.utc)


def _rule(rule_id="r1", fb_adset_id="111", lookback=None, **kw):
    adset = SimpleNamespace(id="a" + rule_id, name="Adset " + rule_id, fb_adset_id=fb_adset_id,
                            fb_account_id="act_1", status="ACTIVE")
    base = dict(id=rule_id, adset=adset, window_start_hour=None, window_end_hour=None, window_days=None,
                scope="adset", action="pause", metric="cpl", operator="greater_than", threshold=50,
                min_spend=20, fb_ad_id=None, ad_name=None, last_checked_at=None, lookback=lookback)
    base.update(kw)
    return SimpleNamespace(**base)


# ---- validation ------------------------------------------------------------------

def test_normalize_lookback():
    assert ap._normalize_lookback(None) is None
    assert ap._normalize_lookback("last_7d") is None        # default is stored as NULL
    assert ap._normalize_lookback("today") == "today"
    assert ap._normalize_lookback("last_3d") == "last_3d"
    for bad in ("yesterday", "last_30d", "", "TODAY"):
        with pytest.raises(HTTPException):
            ap._normalize_lookback(bad)


def test_decimal_thresholds_accepted():
    ap._validate_rule_numbers("roas", 1.5, 20, "pause")
    ap._validate_rule_numbers("ctr", 0.5, 20, "pause")
    ap._validate_rule_numbers("cpl", 12.5, 20, "pause")


@pytest.mark.parametrize("value", [0, -1.5, float("nan"), float("inf"), 20.01, 1.555, 0.004])
def test_bad_thresholds_rejected(value):
    with pytest.raises(HTTPException):
        ap._validate_rule_numbers("roas", value, 20, "pause")


def test_fmt_threshold():
    assert ap._fmt_threshold("cpl", 50) == "$50"
    assert ap._fmt_threshold("cpl", 50.0) == "$50"
    assert ap._fmt_threshold("cpl", 12.5) == "$12.5"
    assert ap._fmt_threshold("cpa", 12.25) == "$12.25"
    assert ap._fmt_threshold("roas", 1.5) == "1.5x"
    assert ap._fmt_threshold("ctr", 0.5) == "0.5%"


# ---- enforcement -------------------------------------------------------------------

@pytest.fixture
def run(monkeypatch):
    svc = MagicMock()
    by_preset = {
        "last_7d": {"111": {"spend": 30.0, "leads": 3}, "222": {"spend": 30.0, "leads": 3}},
        "today": {"111": {"spend": 200.0, "leads": 1}, "222": {"spend": 200.0, "leads": 1}},
        "last_3d": {"111": {"spend": 90.0, "leads": 3}, "222": {"spend": 90.0, "leads": 3}},
    }
    svc.get_account_insights_bulk.side_effect = lambda ad_account_id=None, date_preset="last_7d", **k: by_preset[date_preset]
    monkeypatch.setattr(ap, "FacebookService", lambda: svc)
    monkeypatch.setattr(ap, "send_check_summary", lambda **k: None)
    monkeypatch.setattr(ap, "send_rule_action_alert", lambda **k: None)
    monkeypatch.setattr(ap, "_get_metric_value", lambda ins, m: ins["spend"] / ins["leads"])

    def _go(*rules):
        class FakeDT(datetime):
            @classmethod
            def now(cls, tz=None):
                return NOW
        monkeypatch.setattr(ap, "datetime", FakeDT)
        db = MagicMock()
        db.query.return_value.filter.return_value.all.return_value = list(rules)
        return ap._run_check(db), svc
    _go.by_preset = by_preset
    return _go


def test_default_rule_reads_last_7d(run):
    out, svc = run(_rule())                                      # $10 CPL over 7 days, below $50
    svc.get_account_insights_bulk.assert_called_once_with(ad_account_id="act_1", date_preset="last_7d", refresh=True)
    svc.update_adset_status.assert_not_called()


def test_today_rule_sees_same_day_blowup(run):
    out, svc = run(_rule(lookback="today"))                       # $200 CPL today
    svc.get_account_insights_bulk.assert_called_once_with(ad_account_id="act_1", date_preset="today", refresh=True)
    svc.update_adset_status.assert_called_once_with("111", "PAUSED")
    assert "today" in out["paused"][0]["reason"]


def test_each_lookback_judged_on_its_own_data(run):
    seven = _rule("r1", "111")                                    # $10 CPL -> no action
    today = _rule("r2", "222", lookback="today")                  # $200 CPL -> pause
    out, svc = run(seven, today)
    presets = sorted(c.kwargs["date_preset"] for c in svc.get_account_insights_bulk.call_args_list)
    assert presets == ["last_7d", "today"]                        # one bulk call per lookback in use
    svc.update_adset_status.assert_called_once_with("222", "PAUSED")


def test_decimal_roas_threshold_fires(run, monkeypatch):
    monkeypatch.setattr(ap, "_get_metric_value", lambda ins, m: 1.2)
    out, svc = run(_rule(metric="roas", operator="less_than", threshold=1.5))
    svc.update_adset_status.assert_called_once_with("111", "PAUSED")
    assert "1.2x < threshold 1.5x" in out["paused"][0]["reason"]


def test_bulk_failure_fallback_uses_rule_lookback(monkeypatch):
    svc = MagicMock()
    svc.get_account_insights_bulk.side_effect = RuntimeError("meta down")
    svc.get_adset_insights.return_value = {"spend": 200.0, "leads": 1}
    monkeypatch.setattr(ap, "FacebookService", lambda: svc)
    monkeypatch.setattr(ap, "send_check_summary", lambda **k: None)
    monkeypatch.setattr(ap, "send_rule_action_alert", lambda **k: None)
    monkeypatch.setattr(ap, "_get_metric_value", lambda ins, m: 200.0)
    db = MagicMock()
    db.query.return_value.filter.return_value.all.return_value = [_rule(lookback="last_3d")]
    out = ap._run_check(db)
    svc.get_adset_insights.assert_called_once_with("111", date_preset="last_3d")
    assert any("last 3 days" in e["error"] for e in out["errors"])


def test_zero_lead_guard_not_used_on_today(run, monkeypatch):
    """Zero leads so far today is attribution lag, not proof: the spend-as-CPL guard must not fire."""
    monkeypatch.setattr(ap, "_get_metric_value", lambda ins, m: None)
    run.by_preset["today"]["111"] = {"spend": 200.0, "leads": 0}
    run.by_preset["last_7d"]["111"] = {"spend": 200.0, "leads": 0}
    out, svc = run(_rule(lookback="today"))
    svc.update_adset_status.assert_not_called()
    out, svc = run(_rule(lookback=None))                 # last_7d still uses the guard
    svc.update_adset_status.assert_called_once_with("111", "PAUSED")
