"""P&L revenue from BHM's own Everflow (network realm) for Splitero / LoanDepot.

Steve, 2026-10-29: internal Meta traffic = affiliates 232 and 125; LoanDepot = offer 4566, Splitero = offer 4626.
LoanDepot already carries outside affiliates' conversions, so revenue must be filtered by affiliate, never offer-wide.
"""
from datetime import date
from decimal import Decimal

import httpx
import pytest
from sqlalchemy import create_engine
from sqlalchemy.orm import sessionmaker

from app.api.v1 import pnl
from app.models import FacebookAd, FacebookAdSet, FacebookCampaign
from app.services import bhm_everflow_service as svc_mod
from app.services.bhm_everflow_service import BhmEverflowService

SPLITERO = "act_994325837966073"
LOANDEPOT = "act_375215180951288"


def _row(cid, affiliate, revenue, sub3="", offer="LoanDepot Form O&O (RefiGuide)", ts=1793000000):
    # Shape of a real /networks/reporting/conversions row (verified 2026-10-29).
    return {
        "conversion_id": cid, "revenue": revenue, "payout": 0, "sub3": sub3, "event": "Lead Accept",
        "conversion_unix_timestamp": ts,
        "relationship": {"offer": {"name": offer}, "affiliate": {"network_affiliate_id": affiliate}},
    }


class _Resp:
    def __init__(self, payload, status_code=200):
        self._payload = payload
        self.status_code = status_code
        self.headers = {}

    def raise_for_status(self):
        pass

    def json(self):
        return self._payload


@pytest.fixture(autouse=True)
def _clear_cache():
    svc_mod._cache.clear()
    yield
    svc_mod._cache.clear()


def test_network_service_pages_and_keeps_only_internal_affiliates(monkeypatch):
    monkeypatch.setenv("BHM_EVERFLOW_API_KEY", "test")
    monkeypatch.setattr(svc_mod, "PAGE_SIZE", 2)
    pages = {
        1: [_row("a", 232, 10), _row("b", 985, 99)],        # 985 = outside affiliate -> dropped
        2: [_row("c", 125, 5), _row("d", 814, 77)],
        3: [_row("e", 232, 1)],
    }
    calls = []

    def fake_post(url, params, headers, json, timeout):
        calls.append((params["page"], json["query"]["filters"]))
        return _Resp({"conversions": pages[params["page"]], "paging": {"total_count": 5}})

    monkeypatch.setattr(httpx, "post", fake_post)
    rows = BhmEverflowService().get_internal_conversions(date(2026, 10, 1), date(2026, 10, 31), {"4566"}, {"232", "125"})
    assert sorted(r["conversion_id"] for r in rows) == ["a", "c", "e"]
    assert [p for p, _ in calls] == [1, 2, 3]                      # walked every page
    assert calls[0][1] == [{"resource_type": "offer", "filter_id_value": "4566"}]


def test_network_service_raises_on_short_page_set(monkeypatch):
    monkeypatch.setenv("BHM_EVERFLOW_API_KEY", "test")
    monkeypatch.setattr(httpx, "post", lambda *a, **k: _Resp({"conversions": [], "paging": {"total_count": 3}}))
    try:
        BhmEverflowService().get_internal_conversions(date(2026, 10, 1), date(2026, 10, 2), {"4566"}, {"232"})
    except RuntimeError as exc:
        assert "0 of 3" in str(exc)
    else:
        raise AssertionError("a short page set must raise, never report a low number")


def _db():
    engine = create_engine("sqlite://")
    for model in (FacebookAdSet, FacebookCampaign, FacebookAd):
        model.__table__.create(engine)
    db = sessionmaker(bind=engine)()
    db.add(FacebookAdSet(id="ld1", name="LD set", optimization_goal="LEAD_GENERATION", fb_adset_id="120000000000004566", fb_account_id=LOANDEPOT, campaign_id="c"))
    db.commit()
    return db


def test_provider_and_per_account_revenue_use_ad_set_attribution(monkeypatch):
    monkeypatch.delenv("BHM_EVERFLOW_ACCOUNT_OFFERS", raising=False)
    monkeypatch.setattr(pnl, "_everflow_account_ids", lambda: set())
    assert pnl._revenue_provider_for_account(LOANDEPOT) == "bhm_everflow"
    assert pnl._revenue_provider_for_account(SPLITERO) == "bhm_everflow"
    assert pnl._revenue_provider_for_account("act_521142087204815") == "none"   # not in the BHM map

    seen = {}

    def fake_rows(self, start, end, offers, affiliates):
        seen.setdefault("calls", []).append(set(offers))
        seen["affiliates"] = affiliates
        if "4566" not in offers:   # the per-offer unplaced pull asks for 4642 separately; it has no rows here
            return []
        return [_row("x", 232, "40.00", sub3="120000000000004566"), _row("y", 125, "7.00", sub3="")]

    monkeypatch.setattr(BhmEverflowService, "get_internal_conversions", fake_rows)
    revenue, events, _, source, incomplete, _, _ = pnl._revenue_for_account(_db(), LOANDEPOT, date(2026, 11, 1), date(2026, 11, 30))
    # the per-account pull asks for both HELOC offers in one call
    assert seen["calls"][0] == {"4566", "4642"} and seen["affiliates"] == {"232", "125"}
    assert (revenue, events, source, incomplete) == (Decimal("40.00"), 1, "bhm_everflow_live", False)
    # the blank-sub3 $7 is not on an ad set, so it is all-accounts only:
    unplaced, ok = pnl._bhm_everflow_unplaced_revenue(_db(), [LOANDEPOT], date(2026, 11, 1), date(2026, 11, 30))
    assert (unplaced, ok) == (Decimal("7.00"), True)


def test_failure_marks_the_period_incomplete_not_zero(monkeypatch):
    monkeypatch.setattr(pnl, "_everflow_account_ids", lambda: set())

    def boom(*a, **k):
        raise RuntimeError("Everflow down")

    monkeypatch.setattr(BhmEverflowService, "get_internal_conversions", boom)
    result = pnl._revenue_for_account(_db(), SPLITERO, date(2026, 11, 1), date(2026, 11, 30))
    assert result[3] == "bhm_everflow_unavailable" and result[4] is True
    assert pnl._bhm_everflow_unplaced_revenue(_db(), [SPLITERO], date(2026, 11, 1), date(2026, 11, 30)) == (Decimal("0"), False)
    assert pnl._snapshot_provider("bhm_everflow_live") == "bhm_everflow"


def test_rate_limit_is_retried_and_rows_are_cached(monkeypatch):
    monkeypatch.setenv("BHM_EVERFLOW_API_KEY", "test")
    monkeypatch.setattr(svc_mod.time, "sleep", lambda s: None)
    replies = [_Resp({}, 429), _Resp({"conversions": [_row("a", 232, 3)], "paging": {"total_count": 1}})]
    calls = []
    monkeypatch.setattr(httpx, "post", lambda *a, **k: calls.append(1) or replies.pop(0))
    service = BhmEverflowService()
    assert len(service.get_internal_conversions(date(2026, 11, 1), date(2026, 11, 2), {"4626"}, {"232"})) == 1
    assert len(service.get_internal_conversions(date(2026, 11, 1), date(2026, 11, 2), {"4626"}, {"232"})) == 1
    assert len(calls) == 2          # one 429, one success, then served from the cache


def test_rows_without_affiliate_ids_raise_instead_of_reading_zero(monkeypatch):
    monkeypatch.setenv("BHM_EVERFLOW_API_KEY", "test")
    bare = {"conversion_id": "a", "revenue": 5, "sub3": ""}
    monkeypatch.setattr(httpx, "post", lambda *a, **k: _Resp({"conversions": [bare], "paging": {"total_count": 1}}))
    with pytest.raises(RuntimeError, match="no affiliate id"):
        BhmEverflowService().get_internal_conversions(date(2026, 11, 1), date(2026, 11, 2), {"4626"}, {"232"})


def test_unplaced_revenue_skips_meta_ids_outside_scope(monkeypatch):
    monkeypatch.setattr(pnl, "_everflow_account_ids", lambda: set())
    monkeypatch.setattr(BhmEverflowService, "get_internal_conversions", lambda self, s, e, offers, aff: [
        _row("1", 232, "9.00", sub3="120000000000009999"),   # someone else's Meta ad set -> not added
        _row("2", 232, "4.00", sub3="{{adset.id}}"),          # ours, unrecoverable -> credited to the account row, not here
    ] if "4566" in offers else [
        _row("3", 232, "2.50", sub3=""),                      # media-buy offer 4642, blank sub3 -> added
    ] if "4642" in offers else [])
    monkeypatch.setattr(pnl, "_recover_macro_adsets", lambda db, rows: rows)
    assert pnl._bhm_everflow_unplaced_revenue(_db(), [LOANDEPOT], date(2026, 11, 1), date(2026, 11, 30)) == (Decimal("2.50"), True)


def test_bad_offer_map_env_disables_quietly(monkeypatch):
    monkeypatch.setenv("BHM_EVERFLOW_ACCOUNT_OFFERS", "[]")
    assert pnl._bhm_everflow_offer_map() == {}
    monkeypatch.setattr(pnl, "_everflow_account_ids", lambda: set())
    assert pnl._revenue_provider_for_account(LOANDEPOT) == "none"


def test_heloc_reads_the_media_buy_offer_too(monkeypatch):
    """2026-11-29: HELOC's internal conversions land on 4642 (media-buy-only), not 4566."""
    from app.api.v1 import pnl
    monkeypatch.delenv(pnl.BHM_EVERFLOW_ACCOUNT_OFFERS_ENV, raising=False)
    assert pnl._bhm_everflow_offer_map()["act_375215180951288"] == {"4566", "4642"}


def test_home_equity_account_reads_splitero_nada_and_point(monkeypatch):
    """2026-11-29: Nada (4641) and Point (4670) run in the Home Equity Investment account alongside Splitero (4626)."""
    monkeypatch.delenv(pnl.BHM_EVERFLOW_ACCOUNT_OFFERS_ENV, raising=False)
    assert pnl._bhm_everflow_offer_map()["act_994325837966073"] == {"4626", "4641", "4670"}


NADA_CAMPAIGN = "120256350383290747"


def _db_with_nada_campaign():
    db = _db()
    db.add(FacebookCampaign(id="nc", name="HEA | NADA | ABO", objective="OUTCOME_LEADS", budget_type="ABO", fb_campaign_id=NADA_CAMPAIGN, fb_account_id=SPLITERO))
    db.add(FacebookCampaign(id="oc", name="someone else", objective="OUTCOME_LEADS", budget_type="ABO", fb_campaign_id="120000000000009999", fb_account_id="act_999"))
    db.commit()
    return db


def _nada_rows(self, start, end, offers, affiliates):
    if "4641" not in offers:
        return []
    return [
        _row("1", 232, "25.00", sub3=NADA_CAMPAIGN, offer="Nada"),
        _row("2", 232, "15.00", sub3=NADA_CAMPAIGN, offer="Nada"),
        _row("3", 125, "20.00", sub3="{{campaign.id}}", offer="Nada"),      # literal macro: cannot be tied to a campaign
        _row("4", 232, "9.00", sub3="120000000000009999", offer="Nada"),    # another account's campaign: never ours
    ]


def test_campaign_id_revenue_is_credited_to_its_bhm_account_row(monkeypatch):
    """2026-12-08: Nada's link puts the Meta campaign id in sub3, so the account row read $0 while the group was right."""
    monkeypatch.delenv("BHM_EVERFLOW_ACCOUNT_OFFERS", raising=False)
    monkeypatch.setattr(pnl, "_everflow_account_ids", lambda: set())
    monkeypatch.setattr(pnl, "_recover_macro_adsets", lambda db, rows: rows)
    monkeypatch.setattr(BhmEverflowService, "get_internal_conversions", _nada_rows)
    start, end = date(2026, 12, 1), date(2026, 12, 8)
    revenue, events, _, source, incomplete, _, _ = pnl._revenue_for_account(_db_with_nada_campaign(), SPLITERO, start, end)
    # $40 on its campaign id + $20 on the literal {{campaign.id}} (still our Meta click, Steve 2026-12-08)
    assert (revenue, events, source, incomplete) == (Decimal("60.00"), 3, "bhm_everflow_live", False)
    # Loan Depot owns neither the campaign nor the offer: nothing is credited to it from this report.
    assert pnl._revenue_for_account(_db_with_nada_campaign(), LOANDEPOT, start, end)[0] == Decimal("0")


def test_credited_campaign_revenue_is_not_counted_again_in_the_all_accounts_extras(monkeypatch):
    monkeypatch.delenv("BHM_EVERFLOW_ACCOUNT_OFFERS", raising=False)
    monkeypatch.setattr(pnl, "_everflow_account_ids", lambda: set())
    monkeypatch.setattr(pnl, "_recover_macro_adsets", lambda db, rows: rows)
    monkeypatch.setattr(BhmEverflowService, "get_internal_conversions", _nada_rows)
    start, end = date(2026, 12, 1), date(2026, 12, 8)
    db = _db_with_nada_campaign()
    by_campaign: dict = {}
    unplaced, ok = pnl._bhm_everflow_unplaced_revenue(db, [SPLITERO], start, end, by_campaign=by_campaign)
    # the $40 (campaign id) and $20 (literal macro) are on the account row; the $9 is another account's: nothing left
    assert (unplaced, ok) == (Decimal("0.00"), True)
    assert by_campaign == {}
    account_revenue = pnl._revenue_for_account(db, SPLITERO, start, end)[0]
    assert account_revenue + unplaced == Decimal("60.00")      # the old all-accounts total ($40 + $20), unchanged


def test_switchboard_style_report_still_ignores_campaign_ids():
    """The ad-set-only rule for Switchboard accounts is a Steve decision; the new flag defaults off."""
    db = _db_with_nada_campaign()
    report = {"adsets": {NADA_CAMPAIGN: {"revenue": Decimal("40"), "events": 2, "event_breakdown": {}}}}
    assert pnl._everflow_revenue_from_report(db, SPLITERO, report)[0] == Decimal("0")
    assert pnl._everflow_revenue_from_report(db, SPLITERO, report, credit_campaign_ids=True)[0] == Decimal("40")


def test_campaign_id_on_another_accounts_offer_is_not_lost(monkeypatch):
    """A BHM campaign id seen on an offer its own account does not read is never credited on that row, so the
    all-accounts extras must still count it (nothing may fall between the two)."""
    monkeypatch.delenv("BHM_EVERFLOW_ACCOUNT_OFFERS", raising=False)
    monkeypatch.setattr(pnl, "_everflow_account_ids", lambda: set())
    monkeypatch.setattr(pnl, "_recover_macro_adsets", lambda db, rows: rows)
    monkeypatch.setattr(BhmEverflowService, "get_internal_conversions", lambda self, s, e, offers, aff: [
        _row("1", 232, "11.00", sub3=NADA_CAMPAIGN),
    ] if "4566" in offers else [])           # Loan Depot's offer carries a Splitero-account campaign id
    unplaced, ok = pnl._bhm_everflow_unplaced_revenue(_db_with_nada_campaign(), [SPLITERO, LOANDEPOT], date(2026, 12, 1), date(2026, 12, 8))
    assert (unplaced, ok) == (Decimal("11.00"), True)


def test_literal_macro_credit_is_off_when_an_offer_is_shared_by_two_accounts(monkeypatch):
    """If two accounts claimed one offer both rows would take the same macro conversion; fall back to the extras."""
    monkeypatch.setenv(pnl.BHM_EVERFLOW_ACCOUNT_OFFERS_ENV, '{"act_994325837966073": ["4641"], "act_375215180951288": ["4641"]}')
    assert pnl._bhm_macro_credit_enabled() is False
    rows = [_row("1", 232, "20.00", sub3="{{campaign.id}}")]
    base = (Decimal("0"), 0, 0, "bhm_everflow_live", False, Decimal("0"), {})
    assert pnl._with_macro_credit(base, rows) == base
    monkeypatch.delenv(pnl.BHM_EVERFLOW_ACCOUNT_OFFERS_ENV)
    assert pnl._bhm_macro_credit_enabled() is True
    revenue, events, _, _, _, _, breakdown = pnl._with_macro_credit(base, rows)
    assert (revenue, events, breakdown["Lead Accept"]["revenue"]) == (Decimal("20.00"), 1, Decimal("20.00"))


def test_adset_id_in_sub2_is_read_when_sub3_holds_the_campaign():
    """2026-12-08 (Joel): BHM links carry the ad set in sub2 and the campaign in sub3."""
    db = _db()
    db.add(FacebookAdSet(id="as1", campaign_id="x", name="a", optimization_goal="LEAD_GENERATION", fb_adset_id="120256351759130747", fb_account_id=SPLITERO))
    db.commit()
    rows = [
        {"sub2": "120256351759130747", "sub3": NADA_CAMPAIGN},      # moved
        {"sub2": "120256351759130747", "sub3": "{{campaign.id}}"},  # moved (macro in sub3)
        {"sub2": "ASAP", "sub3": "brightoffersv2.5"},               # quiz answer: untouched
        {"sub2": "120000000000008888", "sub3": NADA_CAMPAIGN},      # not one of our ad sets: untouched
    ]
    out = pnl._adset_from_sub2(db, rows, {SPLITERO})
    assert [r["sub3"] for r in out] == ["120256351759130747", "120256351759130747", "brightoffersv2.5", NADA_CAMPAIGN]


def test_sub2_ad_set_on_another_account_is_not_rewritten():
    db = _db()
    db.add(FacebookAdSet(id="as2", campaign_id="x", name="a", optimization_goal="LEAD_GENERATION", fb_adset_id="120256351759130747", fb_account_id=LOANDEPOT))
    db.commit()
    rows = [{"sub2": "120256351759130747", "sub3": NADA_CAMPAIGN}]
    assert pnl._adset_from_sub2(db, rows, {SPLITERO})[0]["sub3"] == NADA_CAMPAIGN


THS = "act_287925406489877"


def test_trusted_home_service_is_mapped_to_its_three_offers_and_affiliate_960(monkeypatch):
    """2026-12-08: THS offers 4426/4599/4478 convert under affiliate 960 in the BHM network realm."""
    monkeypatch.delenv("BHM_EVERFLOW_ACCOUNT_OFFERS", raising=False)
    monkeypatch.delenv("BHM_EVERFLOW_INTERNAL_AFFILIATE_IDS", raising=False)
    monkeypatch.setattr(pnl, "_everflow_account_ids", lambda: set())
    assert pnl._revenue_provider_for_account(THS) == "bhm_everflow"
    assert pnl._bhm_everflow_offer_map()[THS] == {"4426", "4599", "4478"}
    seen = []
    monkeypatch.setattr(BhmEverflowService, "get_internal_conversions", lambda self, s, e, offers, aff: seen.append((set(offers), set(aff))) or [])
    monkeypatch.setattr(pnl, "_recover_macro_adsets", lambda db, rows: rows)
    pnl._bhm_everflow_rows(None, {"4426", "4599", "4478"}, date(2026, 12, 1), date(2026, 12, 8))
    pnl._bhm_everflow_rows(None, {"4626"}, date(2026, 12, 1), date(2026, 12, 8))
    assert seen[0][1] == {"232", "125", "960"}      # THS offers: 960 is ours
    assert seen[1][1] == {"232", "125"}             # Home Equity offer: 960 is NOT
    assert pnl._bhm_macro_credit_enabled()   # no offer shared between accounts
