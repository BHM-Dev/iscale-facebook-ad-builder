from app.api.v1.pnl import _drop_excluded_auto_revenue


def _row(cid, offer, day, realm=None):
    row = {"conversion_id": cid, "offer": offer, "conversion_date": day, "revenue": "10"}
    return {**row, "_realm": realm} if realm else row


def test_only_december_auto_rows_are_dropped():
    rows = [
        _row("nov-auto", "Fast Auto Quote.org", "2026-11-30", 2),
        _row("dec-auto-2nd", "Fast Auto Quote.org", "2026-12-01", 2),
        _row("dec-auto-1st", "Fast Auto Quote", "2026-12-31"),
        _row("dec-gbc", "Get Business Coverage", "2026-12-15"),
        _row("dec-fbq", "Fast Business Quote", "2026-12-15"),
        _row("jan-auto", "Fast Auto Quote.org", "2027-01-01", 2),
    ]
    assert [r["conversion_id"] for r in _drop_excluded_auto_revenue(rows)] == ["nov-auto", "dec-gbc", "dec-fbq", "jan-auto"]
