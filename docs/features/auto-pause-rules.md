# Auto-Pause Rules (`/auto-pause-rules`)

Rules evaluated every 30 minutes (APScheduler, `main.py`) against live Meta insights over each rule's own lookback: `today`, `last_3d` or `last_7d` (default; Meta's `last_3d`/`last_7d` exclude today).
Actions: pause (ad set or ad), notify (Slack), increase/decrease budget, increase/decrease bid, duplicate ad set.
Code: `frontend/src/pages/AutoPauseRules.jsx`, `backend/app/api/v1/auto_pause.py` (`_run_check`).

## Money safeguards (server-side — the ones that count)
- **Rule numbers validated on create/bulk/patch:** threshold > 0 and <= cap (CPL/CPA 10000, CTR 100, ROAS 20); `min_spend >= 1` for **every non-notify action** (was pause/decrease only — an increase with `min_spend 0` could scale on one lead). Runtime guard also enforces a $1 floor for legacy rows saved with 0.
- **One-shot rules are claimed before the Meta write** (`_claim_rule`: atomic `UPDATE … WHERE is_active`), so the scheduler and a manual `/check` can't both apply a +20% (would compound to +44%). Transient failure re-arms; permanent failure disables + Slack alert. If the process dies between claim and write the rule shows "Claimed for firing — write not confirmed".
- **Increase budget/bid only on a live ACTIVE ad set** (reads `effective_status` from Meta right before writing; skips otherwise — local status can be stale).
- **$5,000/day ceiling on rule-driven increases** (`MAX_DAILY_BUDGET_CENTS`, applied in `adjust_adset_budget_by_percent`); hitting it disables the rule and alerts.
- **Zero-lead spend counts as a CPL breach** for `cpl greater_than` once spend ≥ min_spend (previously "no data", so the worst case never paused). Only when Meta reports `leads == 0`, no ROAS value exists, and spend ≥ 2× the threshold (guards purchase-optimized ad sets and attribution lag). Repeat-duplicate rules are not claimed (cooldown only).
- **Failed duplicate:** one-shot rule stays disabled (a partial copy may exist on Meta; retrying would create another); repeat rule starts its cooldown; Slack alert.
- **Visibility:** a failed Meta insights fetch for an account is now listed in the check's `errors`; a crashed scheduler run posts a Slack summary error.
- Rule auto-disables only when the target is confirmed DELETED/ARCHIVED in Meta (2026-10-06).

## Verified vs not
- **Unit-tested:** rule-number validation (incl. increase/duplicate/bid with min_spend 0).
- **Verified in production 2026-10-07** (script in the backend container, paused ad set, no Meta write): live status read returns `PAUSED`/`PAUSED` (so the increase skip would trigger); a +10000% adjust on the $50 ad set was refused at the $5,000 ceiling and the budget stayed $50; `_claim_rule` run from two sessions returned True then False, and the claimed row showed the "Claimed for firing — write not yet confirmed" reason. Temp rule deleted.
- **Not verified live:** full `_run_check` path (re-arm on transient failure, zero-lead breach, failure alerts) — a check evaluates every active rule, so it wasn't run.
- **UI (shipped 2026-10-07, unit-tested only, not browser-verified):** no preselected ad set; confirms on bulk pause, percent/duplicate rules, enable, edit (action/percent/condition changes) and "Run all rules now"; readable API errors; numbers validated as whole numbers and sent as integers.
- **Browser-verified in production 2026-10-07 (`0270c2f`; nothing created, nothing run):** Add Rule opens with no ad set selected ("Applies to 0 ad sets"); a single pause rule goes through a "Confirm pause rule" step; Esc steps back from that confirm to the form, and Esc again closes the modal; "Run all rules now" opens a dialog naming the account (RHO - Commercial Insurance), "Active rules: 0" and that it only runs an early check, and Esc cancels it. A first attempt showed Esc closing the whole modal (handler race), fixed with a capture-phase listener.
- **UI round 2 shipped** (Codex `70b58a1` + Claude Esc/focus fixes): pause always confirms (red alert if loaded data already meets the condition, no autofocus on Confirm when a warning shows), run-check names the account and says it only runs rules early, Esc steps back from confirm and is ignored while saving/typing, load-failed state with Retry, 90%+ decrease warning, corrected copy.
- **UI still open:** the already-breaching check only sees data on the loaded ad set rows (usually none), so silence is not safety; Enter-to-confirm pattern, `aria-pressed`/label ids, focus return; run-check doesn't list which ad sets would act; 'How it works' omits bid/duplicate.

## Open items
- A brand-new rule still judges spend from before it existed (any lookback, including `today`). Only a "since created" window would fix that; not built.
- `today` reacts to lead attribution lag: early-day leads can show up hours late, so a `today` CPL rule needs a real min spend. The UI says so.
- Ad-scoped rules: the ad-level bulk insights turn a missing `ctr` into 0.0 (the ad set path returns None), so an ad-scoped `ctr less_than` rule can fire on no data. Pre-existing; more exposed with `today`. Fix is in `facebook_service.py` (trigger file).
- Each distinct lookback in use on an account is its own bulk insights call per 30-minute check (at most 3 per account, plus the ad-level call for ad-scoped rules). Watch the code-17 rate limit if many accounts mix lookbacks.
- Downgrading `h9c0d1e2f3a4` rounds decimal thresholds (1.5 -> 2, CTR 0.4 -> 0); disable those rules first if you ever roll back.
- ROAS rules use Meta purchase ROAS, not Switchboard/RedTrack revenue — mostly dead on lead-gen accounts.
- Skipped increases (ad set not ACTIVE) are only in the check response, not Slack.
- Lifetime budgets and bid increases have no ceiling; ceiling is global, not per account.
- Local `daily_budget` isn't updated after a rule write until the next sync.
- Retry-forever on token/permission errors (no failure counter); ad-scoped rules can't detect a deleted ad.
- Unscoped users can create increase/duplicate rules; consider a permission.
- **CPL source (proposal, awaiting Steve + Joel/Abel sign-off):** rules use Meta's first lead-type `cost_per_action_type`. The fallback (no lead CPA entry) still divides spend by the *summed* lead types, which is about half the real CPL, so it under-fires. The fix is to prefer `cost_per_action_type['lead']`, otherwise use spend ÷ `count_leads`. Sizing and details: [lead-counting.md](lead-counting.md).

## Changelog
- 2026-12-22 lookback + decimal thresholds (migration `h9c0d1e2f3a4`): new `lookback` column (`today` / `last_3d` / `last_7d`; NULL = `last_7d`, so every existing rule is unchanged), "Judge on" picker on add/edit, shown in the rule list and both confirm steps; `_run_check` makes one bulk insights call per (account, lookback) actually in use, and the per-ad-set fallback asks for the rule's own lookback. `threshold` is now double precision (log column numeric(10,2)); UI and server accept up to 2 decimals, NaN/inf rejected; the zero-lead CPL guard is skipped on `today` (lead reporting lags); trigger reasons read `ROAS 1.2x < threshold 1.5x (spend $80.00, today)` instead of putting `$` on every metric. *Unit-tested* (`test_auto_pause_lookback.py`, 13 cases, 8 fail on the old code; `autoPauseRules.test.js`). Production had 0 rules and 0 logs at migration time.
- 2026-12-02 time windows: optional hours (0-23, end exclusive, wraps past midnight) and weekdays per rule, in the ad account's own timezone (cached `timezone_name` lookup, only for accounts with a windowed rule). Outside the window the rule is skipped with reason "outside its time window"; if the timezone can't be read, windowed rules are skipped and the check reports an error rather than acting at the wrong hour. Migration `f7a8b9c0d1e2` (3 nullable columns; null = always, so existing rules are unchanged). *Unit-tested only* (`test_auto_pause_time_window.py`, 15 cases); not yet exercised by a real scheduled check.
- 2026-11-06 lead-count fix elsewhere in the app leaves rule CPL unchanged by design: displayed `leads` are now counted once, and the CPL fallback is held on the legacy sum. See [lead-counting.md](lead-counting.md).
- 2026-10-07 UI hardening round 2 (Codex `70b58a1` + Esc/focus/warning fixes).
- 2026-10-07 UI hardening round 1 (Codex `00109f4` + Claude integer/payload and edit-confirm fixes).
- 2026-10-07 enforcement hardening (claim-before-write, live-ACTIVE check, ceiling, zero-lead CPL, min_spend floor, failure alerts); frontend brief for Codex.
