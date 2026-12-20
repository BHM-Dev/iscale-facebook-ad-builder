import pytest
from app.services.naming_presets import concept_from_filename
from app.services.winners_service import group_winner_rows, rank_winner_rows


def _inputs():
    ads = [
        {
            "ad_id": "ad-fun",
            "ad_name": "FUN FleetMargin",
            "creative_name": "WW8-FUN-01-FleetMargin-IMG-1x1.png",
            "headlines": ["Protect every vehicle"],
            "status": "ACTIVE",
            "adset_id": "set-fun",
            "adset_name": "WW8-FUN | FLEET AND CREW",
            "campaign_id": "camp-fun",
            "campaign_name": "RHO | ABO | VEHICLE W2 FUNERAL HOMES | CAPI",
        },
        {
            "ad_id": "ad-tow",
            "ad_name": "TOW FleetMargin",
            "creative_name": "WW8-TOW-02-FleetMargin-IMG-1x1.png",
            "headlines": ["Protect every vehicle"],
            "status": "PAUSED",
            "adset_id": "set-tow",
            "adset_name": "WW8-TOW | FLEET AND CREW",
            "campaign_id": "camp-tow",
            "campaign_name": "RHO | ABO | VEHICLE W2 TOWING | CAPI",
        },
        {
            "ad_id": "ad-lock",
            "ad_name": "LOCK FastQuote",
            "creative_name": "WW8-LOCK-03-FastQuote-IMG-1x1.png",
            "headlines": ["Get a fast quote"],
            "status": "ACTIVE",
            "adset_id": "set-lock",
            "adset_name": "WW8-LOCK | QUICK QUOTE",
            "campaign_name": "RHO | ABO | VEHICLE W2 LOCKSMITHS | CAPI",
        },
    ]
    insights = {
        "set-fun": [{"ad_id": "ad-fun", "spend": 100, "leads": 8}],
        "set-tow": [{"ad_id": "ad-tow", "spend": 40, "leads": 4}],
        "set-lock": [{"ad_id": "ad-lock", "spend": 10, "leads": 2}],
    }
    max_cpl = {
        "set-fun": {"niche": "Funeral Homes", "rpl": 50, "max_cpl": 38.46},
        "set-tow": {"niche": "Towing", "rpl": 40, "max_cpl": 30.77},
        # set-lock intentionally has no RPL
    }
    drive = {
        ad["creative_name"]: {
            "drive_file_id": f"drive-{ad['ad_id']}",
            "file_name": ad["creative_name"],
            "image_url": f"https://example.com/{ad['ad_id']}.png",
        }
        for ad in ads
    }
    redtrack = {"ad-fun": {"revenue": 310}, "ad-tow": {"revenue": 120}}
    return ads, insights, max_cpl, redtrack, drive


def test_concept_parser_matches_frontend_contract():
    assert concept_from_filename("folder/WW8-FUN-01-Fleet_Margin-IMG-1x1.png") == "FleetMargin"
    assert concept_from_filename("Fleet Margin-v3.jpg") == "FleetMargin"


def test_concept_group_combines_niches_and_calculates_estimate():
    rows = group_winner_rows(*_inputs(), group_by="concept")
    fleet = next(row for row in rows if row["label"] == "FleetMargin")

    assert fleet["leads"] == 12
    assert fleet["spend"] == 140
    assert fleet["est_revenue"] == 560
    assert fleet["est_profit"] == 420
    assert fleet["est_partial"] is False
    assert fleet["niche_codes"] == ["FUN", "TOW"]
    assert fleet["niches"] == ["Funeral Homes", "Towing"]
    assert fleet["adset_count"] == 2
    assert fleet["active_ad_count"] == 1
    assert fleet["rt_coverage"] == "full"
    assert fleet["top_spend_ad_id"] == "ad-fun"


def test_row_carries_campaign_only_when_single_for_relaunch():
    rows = group_winner_rows(*_inputs(), group_by="concept")
    fleet = next(row for row in rows if row["label"] == "FleetMargin")
    # FleetMargin ran in two campaigns: no single one to preselect.
    assert fleet["campaign_id"] is None
    assert fleet["campaign_name"] is None
    creative = group_winner_rows(*_inputs(), group_by="creative")
    fun = next(row for row in creative if row["label"].startswith("WW8-FUN"))
    assert fun["campaign_id"] == "camp-fun"
    assert fun["campaign_name"] == "RHO | ABO | VEHICLE W2 FUNERAL HOMES | CAPI"
    # Ad with no campaign_id on its local record: None, so the launcher falls back to manual pick.
    fast = next(row for row in rows if row["label"] == "FastQuote")
    assert fast["campaign_id"] is None


def test_partial_estimate_and_floor_sort_after_ranked_rows():
    rows = group_winner_rows(*_inputs(), group_by="headline")
    ranked = rank_winner_rows(rows, min_leads=10, max_cpl_available=True)

    assert ranked[0]["label"] == "Protect every vehicle"
    assert ranked[0]["enough_data"] is True
    assert ranked[1]["label"] == "Get a fast quote"
    assert ranked[1]["enough_data"] is False
    assert ranked[1]["est_profit"] is None
    assert ranked[1]["est_partial"] is True
    assert ranked[1]["rt_coverage"] == "none"


def test_no_max_cpl_falls_back_to_lead_ordering():
    rows = [
        {"label": "High profit", "leads": 11, "spend": 50, "est_profit": 500},
        {"label": "More leads", "leads": 20, "spend": 200, "est_profit": -20},
        {"label": "Under floor", "leads": 9, "spend": 10, "est_profit": 1000},
    ]
    ranked = rank_winner_rows(rows, min_leads=10, max_cpl_available=False)
    assert [row["label"] for row in ranked] == ["More leads", "High profit", "Under floor"]


def test_ads_without_local_record_still_match_drive_and_niche_code():
    """Ads duplicated in Ads Manager have no FacebookAd row; the Meta ad name is the Drive file name."""
    from app.services.winners_service import group_winner_rows
    import inspect
    params = list(inspect.signature(group_winner_rows).parameters)
    insights = {"as1": [{"ad_id": "9", "ad_name": "VW-PLOW-02-PlowLabel-IMG-1x1.jpg", "spend": 296, "leads": 35}]}
    kwargs = {
        "insights_by_adset": insights, "ads": [], "max_cpl_by_adset": {},
        "drive_by_filename": {"VW-PLOW-02-PlowLabel-IMG-1x1.jpg": {"drive_file_id": "d1", "file_name": "VW-PLOW-02-PlowLabel-IMG-1x1.jpg"}},
        "group_by": "creative",
        "known_niche_codes": {"PLOW"},
    }
    kwargs["redtrack_by_ad"] = {}
    rows = group_winner_rows(**{k: v for k, v in kwargs.items() if k in params})
    row = rows[0]
    assert row["drive_file_id"] == "d1"
    assert row["niche_codes"] == ["PLOW"]


def test_unknown_name_codes_are_not_invented_as_niches():
    from app.services.winners_service import group_winner_rows
    insights = {"as1": [{"ad_id": "7", "ad_name": "CR-ITER-01-DarkRed-IMG-1x1.jpg", "spend": 100, "leads": 4}]}
    rows = group_winner_rows([], insights, {}, {}, {}, "creative", {"PLOW", "CR"})
    assert rows[0]["niche_codes"] == []


def test_ads_without_rpl_are_not_counted_as_pure_cost():
    from app.services.winners_service import group_winner_rows
    insights = {
        "as1": [{"ad_id": "1", "ad_name": "WW8-FUN-01-A-IMG-1x1.jpg", "spend": 100, "leads": 4}],
        "as2": [{"ad_id": "2", "ad_name": "WW8-FUN-01-A-IMG-1x1.jpg", "spend": 300, "leads": 1}],
    }
    rows = group_winner_rows([], insights, {"as1": {"rpl": 50, "max_cpl": 38}}, {}, {}, "creative", set())
    row = rows[0]
    assert row["est_revenue"] == 200 and row["est_profit"] == 100 and row["est_partial"] is True


# --- Creative variables, Phase 1: format rollup -------------------------------------------------


def _row(label, spend, leads, profit=None, partial=False, concept=None):
    return {"label": label, "key": label, "spend": spend, "leads": leads, "est_profit": profit,
            "est_partial": partial, "concept": concept or label}


def test_format_parser_reads_only_the_placement_tag():
    from app.services.naming_presets import format_from_filename
    assert format_from_filename("BW1-A-01-SurveyCosts-IMG-1x1.jpg") == "Image"
    assert format_from_filename("AUTO-20V-H1-B1-C2-NoTickets-VID-9x16.mp4") == "Video"
    assert format_from_filename("x-vid-4x5") == "Video"
    # No tag: a real file extension is the fallback; the tag still wins over a conflicting extension.
    assert format_from_filename("CTRL-LAND-01-1x1.jpg") == "Image"
    assert format_from_filename("clip-final.MP4") == "Video"
    assert format_from_filename("A-B-01-X-VID-9x16.jpg") == "Video"
    for name in ("Abel Test Ad", "Florist - Cost Reframe - V1", "RB-LIMO-04-PartyBusCosts", "", None, "notes.txt"):
        assert format_from_filename(name) is None


def test_format_rollup_splits_known_and_unknown_and_reports_coverage():
    from app.services.winners_service import rollup_by_format
    out = rollup_by_format([
        _row("BW1-A-01-RepoCosts-IMG-1x1.jpg", 600, 9, profit=-258, concept="RepoCosts"),
        _row("BW1-A-01-MailCosts-IMG-1x1.jpg", 400, 22, profit=436, concept="MailCosts"),
        _row("AUTO-20V-H1-B1-C2-NoTickets-VID-9x16.mp4", 500, 20, profit=260, concept="NoTickets"),
        _row("Abel Test Ad", 100, 1),
    ], min_leads=10)
    by = {r["value"]: r for r in out["rows"]}
    assert set(by) == {"Image", "Video"}
    assert by["Image"]["creatives"] == 2 and by["Image"]["concepts"] == 2
    assert by["Image"]["spend"] == 1000 and by["Image"]["leads"] == 31 and by["Image"]["est_profit"] == 178
    assert by["Image"]["share"] == round(1000 / 1500, 4)
    assert by["Video"]["cpl"] == 25.0
    # Unknown spend is its own bucket and is included in totals, never spread over formats.
    assert out["unknown"] == {"creatives": 1, "spend": 100, "leads": 1, "names": ["Abel Test Ad"]}
    assert out["total_spend"] == 1600 and out["known_spend"] == 1500
    assert out["coverage"] == round(1500 / 1600, 4)
    assert [r["value"] for r in out["rows"]] == ["Image", "Video"]  # spend desc


def test_format_rollup_flags_concentration_above_half_with_dollar_exposure():
    from app.services.winners_service import rollup_by_format
    out = rollup_by_format([
        _row("A-B-01-X-IMG-1x1.jpg", 700, 30), _row("A-B-02-Y-VID-9x16.mp4", 300, 12)])
    assert out["concentration"] == {"value": "Image", "share": 0.7, "spend": 700, "exposure": 210.0, "drop": 0.3}
    even = rollup_by_format([_row("A-B-01-X-IMG-1x1.jpg", 500, 30), _row("A-B-02-Y-VID-9x16.mp4", 500, 12)])
    assert even["concentration"] is None  # exactly 50% is not over the line


def test_format_rollup_does_not_invent_profit_and_marks_partial():
    from app.services.winners_service import rollup_by_format
    out = rollup_by_format([
        _row("A-B-01-X-IMG-1x1.jpg", 100, 5),                                   # no rpl for this ad set
        _row("A-B-02-Y-VID-9x16.mp4", 200, 20, profit=150, partial=True),
        _row("A-B-03-Z-VID-9x16.mp4", 50, 0)])                                  # no rpl, has spend
    by = {r["value"]: r for r in out["rows"]}
    assert by["Image"]["est_profit"] is None and by["Image"]["est_partial"] is True
    assert by["Video"]["est_profit"] == 150 and by["Video"]["est_partial"] is True
    assert by["Image"]["enough_data"] is False and by["Video"]["enough_data"] is True
    # The spend a partial estimate leaves out is reported, and profit per dollar needs a real profit.
    assert by["Image"]["unestimated_spend"] == 100 and by["Image"]["profit_per_dollar"] is None
    assert by["Video"]["unestimated_spend"] == 50 and by["Video"]["profit_per_dollar"] == round(150 / 250, 3)


def test_format_rollup_empty_and_all_unknown_never_divide_by_zero():
    from app.services.winners_service import rollup_by_format
    empty = rollup_by_format([])
    assert empty["rows"] == [] and empty["coverage"] == 0.0 and empty["concentration"] is None
    none_known = rollup_by_format([_row("Abel Test Ad", 50, 2)])
    assert none_known["rows"] == [] and none_known["coverage"] == 0.0 and none_known["unknown"]["spend"] == 50
    assert none_known["total_spend"] == 50 and none_known["concentration"] is None


def test_variables_route_hides_profit_without_pnl_permission_and_shares_validation(monkeypatch):
    from fastapi import HTTPException
    from app.api.v1 import winners as route

    class User:
        def __init__(self, pnl): self.pnl = pnl
        def has_permission(self, name): return self.pnl and name == "pnl:read"

    payload = {"rows": [_row("A-B-01-X-IMG-1x1.jpg", 100, 12, profit=40)], "date_preset": "last_14d",
               "date_from": "2026-12-01", "date_to": "2026-12-14", "max_cpl_available": True, "max_cpl_reason": None}
    monkeypatch.setattr(route, "get_winner_base_rows", lambda *a, **k: (payload, False))
    monkeypatch.setattr(route, "_resolve_scoped_default_account", lambda user, acct: acct)

    def call(user, **kw):
        base = dict(ad_account_id="act_1", date_preset="last_14d", date_from=None, date_to=None,
                    dimension="format", min_leads=10, db=None, current_user=user)
        return route.get_winner_variables(**{**base, **kw})

    assert call(User(True))["rows"][0]["est_profit"] == 40
    hidden = call(User(False))
    assert hidden["rows"][0]["est_profit"] is None and hidden["rows"][0]["profit_per_dollar"] is None
    assert hidden["profit_hidden"] is True and call(User(True))["profit_hidden"] is False
    for bad in ({"date_from": "2026-12-01"}, {"date_from": "2026-12-09", "date_to": "2026-12-01"},
                {"date_from": "nope", "date_to": "2026-12-01"}, {"ad_account_id": None}):
        monkeypatch.setattr(route, "_resolve_scoped_default_account", lambda user, acct: acct)
        with pytest.raises(HTTPException) as exc:
            call(User(True), **bad)
        assert exc.value.status_code == 400


def test_row_carries_top_ad_placement_for_iterate_even_across_campaigns():
    rows = group_winner_rows(*_inputs(), group_by="concept")
    fleet = next(row for row in rows if row["label"] == "FleetMargin")
    assert fleet["top_ad_name"] == "FUN FleetMargin"
    assert fleet["top_adset_id"] == "set-fun"
    assert fleet["top_adset_name"] == "WW8-FUN | FLEET AND CREW"
    assert fleet["top_campaign_id"] == "camp-fun"


def test_rollup_by_awareness_uses_only_human_tags_and_queues_the_rest():
    from app.services.winners_service import rollup_by_awareness
    rows = [
        {"label": "A-IMG-1x1.jpg", "concept": "RepoCosts", "spend": 100, "leads": 10, "est_profit": 50},
        {"label": "A-IMG-4x5.jpg", "concept": "RepoCosts", "spend": 60, "leads": 4, "est_profit": -10},
        {"label": "B.jpg", "concept": "SmallBizCosts", "spend": 300, "leads": 20, "est_profit": 120},
        {"label": "C.jpg", "concept": "FleetMargin", "spend": 40, "leads": 1, "est_profit": None},
    ]
    out = rollup_by_awareness(rows, {"repocosts": "problem_aware", "bogus": "not_a_level"}, min_leads=10)
    assert out["dimension"] == "awareness"
    assert [r["value"] for r in out["rows"]] == ["Problem aware"]
    problem = out["rows"][0]
    assert problem["spend"] == 160 and problem["leads"] == 14 and problem["concepts"] == 1
    assert out["unknown"]["creatives"] == 2 and out["unknown"]["spend"] == 340
    assert out["coverage"] == round(160 / 500, 4)
    # Queue: untagged concepts only, biggest spend first; a tag with an unknown level does not tag.
    assert [q["concept"] for q in out["untagged_concepts"]] == ["SmallBizCosts", "FleetMargin"]
    assert out["untagged_concept_count"] == 2
    assert out["untagged_concepts"][0]["key"] == "smallbizcosts"


def test_rollup_by_awareness_orders_levels_by_awareness_not_spend():
    from app.services.winners_service import rollup_by_awareness
    rows = [
        {"label": "a", "concept": "A", "spend": 500, "leads": 5},
        {"label": "b", "concept": "B", "spend": 100, "leads": 5},
    ]
    out = rollup_by_awareness(rows, {"a": "most_aware", "b": "unaware"})
    assert [r["value"] for r in out["rows"]] == ["Unaware", "Most aware"]
    assert out["concentration"]["value"] == "Most aware"


def test_awareness_tag_endpoint_sets_updates_clears_and_validates(monkeypatch):
    from fastapi import HTTPException
    from sqlalchemy import create_engine
    from sqlalchemy.orm import sessionmaker
    from app.models import CreativeAwarenessTag
    import app.api.v1.winners as winners_api

    engine = create_engine("sqlite://")
    CreativeAwarenessTag.__table__.create(engine)
    db = sessionmaker(bind=engine)()
    monkeypatch.setattr(winners_api, "_resolve_scoped_default_account", lambda user, account: account)
    user = type("U", (), {"email": "joel@example.com"})()
    put = lambda **kw: winners_api.set_awareness_tag(winners_api.AwarenessTagIn(**{"level": None, **kw}), db=db, current_user=user)

    assert put(ad_account_id="123", concept=" RepoCosts ", level="problem_aware")["concept_key"] == "repocosts"
    put(ad_account_id="act_123", concept="repocosts", level="most_aware")  # same account, same concept: update
    rows = db.query(CreativeAwarenessTag).all()
    assert len(rows) == 1 and rows[0].ad_account_id == "act_123" and rows[0].awareness_level == "most_aware"
    assert winners_api._awareness_tags(db, "123") == {"repocosts": "most_aware"}
    assert winners_api._awareness_tags(db, "act_999") == {}  # tags never leak across accounts

    with pytest.raises(HTTPException) as bad:
        put(ad_account_id="act_123", concept="repocosts", level="nope")
    assert bad.value.status_code == 400
    with pytest.raises(HTTPException):
        put(ad_account_id="act_123", concept="   ", level="unaware")

    put(ad_account_id="act_123", concept="RepoCosts", level=None)
    assert db.query(CreativeAwarenessTag).count() == 0
    put(ad_account_id="act_123", concept="RepoCosts", level=None)  # clearing a missing tag is a no-op


def test_orphaned_tag_level_stays_in_the_queue_instead_of_vanishing():
    from app.services.winners_service import rollup_by_awareness
    out = rollup_by_awareness([{"label": "a", "concept": "A", "spend": 50, "leads": 1}], {"a": "retired_level"})
    assert out["unknown"]["spend"] == 50
    assert [q["concept"] for q in out["untagged_concepts"]] == ["A"]


def test_legacy_names_without_a_concept_word_stay_separate_concepts():
    from app.services.winners_service import winner_concept
    # Parsed concept would be just "1x1" for all of these: they must not pool.
    assert winner_concept("SNOW-LAND-01-1x1.jpg") == "SNOW-LAND-01"
    assert winner_concept("JT1-REST-01-1x1.jpg") == "JT1-REST-01"
    assert winner_concept("JT2-ARCH-01-1x1") == "JT2-ARCH-01"
    assert winner_concept("SNOW-LAND-01-1x1.jpg") != winner_concept("JT1-REST-01-1x1.jpg")
    # Normal names are unchanged.
    assert winner_concept("WW3-LIMO-SUV-02-SUVLabel-IMG-1x1.jpg") == concept_from_filename("WW3-LIMO-SUV-02-SUVLabel-IMG-1x1.jpg")
    assert winner_concept("") == ""
    # Placement tag left over after the prefix is stripped.
    assert winner_concept("SNOW-LAND-01-IMG-1x1.jpg") == "SNOW-LAND-01"
    assert winner_concept("JT2-FIT-03-VID-4x5.mp4") == "JT2-FIT-03"


def test_awareness_tag_usage_event_is_accepted_by_the_event_endpoint():
    import inspect
    import app.api.v1.daily_close as daily_close
    src = inspect.getsource(daily_close.event)
    assert "winners_awareness_tagged" in src
    assert "source" in daily_close._EVENT_PROPS and "level" in daily_close._EVENT_PROPS
