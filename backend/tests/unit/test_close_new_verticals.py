"""Daily close for the BHM Everflow accounts (HELOC, Home Equity), 2026-11-29."""
from datetime import date
from unittest.mock import MagicMock

from app.api.v1 import daily_close, pnl
from app.services import daily_close_service, proposal_service

HELOC = "act_375215180951288"
HEI = "act_994325837966073"


def test_close_covers_the_new_verticals(monkeypatch):
    monkeypatch.delenv("DAILY_CLOSE_ACCOUNT_IDS", raising=False)
    assert {HELOC, HEI} <= set(daily_close_service.close_accounts())


def test_adset_revenue_reads_bhm_everflow_for_those_accounts(monkeypatch):
    monkeypatch.delenv(pnl.BHM_EVERFLOW_ACCOUNT_OFFERS_ENV, raising=False)
    seen = {}

    def rows(db, offers, start, end):
        seen["offers"] = offers
        return [
            {"sub3": "120249673794630727", "revenue": "30.80", "conversion_unix_timestamp": 1794000000},
            {"sub3": "", "revenue": "9.00", "conversion_unix_timestamp": 1794000000},              # unplaced
            {"sub3": "{{adset.id}}", "revenue": "5.00", "conversion_unix_timestamp": 1794000000},  # macro
        ]
    monkeypatch.setattr(pnl, "_bhm_everflow_rows", rows)
    out = proposal_service.revenue_by_adset_day(MagicMock(), HELOC, date(2026, 11, 1), date(2026, 11, 28))
    assert seen["offers"] == {"4566", "4642"}
    assert list(out) == ["120249673794630727"] and sum(out["120249673794630727"].values()) == 30.8


def test_bhm_failure_is_unavailable_not_zero(monkeypatch):
    monkeypatch.delenv(pnl.BHM_EVERFLOW_ACCOUNT_OFFERS_ENV, raising=False)
    monkeypatch.setattr(pnl, "_bhm_everflow_rows", lambda *a: (_ for _ in ()).throw(RuntimeError("429")))
    try:
        proposal_service.revenue_by_adset_day(MagicMock(), HEI, date(2026, 11, 1), date(2026, 11, 2))
        assert False, "should raise"
    except proposal_service.RevenueUnavailable:
        pass


def _row(account, available=True, spend=0.0, revenue=0.0):
    r = {"account_id": account, "day": "2026-11-28", "available": available, "spend": spend,
         "revenue": revenue if available else None, "leads": 0, "mtd": {"days_elapsed": 28, "days_in_month": 30},
         "movers": {"up": [], "down": []}}
    return r


def test_idle_account_revenue_failure_does_not_blank_the_close(monkeypatch):
    latest = {"act_rho": _row("act_rho", spend=100.0, revenue=150.0), HEI: _row(HEI, available=False, spend=0.0)}
    monkeypatch.setattr(daily_close, "_latest_for", lambda db, a: latest.get(a))
    out = daily_close.assemble_latest(MagicMock(), ["act_rho", HEI])
    assert out["combined"]["available"] is True and out["combined"]["profit"] == 50.0
    assert out["combined"]["partial"] is True and out["combined"]["missing_accounts"] == [HEI]
    assert out["combined"]["unread_accounts"] == [HEI]


def test_spending_account_revenue_failure_still_blocks(monkeypatch):
    latest = {"act_rho": _row("act_rho", spend=100.0, revenue=150.0), HELOC: _row(HELOC, available=False, spend=40.0)}
    monkeypatch.setattr(daily_close, "_latest_for", lambda db, a: latest.get(a))
    out = daily_close.assemble_latest(MagicMock(), ["act_rho", HELOC])
    assert out["combined"]["available"] is False


def test_bhm_spend_with_no_revenue_rows_is_unavailable(monkeypatch):
    monkeypatch.delenv(pnl.BHM_EVERFLOW_ACCOUNT_OFFERS_ENV, raising=False)
    monkeypatch.setattr(pnl, "_bhm_everflow_rows", lambda *a: [])
    try:
        proposal_service.revenue_by_adset_day(MagicMock(), HELOC, date(2026, 11, 1), date(2026, 11, 2), total_spend=600)
        assert False, "should raise"
    except proposal_service.RevenueUnavailable:
        pass
    assert proposal_service.revenue_by_adset_day(MagicMock(), HELOC, date(2026, 11, 1), date(2026, 11, 2), total_spend=50) == {}
