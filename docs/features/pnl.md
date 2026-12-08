# Profit / Loss (`/pnl`)

Per-account (gross) and all-accounts (net) profit from Meta spend, Switchboard/Everflow revenue (RedTrack for non-Switchboard accounts) and hand-entered cost entries. Code: `backend/app/api/v1/pnl.py`, `frontend/src/pages/Pnl.jsx`. Revenue sources and gotchas are in the team's memory notes; this file records the **rules decided by Steve** so they are not re-litigated.

## Revenue rules
- **Per-account revenue = Everflow conversions whose sub3 is one of that account's own ad set ids** (2026-09-09). The same offer can run on several accounts, so an offer-wide total is never credited to one account.
- **All-accounts total adds one extra bucket:** revenue whose sub3 is a **Meta campaign id of a scoped account** (broken tracking macro / not-yet-synced ad set) — it ties to our Meta campaigns.
- **Counted (2026-10-26, Steve; verified against RedTrack):** revenue whose sub3 is the literal unexpanded macro `{{adset.id}}`. All 147 October rows carried RedTrack click ids of our own "Commercial Insurance - RHO v1 / RHO 4 | ABO…" campaigns — our Meta clicks, macro not expanded. All-accounts total only (can't be placed on an ad set). Closed months already frozen (Jul–Sep) are not restated; the explicit Re-fetch on a closed month recomputes it under the current rules, so it WOULD pick this up. Only the exact literal `{{adset.id}}` is matched (October raw rows showed no encoded/variant forms); `{{campaign.id}}` alone or a variant would still land in `network_revenue`. Scope guard is the offer filter only (the macro rows can't be tied to an account).
- **Counted on all-internal offers (2026-10-26, Steve: "FBQ or GBC … all our internal traffic so all revenue should be kept"):** on **Get Business Coverage** and **Fast Business Quote** every conversion counts in the All-accounts total, even with a blank/odd sub3 (`PNL_ALL_INTERNAL_OFFERS` overrides the list).
- **Ignored (2026-10-24, Steve), now only on other offers — in practice Fast Auto Quote.org:** revenue whose sub3 is **missing, blank, or otherwise not a Meta id**. Oct 1–26 that was $145.63: `ThankYouPage` $116.33 (referer thecaseadvisors.com — outside) and `Email` $29.30 (referer myautoresource.com — BHM's own email brand, but not a Meta-ad conversion, so still excluded). Fast Auto Quote's Meta-id revenue ($360.99, 49 conversions) is all on our DIN ad sets. It is third-party traffic sent through BHM's network and is separate from the internal media buying. Returned as `network_revenue`, shown on the All-accounts view as a "Not counted" note under the profit statement, and **excluded from revenue, profit and the base for percent-of-profit costs** (Abel's 5%). Previously this bucket was added to the total ("unknown revenue"), which also conflicted with Steve's 2026-10-20 note.
- Revenue tied to a Meta id outside the scoped accounts is reported as `foreign_revenue`, never added.

## Closed months are frozen (2026-10-25, Steve: "already paid months can be frozen, no need to keep repulling them")
- **Per-account figures** of a closed month were already frozen (`pnl_month_snapshots`). The **all-accounts extras** (campaign-id-tied revenue + reported network/foreign buckets) were re-pulled from Everflow on every load; they are now frozen too, as one extra snapshot row per closed month **per account scope** (pseudo account id `__all_scope_extras__:<scope hash>`, no schema change).
- **When it freezes:** the pull succeeded, the month ended **3+ days ago** (late conversions/clawbacks), it is exactly one whole calendar month, and **every account's own snapshot for that month already exists** (so an unsynced ad-set table can't lock in a misclassification). The current month and custom ranges stay live. A frozen row is only trusted for the same scope and revenue rule.
- **Escape hatch:** `POST /pnl/months/{month}/resync` (needs `pnl:write`) re-fetches and overwrites both the per-account rows and the extras; if the extras pull fails it returns 502 instead of half-succeeding.
- **Still live for a closed month:** Abel's commission is computed at read time, so editing/adding cost entries (amounts, dates, `profit_threshold`) still changes it; only revenue/spend are frozen. A month also stays live if any account lacks a snapshot.

## Verified vs not
- **Unit-tested:** the classification (ad set → per-account, scoped campaign → counted, non-Meta sub3 → network, out-of-scope campaign → foreign) and that `network_revenue` is not added to revenue/gross profit (`backend/tests/test_pnl_network_revenue.py`).
- **Not verified live / reviewed only:** how much each past month moves (see Changelog).

## Open items (2026-10-24 review)
- ~~Closed months restate~~ — resolved 2026-10-25 by freezing (above). Note the values frozen are the ones under the current rule (network revenue excluded), i.e. what the screen already showed after 2026-10-24.
- An ad set id that Meta knows but the local table does not (stale sync — the scheduled sync only covers RHO Commercial + RHO 4) falls into `foreign` and is excluded; nothing flags it.
- Closed months can freeze low when ad sets are missing locally; legacy one-off costs aren't migrated to single dates (1 row); restricted users see all-account costs; failures can render as `$0`. See `Ad-Builder-Full-Review-2026-10-24.md` (kept local).

## Reconciliation check (2026-10-26, Joel: "P&L is not fully accurate again")
Checked live against Meta and Everflow for today, yesterday and MTD (*verified in production*, read-only):
- **Spend ties to Meta.** Sum of ad-set rows = Meta account-level spend to the cent for all five scoped accounts today (\$1,364.31 both); MTD differs by \$1.95 (calls seconds apart).
- **Revenue ties to Everflow row by row.** Every conversion in the period lands in exactly one bucket (ad set / campaign / network / unknown id).
- **Gap 1 — ad sets missing from the local table.** The 30-min `meta_sync` only covered RHO Commercial + RHO 4, so two DIN Auto Insurance ad sets created Oct 22 were unknown: their \$89.58 of revenue was dropped while the account's spend was counted. Fixed: the scheduled sync now defaults to every account with an Everflow mapping (`META_SYNC_ACCOUNT_IDS` still overrides).
- **Gap 2 — literal-macro revenue is our Meta traffic (fixed 2026-10-26, Steve's call; RedTrack click-id lookup matched 147 of 149 to our own campaigns, 0 to anyone else's).** MTD \$2,769.89 of the \$3,125.68 `network_revenue` has sub3 `{{adset.id}}`. All 147 rows carry a RedTrack click id; 133 have a Meta fbclid; referrers are facebook.com / instagram.com. 72 rows (\$1,221.15) have sub4 = the exact name of one of our own ads on RHO Commercial. That contradicts the "third-party traffic" premise of the 2026-10-24 rule for at least that slice.

## Why `{{adset.id}}` arrives unexpanded (investigated 2026-10-26, Oct 1–26, 149 conversions of ~7,000; *verified from Everflow + RedTrack rows*)
- **Not our links, not RedTrack.** RedTrack's own copy of the click already holds the literal `{{adset.id}}`, so Meta delivered it that way. Our templates expand correctly 98% of the time on the very same ads, and no ad with 30+ conversions is more than 5.6% affected.
- **Group B — 85 conversions: ad-level macros expanded, ad-set/campaign-level did not.** `{{ad.id}}`, `{{ad.name}}` and `{{placement}}` are populated; `{{adset.id}}`, `{{campaign.id}}`, `{{adset.name}}`, `{{campaign.name}}` stay literal. 93% are Facebook Mobile Feed (58% of normal traffic), none Instagram/Reels/desktop; spread thinly over 26 ads (~2% of each). Looks like a Meta-side quirk on a slice of Facebook mobile-feed clicks. Cause on Meta's side is not provable from our data.
- **Group A — 64 conversions: nothing expanded** (even `{{placement}}` literal), 14 with no Meta click id. Someone arrived on the raw template link (copied/shared/preview link).
- **Recovered (built 2026-10-26):** group B's RedTrack click holds the real ad id (`sub1`). `_recover_macro_adsets` maps Everflow `sub5` (RedTrack click id) → ad id → local ad → ad set and rewrites sub3 before aggregation, so those conversions land in the right per-account row. Best-effort: if RedTrack is down (60 s backoff, 10-min cache) or the ad isn't in the local table, the row keeps the macro and is counted in the All-accounts total only. A month snapshotted during a RedTrack outage would keep that slice in the All-accounts extras rather than the per-account row (the All-accounts total is unaffected).
- Nothing to fix in link formatting (standing rule: don't touch it).

## BHM Everflow revenue source (Splitero, LoanDepot) — 2026-10-29
- **Source:** BHM's own Everflow, **network** API (`BHM_EVERFLOW_API_KEY` on the VPS). Code: `backend/app/services/bhm_everflow_service.py`; provider `bhm_everflow` in `pnl.py`.
- **Accounts → offers:** Splitero `act_994325837966073` → 4626; Loan Depot `act_375215180951288` → 4566. Defaults are in code; `BHM_EVERFLOW_ACCOUNT_OFFERS` overrides.
- **Internal traffic only:** affiliates 232 and 125 (`BHM_EVERFLOW_INTERNAL_AFFILIATE_IDS`). LoanDepot already had 119 outside-affiliate conversions, so revenue is never offer-wide.
- **Per account:** sub3 = ad set id, the same attribution and `{{adset.id}}` recovery as Switchboard.
- **All-accounts total:** internal revenue not on an ad set counts (blank sub3, unrecovered macro, scoped campaign id). A Meta id outside scope is never added.
- **API facts (verified live 2026-10-29):**
  - paging works via query string (`page_size=500` honoured);
  - the endpoint returns **429 after a few back-to-back calls**, so rows are cached 5 min per offer and range, and a 429 is retried with backoff;
  - a response whose rows carry no affiliate id raises instead of reading $0;
  - events on/off gave identical totals on LoanDepot (no separate event rows yet).
- **Verified in production 2026-10-29:** both accounts resolve to `bhm_everflow_live` at $0 ("no conversions yet"); RHO is unchanged on Switchboard; both accounts are added to `PNL_ALL_ACCOUNTS_SCOPE_IDS`; the widened Meta sync is confirmed (DIN and RHO 3 ad sets synced 21:22 UTC, DIN's Oct-22 ad sets now local).
- **Not verified yet:** a real internal conversion. When the first Splitero/LoanDepot conversions land, confirm sub3 carries the ad set id and the figure reconciles to the Everflow portal (affiliates 232+125, offer).

## Speed (2026-10-30, Steve: "90 seconds is way too long")
- **Where the time went (measured on the server):** every page load pulled live from outside services. That was Switchboard Everflow (~15–18s for a month, sequential 7-day windows), Meta spend (~14–22s for RHO, ~23 pages of ad-set rows), and RedTrack and Meta lookups for macro recovery. All accounts repeated the Switchboard pull once per account, which took 88–130s.
- **Closed months are frozen everywhere,** including the single-month view (before, only the months table was). A month freezes 3+ days after it ends and changes only through Re-fetch (`POST /months/{month}/resync`), i.e. when Steve asks. Costs he enters still apply, read from the database.
- **Meta spend** now comes from one account-level row (matched the ad-set sum to the cent for September: $33,644.24).
- **Switchboard** windows are fetched 4 at a time with a 429 retry. Rows are cached for 5 min with one pull per key.
- **A background job (`pnl_cache_warm`, every 4 min)** refreshes the current month's rows, so a page read hits warm data.
- **Measured from a separate process (2026-10-30):**

  | View | Before | After |
  |---|---|---|
  | Closed month, single account or All | ~6–15s | 0.0s |
  | All accounts, current month, warm | 88–116s | ~1.4–2.2s |
  | Months table, All | 130s | ~16s cold |

- **Not measured:** an actual browser page load (no signed-in session).

## Changelog
- 2026-12-08 **Literal-macro leads credited to the BHM account too** (Steve: the Dec 1 Nada lead with literal `{{campaign.id}}` is still our Meta campaign). A BHM-Everflow row whose sub3 is still a literal `{{adset.id}}`/`{{campaign.id}}` after RedTrack recovery now counts on the owning account row (`_with_macro_credit`); `_bhm_everflow_unplaced_revenue` skips it so totals are unchanged. Off automatically if one offer id is mapped to two accounts. Blank sub3 is NOT credited (no Meta-click signal). **Closed-month caution (review):** a single-account Re-fetch of a BHM account for a month whose all-accounts extras are already frozen would count that month's campaign-id / macro revenue twice; re-fetch BHM months from the All accounts view (it rewrites both together). Only November is frozen with BHM accounts and it is consistent under the old rule (verified in `pnl_month_snapshots`); December closes under the new rule everywhere. Dec 1-8 Nada: 6 paid "Credit Approved" events x $160 = $960 (34 other rows are $0 funnel events; "conversions" counts those), 1 of the 6 had every macro unexpanded (Dec 1 23:13 UTC, facebook.com/iPhone, RedTrack click id present) and none since. *Unit-tested only.*
- 2026-12-08 **BHM Everflow accounts credit campaign-id revenue to their own row** (Steve/Joel: Home Equity looked "missing"). Nada's link puts the Meta *campaign* id in sub3 (Dec 1-8: 37 conv / $800; plus 3 / $160 with the literal `{{campaign.id}}`), so the account row read $0 (-$744) while the group was right. `_everflow_revenue_from_report(credit_campaign_ids=True)` now counts campaign ids owned by that account (BHM path + months table only; Switchboard stays ad-set-only), and `_bhm_everflow_unplaced_revenue` skips them when the row's offer is that account's own, so the all-accounts total is unchanged. `ALL_EXTRAS_RULE` not bumped: closed months keep their frozen split (Nada began 11/30). *Unit-tested only (new tests fail on old code); not yet verified in production.* Still open: THS Leafguard/Modernize has no revenue source (needs offer IDs + realm); Nada's link should pass `{{adset.id}}`.
- 2026-12-08 **BHM rows read the ad set from sub2 when sub3 is not one** (Joel: "sub2 carries adset now"; verified in offer 4641 Dec 1-8: sub2 = ad set id, sub3 = campaign id). `_adset_from_sub2` (in `_bhm_everflow_rows`, so account rows, months cache and the unplaced bucket all see it) moves sub2 into sub3 only when sub2 is one of our `facebook_adsets` and sub3 is not; quiz answers and foreign ids are untouched. Nada ad-set rows should now show revenue without a link change. *Unit-tested only; not yet verified in production.*
- 2026-11-29 **Daily close + 9am brief cover HELOC and Home Equity.**
  - `CLOSE_ACCOUNTS` now includes `act_375215180951288` and `act_994325837966073`.
  - `revenue_by_adset_day` reads BHM Everflow for those accounts: rows with a numeric sub3, Eastern days (the same rows and days as their P&L), and the same "$500+ spend with no revenue = unavailable" guard.
  - A revenue failure on an account that spent $0 that day no longer blanks the combined close. The account is left out, the total is marked partial, and the brief names the account. The health monitor doesn't alert on it.
  - The brief's per-account line skips accounts with no spend and no revenue.
  - Max CPL and proposals still cover the Switchboard accounts only.
  - *Unit-tested* (new tests fail on the old code).
- 2026-11-29 **Nada (4641) and Point (4670) mapped to Home Equity Investment** (`act_994325837966073`, with Splitero 4626), per Steve. P&L group renamed "LoanDepot / Nada / Point / Splitero". Revenue still filters to internal affiliates 232/125 (Nada already has Bright Offers traffic on affiliate 985, excluded). *Unit-tested*; first real Nada conversion still to be checked for sub3 = ad set.
- 2026-11-29 **HELOC reads LoanDepot's media-buy offer 4642** as well as 4566. Internal (affiliate 232) HELOC conversions land on 4642 ("Media Buy Only", created ~11/06); without it, HELOC's first conversion ($30.80, sub3 = ad set HEL-W2-G) was missing and the account showed $0. Nada = offer 4641 and Point = offer 4670 are not mapped yet: waiting on which Meta account(s) they run in. Also fixed 5 Max CPL warm tests left on the old 30-day cache key by the 11/19 7-day change. *Unit-tested.*
- 2026-11-18 Speed: the current month's Meta spend is pulled for all accounts in parallel and kept 5 min (was one
  account after another, ~2s of a ~2s warm load). The revenue warm job now starts 1 min after a deploy instead of 4
  (a P&L opened in that window waited ~7s, *measured*). Closed months, resync and daily close still pull spend live.
  *Verified in production*: all-accounts MTD /summary 0.28s, /months 0.32s once cached (were 1.8s / 2.0s).
- 2026-11-15 recurring monthly costs prorate partial months (review): a whole calendar month counts 1 and month-to-date counts 1 (the "This month" view still carries the full $3,000 retainer); any other partial month is prorated by days, so a custom Oct 30-Nov 2 range no longer charges two full retainers, and a cost ending this month is prorated. Real ledger effect: the $3,000 and $449 entries start 2026-07-01, so no month changes; the $79 entry dated 09-29..10-29 was charged in both Sep and Oct ($158), now $5.27 + $74.03. Costs recompute live, so Sep/Oct net moves by those amounts. *Unit-tested only.*
- 2026-11-14 One-pass month freeze (review N2): the first All-accounts load of a closed month (3+ days after month end, nothing frozen yet) computes every account and the Everflow extras together and freezes them together; macro recovery is pinned per request so account rows and extras place each click the same way. Months that already have any frozen figure are untouched (Jun-Oct 2026 unchanged). Residual: an account frozen on its own from the single-account view before the first All-accounts load keeps the old timing. *Unit-tested only; Nov 2026 is the first month it will freeze (Dec 4).*
- 2026-11-14 Re-fetch for All accounts is all-or-nothing (review S8): every account and the Everflow extras are fetched first; snapshots are written only if all came back complete, then the extras snapshot is frozen after the accounts. Before, an Everflow or later-account failure left the month half re-fetched. *Unit-tested only.*
- 2026-11-01 September re-fetched (`POST /months/2026-09/resync`, Steve's OK) after cross-check with Joel's Sheet: revenue $39,605 → $41,096, net $2,331 → $3,822 (frozen Sep predated the 10-26 `{{adset.id}}` rule). Sheet shows $41,066. *Verified in production.* Jul/Aug not re-fetched. Oct sheet vs /pnl: revenue $158,518 vs $158,041 (~$205 is excluded Fast Auto Quote outside traffic, ~$272 unexplained).
- 2026-10-30 speed: frozen closed months in /summary, account-level spend, parallel Switchboard windows, row cache + 4-min warm job.
- 2026-10-29 BHM Everflow revenue source for Splitero / LoanDepot.
- 2026-10-26 all-internal offers (GBC, FBQ) count every conversion; Meta ad→ad set lookup (cached, ≤30/call) fills ads missing from the local table for macro recovery.
- 2026-10-26 ad-set recovery for unexpanded-macro conversions via RedTrack ad id.
- 2026-10-26 unexpanded `{{adset.id}}` revenue now counted in the All-accounts total.
- 2026-10-26 scheduled Meta sync defaults to all Everflow-mapped accounts.
- 2026-10-25 closed months frozen (extras segment), per-scope rows, 3-day grace, resync surfaces incomplete extras.
- 2026-10-24 non-Meta-id revenue moved from "unknown" (added) to `network_revenue` (excluded, reported); UI line added.

## Second Switchboard account for auto insurance — 2026-11-04 (Steve)
- Auto Meta traffic got its own Switchboard affiliate account so it is separate from network revenue on the first. **From 2026-11-01** (`SWITCHBOARD_EVERFLOW_2_START`), `EverflowService` merges rows: the first account's `Fast Auto Quote(.org)` rows are ignored, the second account's rows are used (tagged `_realm: 2`; all of them count as ours, even with no Meta sub3). Before the cutover nothing changes. All callers (P&L, dashboard, auto-pause, intelligence) get this through the shared service.
- Env on the VPS: `SWITCHBOARD_EVERFLOW_2_API_KEY` (secret), optional `SWITCHBOARD_EVERFLOW_2_START`, `SWITCHBOARD_EVERFLOW_2_OFFERS` (default `Fast Auto Quote.org,Fast Auto Quote`). The auto accounts' entries in `SWITCHBOARD_EVERFLOW_ACCOUNT_OFFERS` must list the second account's offer name.
- *Unit-tested only* (`tests/test_everflow_second_account.py`). *Not verified live:* the second account had 0 conversions on 2026-11-04, so its offer name and field shape are unconfirmed. A second-account outage makes the whole Switchboard pull fail (P&L shows incomplete, including commercial).
- **Update 2026-11-11:** confirmed live. Since Nov 1 the second account has 8 Fast Auto Quote conversions ($69.95), none on the first; the P&L credits them to DIN Auto Insurance.

## By campaign — 2026-11-11 (Steve)
- All ad accounts view gets a "By campaign" table: Commercial Insurance (GBC / FBQ: RHO Commercial, RHO 4), Auto Insurance (Fast Auto Quote: DIN Auto, RHO 3), Trusted Home Service (Leafguard / Modernize: THS account), Home Equity (Splitero / LoanDepot). Config: `PNL_CAMPAIGNS` in `pnl.py`. Gross only; costs stay in Net Profit.
- Revenue not placed on an ad set (the all-accounts extras) is split per campaign through the offer → account mapping, and stored in the frozen extras snapshot as `unknown_by_campaign`. A month frozen before this change shows that part as "Not split by campaign" until it's backfilled or re-fetched. Lines always add up to the tiles.
- A campaign with no revenue source (THS today: Leafguard/Modernize revenue isn't in Switchboard or BHM Everflow) shows spend, revenue "Not connected", and no profit/ROAS.
- *Unit-tested* (`tests/unit/test_pnl_campaign_breakdown.py`); dry-run against live Nov/Oct data reconciled to the totals to the cent.

## Layout — 2026-11-11
Page reads as one statement: Revenue − Ad spend = Gross profit (− Monthly costs = Net profit on All accounts), Net emphasized. Footnotes (unattributed / not-counted revenue) sit under it as small text; data-incomplete stays a banner. Below: left column = By campaign then Month over month; right column (340px) = Monthly costs list + Revenue by event type. Columns flow independently so the shorter one never leaves a gap mid-page. Single-account view: month history full width. The "N ad sets have no revenue rows" warning was removed — it counted every ad set ever saved for the account, so it fired every month. *Verified in production* only as far as the post-deploy check below states.

## Missing data never produces a commission figure — 2026-11-12 (review S7, N1)
- If an account's Meta spend or its revenue fails to load, the commission (pct_of_profit) row shows **"Withheld: data incomplete"** instead of a dollar figure. It is left out of the costs total, and All-accounts net profit and margin show "--". Before this, the missing source counted as $0. That overstated profit (for example by about $34k if RHO spend failed) and computed the commission on it. *Unit-tested only.*
- The months table now waits the same 3 days after month end as `/summary` before it freezes a closed month. Previously it froze October on Nov 1, before late conversions landed. *Unit-tested only.*
- Month history colours gross and net profit each by its own sign. *Verified live 2026-11-12: July 2026 gross $2,347 green, net −$1,102 red.*
- 2026-12-01 (review P&L-commission) the withholding above now also covers a failed **Everflow** pull. That case returns revenue $0 with `data_incomplete` (not a missing number), so the All-accounts commission and net profit used to display; it now also withholds when the unknown-revenue segment is unavailable. *Unit-tested only* (3 new tests; 2 fail on the old code). Not reproduced against a real Everflow outage.
