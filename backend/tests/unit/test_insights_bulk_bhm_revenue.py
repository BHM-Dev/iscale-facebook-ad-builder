"""Campaign Performance rows on the LoanDepot / Home Equity accounts read BHM Everflow revenue (2026-11-30)."""
from unittest.mock import MagicMock

import pytest

from app.api.v1 import auto_pause as ap
from app.services import proposal_service

HELOC = "act_375215180951288"
COMMERCIAL = "act_521142087204815"


@pytest.fixture(autouse=True)
def _isolate(monkeypatch):
    monkeypatch.setattr(ap, "_read_insights_bulk_cache", lambda key, refresh: None)
    monkeypatch.setattr(ap, "_write_insights_bulk_cache", lambda *a, **k: None)
    fb = MagicMock()
    fb.get_account_insights_bulk.return_value = {
        "111": {"spend": 100.0, "leads": 2},
        "222": {"spend": 50.0, "leads": 0},
    }
    monkeypatch.setattr(ap, "FacebookService", lambda: fb)


def _build(account, can_read_pnl=True):
    return ap.build_insights_bulk(MagicMock(), account, "last_7d", None, None, False, False, can_read_pnl)


def test_bhm_account_rows_carry_everflow_revenue(monkeypatch):
    calls = []

    def fake_rev(db, account_id, since, until, total_spend=0.0):
        calls.append((account_id, total_spend))
        return {"111": {"2026-11-28": 20.0, "2026-11-29": 10.8}, "333": {"2026-11-29": 5.0}}

    monkeypatch.setattr(proposal_service, "revenue_by_adset_day", fake_rev)
    out = _build(HELOC)
    assert calls == [(HELOC, 150.0)]
    # Spend is pulled for the same explicit dates as revenue (Meta's last_7d would leave out today)
    kw = ap.FacebookService().get_account_insights_bulk.call_args.kwargs
    assert kw["date_preset"] == "custom" and kw["date_from"] and kw["date_to"]
    assert out["111"]["redtrack"]["revenue"] == 30.8
    assert out["111"]["redtrack"]["profit"] == -69.2
    assert out["111"]["redtrack"]["roas"] == 0.308
    assert out["111"]["redtrack"]["source"] == "everflow"
    # Spent with no conversions: a real $0, read successfully
    assert out["222"]["redtrack"]["revenue"] == 0
    assert out["222"]["redtrack"]["profit"] == -50.0
    # Revenue on an ad set id this account doesn't own is left out, as in the P&L
    assert "333" not in out


def test_everflow_failure_leaves_rows_blank_not_zero(monkeypatch):
    def boom(*a, **k):
        raise proposal_service.RevenueUnavailable("Everflow down")

    monkeypatch.setattr(proposal_service, "revenue_by_adset_day", boom)
    out = _build(HELOC)
    assert out["111"]["redtrack"] is None
    assert out["222"]["redtrack"] is None


def test_no_pnl_permission_no_billable_revenue(monkeypatch):
    called = []
    monkeypatch.setattr(proposal_service, "revenue_by_adset_day", lambda *a, **k: called.append(1) or {})
    out = _build(HELOC, can_read_pnl=False)
    assert called == []
    assert out["111"]["redtrack"] is None


def test_commercial_account_does_not_read_bhm_everflow(monkeypatch):
    called = []
    monkeypatch.setattr(proposal_service, "revenue_by_adset_day", lambda *a, **k: called.append(1) or {})
    out = _build(COMMERCIAL)
    assert called == []
    assert out["111"]["redtrack"] is None   # RedTrack cache (mocked empty) stays the source
    assert ap.FacebookService().get_account_insights_bulk.call_args.kwargs["date_preset"] == "last_7d"


def test_malformed_everflow_row_blanks_revenue_not_500(monkeypatch):
    def bad(*a, **k):
        raise ValueError("unparseable conversion timestamp")

    monkeypatch.setattr(proposal_service, "revenue_by_adset_day", bad)
    out = _build(HELOC)
    assert out["111"]["spend"] == 100.0 and out["111"]["redtrack"] is None
