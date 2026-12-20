# Campaign Performance (`/campaign-performance`)

Joel's home base: live Meta insights + RedTrack conversions per ad set, brand assignment, remix
drawer, budget edits, pause/resume, auto-pause rules. Code: `frontend/src/pages/CampaignPerformance.jsx`;
API: `backend/app/api/v1/{facebook,auto_pause}.py`; Meta calls: `backend/app/services/facebook_service.py`.

## What's on the page (data freshness matters)
- **Structure data** (ad set/campaign status, budgets, CBO flag) comes from the **local DB**, refreshed
  only by the **Sync** button. **Spend / leads / CPL / ROAS are live** (Meta Insights + RedTrack).
- **Sync badge** next to Sync: "Synced N min ago" (green ≤ 30 min, amber after) from `synced_at` on
  `facebook_adsets`/`facebook_campaigns`. Shows the oldest refreshable row; "· N not refreshed" = rows Sync
  can't reach (legacy, deleted in Meta, another account). Hover for explanation.
- Ad rows (expand an ad set) show real delivery status from one account-level Meta read.

## Layout (2026-11-07)
- One-line **close strip** (`DailyCloseCard variant="strip"`); Details opens the full card in a drawer.
- Tabs: **Ad sets** / **Creative Compass** / **Intelligence** (`?tab=`).
- Sticky toolbar: **goal line** (spending · under / over / no Max CPL, each with its spend; a chip click filters),
  search, Filters popover (status, niche, metric, Rotation queue / Needs attention / Top performers presets),
  sort (incl. "Over Max CPL first"), Group-by-campaign toggle, Proposals button. Active filters show as
  removable chips; the old dashboard deep-link banner is gone. Removing a chip never resets the date range.
- Goal-line rule: 0 leads counts as **over** once spend ≥ one Max CPL. This is a display rule only; it does
  not change auto-pause triggers.
- **Proposals rail** docks beside the table only at viewport ≥ 1800px. Below that it is an overlay and the
  button turns solid "Review proposals (n)". The Brand column hides while the rail is docked.
- Sticky ad-set name column (truncated at 280px, full name on hover) and sticky Actions column, so
  Iterate/Pause stay on screen at 1440px.
- *Verified in production data* (local frontend → prod API, 2026-11-07): goal-line counts matched an
  independent API recompute (117 / 51 / 66 / 0, last 7d RHO Commercial); deep links and the nav badge
  were re-tested after review fixes. *Not verified:* true phone width (Chrome min 606px).

## Money safeguards (all enforced server-side unless noted)
| Action | Guard |
|---|---|
| **Edit ad set / campaign daily budget** | Server re-reads the **live** budget from Meta first (fails closed on throttle/timeout — never a blind write). Rejects lifetime-budget ad sets and CBO-child ad sets with a clear message. **>3× up or <⅓ of live** → 409 until the UI's second red "Yes, apply N× change" confirm. **Hard ceiling $5,000/day** (`MAX_DAILY_BUDGET_CENTS`, env; changing it needs `docker compose up -d`, not `restart`). UI confirm shows live "from $X" (amber "last synced" if the live read failed) and the % change. |
| **Pause / Resume ad set** | Both confirm. Target status comes from the dialog the user saw (never re-derived). Only ACTIVE⇄PAUSED; ARCHIVED/other shows a disabled status label. Resume warns when the parent campaign is paused. |
| **Pause / Resume ad** | Real status from Meta (no more "everything is ACTIVE"). Resume confirms. Configured `status` drives the button; ads on-but-parent-paused are dimmed with an explanation; archived ads disabled. |
| **Auto-pause rules** | Modal: no preselected ad set, per-metric defaults reset on metric change, 2-step confirm naming the ad set and action. Server bounds: threshold > 0 and ≤ cap (CPL/CPA 10000, CTR 100, ROAS 20); pause/decrease need min spend ≥ $1; re-arming re-validates. A rule only auto-disables when a direct read confirms its ad set is DELETED/ARCHIVED (a lost-permission 100/33 alone never disarms rules); disable alerts Slack. |
| **Remove ad set from app** | Local-only (does not touch Meta); account-scoped; needs `campaigns:write`. |
| Pause/resume, budget, delete, sync/cleanup routes | Require `campaigns:write` (admin/manager/superuser). All current users are admins. |
| Meta errors | Throttle (4/17/32/341/613/80000-80014) → 429; transient/none → 502; token (190/102) → 502 (not 401, which would log the user out); permission (10/200-299) → 403; else 400 with Meta's message. |

## Endpoints worth knowing
`GET /facebook/campaigns/{id}`, `GET /facebook/adsets/{id}` (cheap single-object status+budget reads) ·
`PATCH /facebook/adsets/{id}/budget`, `/campaigns/{id}/budget` · `PATCH /facebook/{adsets,ads}/{id}/status` ·
`GET /auto-pause/ads-bulk?include_status=true` (ad insights + status; 60s cache, whole pagination inside a 55s budget,
500-row pages) · `POST /facebook/sync` (refreshes every duplicate local row per Meta id).

## Verified vs not
- **Verified in production (2026-10-07, browser + API):** sync badge; archived ad set shows disabled label; budget
  confirm shows live "from $60 … +900%" (cancelled, not saved); rule modal defaults/validation/metric reset;
  ad rows load with real status; `ads-bulk` 7d 30.5s→8.4s, 30d 58s→9.8s, repeat 0.1s.
- **Verified live, server-side large-change guard (2026-10-07):** a 10× budget request ($50 → $500) on a paused ad set
  (RHO v1 | ABO | Trucking- dont use, paused under a paused campaign) returned **409 `LARGE_BUDGET_CHANGE`**
  (`current_cents` 5000, `requested_cents` 50000, ratio 10) and the budget stayed $50 — nothing was written.
- **Unit-tested only:** the $5,000 ceiling; rule validation; Meta error mapping; ads insights pagination/fallback.
- **Verified live 2026-12-01 (route level, from the prod API container, real Meta):** ad set Resume then Pause on a paused ad set under a paused campaign (RHO 4 | WINNERS TEST), and ad Resume then Pause on a PAUSED test ad inside it. Each step was read back from Meta and (ad set) the local DB: Meta status flipped, the ad set showed `CAMPAIGN_PAUSED` effective status while "ACTIVE" (parent paused, so nothing could deliver), the local row followed, `status: DELETED` returned 400, and everything ended PAUSED. **Meta limits writes to one per 30 s per object (error #613):** a second write inside that window returns the app's 429 "Meta is rate-limiting requests, nothing was changed", so a quick Pause-then-Resume fails once. One odd read-back in a first run was not reproduced on a spaced re-run.
- **Not verified:** the UI click path (confirm dialogs, how a 429 shows in the toast), the Dashboard one-click Pause, and whether Sync clears a local status override.

## Open items
- Pause/Resume UI click-through and Sync-vs-local-status check (route level verified 2026-12-01; waiting on Joel/Abel to confirm it is ready to use).
- CBO→ABO campaign switch very likely fails on Meta — needs a throwaway-campaign test before relying on it.
- Rule thresholds are integers (ROAS 1.5 / CTR 0.5 impossible) — needs a DB migration.
- Dashboard budget edits show a clear message on a large change but have no second-confirm dialog yet.
- Status overrides (local optimistic state) are not cleared by Sync.

## Changelog (newest first)
- 2026-12-20 Winners usability pass on the awareness tag (walked it live): (1) legacy names with no concept word (`SNOW-LAND-01-1x1.jpg`, `JT1-REST-01-1x1.jpg`) all parsed to the concept "1x1", pooling 21 unrelated creatives ($2,237, 24% of 7-day spend) into one Concept row, so one tag would have labelled all of them. Winners now keys those by file name minus extension and size (`winner_concept`); this also fixes the Concept view. (2) The Awareness dropdown shows only on rows that cleared the lead floor or already have a tag (was 156 dropdowns for 9 winners). (3) The column header explains the five levels. (4) Queue tags now log `winners_awareness_tagged` (source `queue`) like the table does. Path to tag: sidebar Campaign Performance > Winning ads tab (2 clicks) then 2 clicks per concept in the table; queue is Variable > Awareness level. *Unit-tested; not deployed.*
- 2026-12-20 Winners: awareness level as a human-set tag (Joel named awareness level, avatar, pain point, reading level and market language as the variables he iterates on; this is the first). New table `creative_awareness_tags` (migration `g8b9c0d1e2f3`), keyed by (ad account, casefolded concept) so every size/version of a concept shares one tag. Five levels (Schwartz: unaware, problem, solution, product, most aware). Set in an Awareness column on the Creative and Concept views, or from a "Tag these concepts" queue (untagged concepts, biggest spend first) under Variable → Awareness level. `GET /winners/variables?dimension=awareness` rolls up the same creative-grain rows and cache as format; untagged spend is its own bucket and never spread across levels; levels display in awareness order, not spend order. `PUT /winners/awareness` sets or clears (account-scoped like the rest of Winners). Nothing is inferred or AI-suggested yet. Not built: avatar, pain point, reading level, market language (need Joel's value lists); per-niche rollups. *Unit-tested (rollup, endpoint set/update/clear/validate on SQLite) and frontend-tested; not run against Postgres or in a browser; not deployed.*
- 2026-12-18 Winners "Iterate" now sends the same placement params Campaign Performance does (ad name, ad set name, campaign id, ad set id of the top-spend ad), so Batch Generate's push step preselects the winner's campaign and clones its ad set (default stays "Create new"; "Use existing" is one click). Before this it sent only the ad id and the buyer re-picked everything. Rows gain `top_ad_name`, `top_adset_id`, `top_adset_name`, `top_campaign_id`. Review fixes: `BatchPushModal` no longer falls back to the campaign's first ad set as clone source when the winner's ad set isn't found (affects every Iterate entry point; the buyer must now choose), and Winners only sends placement when the viewed account is the one the push step will load. *Unit-tested (backend row fields); not run in a browser; not deployed.*
- 2026-12-18 Winners "Relaunch" now preselects the winner's campaign (Joel/Steve feedback: the launcher made the buyer re-pick a campaign the ad already ran in). `/winners` rows carry `campaign_id`/`campaign_name` only when every ad in the row ran in one campaign (a concept/headline row spanning campaigns, or any ad with no local record, gets none); the handoff passes them; the launcher seeds the last-used campaign for that account, waits for the Campaign step to select it, then lands on the Ad Set step. Ad set is still picked by the buyer, and a row with no single known campaign still asks for it, and the Campaign step is told to skip its last-used restore in that case. *Unit-tested (backend row field); frontend flow not run in a browser; not deployed.*
- 2026-12-17 Winners "Variable" group-by, Phase 1 of the Creative Variables brief (`docs/briefs/AdBuilder-Creative-Variables-Brief.md`): `GET /winners/variables?dimension=format` rolls the creative-grain rows (same 15-min cache as `/winners`) up by Image / Video, with spend share, leads, CPL, est. profit (never invented: no revenue per lead means no profit, partial marked), a >50% concentration warning with the dollar exposure of a 30% drop, and a coverage line. Format comes from the `-IMG-`/`-VID-` tag, else the file extension; names with neither are an "unknown" bucket, never spread across formats. Profit is hidden without `pnl:read`. Read-only: no Meta writes, no migration, no revenue-path change. Angle/sub-angle (needs the tag table) are Phase 1b. *Unit-tested (13 backend, 8 frontend). Review fixes: partial estimates now say how much spend they exclude (Image leaves out $559 of its $9,067), profit per $1 column, neutral concentration wording. Checked on real RHO data 2026-12-17 (last 14d): 154 creatives, rows reconcile to the cent with the `/winners` total ($11,133), format known for 98.5% of spend (Image 83% / Video 17%, so the concentration flag fires). Not yet seen in a browser against production; not deployed.*
- 2026-12-01 push-to-meta (Build New Ad, one-click push) can no longer create a second ad: a retry while the first call is
  still running gets 409 and the live attempt's row is never deleted; an attempt that was taken over can't reach Meta's
  create_ad; a NEW request_id with identical content is blocked by an unresolved launch (reopening the modal used to
  bypass the guard). A blocked retry first asks Meta whether the ad exists and replays it if so; after 10 min with no ad it
  releases the guard. Meta codes 1/2, 5xx and timeouts after the write started now return 502 ("unknown", guard kept)
  instead of 400; clear rejections (e.g. code 100) return 400 and free the retry. Modal has a synchronous double-click
  lock. Throttle codes (4, 17, 32, 341, 613, 80000-80014) and `is_transient` errors count as ambiguous. A reconcile-completed launch
  writes its GeneratedAd row and frees/links the research-test claim. Two first-calls for the same ad are serialised by a
  Postgres advisory lock. Migration adds 5 columns to meta_launch_requests. *Unit-tested only* (22 tests; 11 of the first 15
  fail on the old handler); *not verified* against live Meta. Residual gaps: a `preparing` attempt that runs past 10 min is
  assumed dead (no bounded SDK timeouts); `started` rows from before this change have no ad set id and can't self-reconcile.
- 2026-11-30 HELOC (`act_375215180951288`) and Home Equity (`act_994325837966073`) rows show **Everflow revenue**:
  ROAS, Profit and the Visible total come from BHM's own Everflow (sub3 = ad set id, internal affiliates, Eastern
  days), via the same `revenue_by_adset_day` the P&L and the daily close use, so they reconcile. RedTrack doesn't
  track these offers, so the rows were blank before. The ROAS cell is tagged **EF** instead of RT. Needs `pnl:read`
  (billable revenue); if Everflow can't be read the rows stay `--`, never $0. Commercial / RHO 4 still read RedTrack.
  **Verified in production** (`1846443`, this month): HELOC $289.35 spend / $30.80 revenue, matching the P&L to the
  cent; Home Equity $79.25 spend / $0 revenue (Nada's first spend, no conversion yet).
- 2026-11-30 Layout walk on the live app (the Phase 1 keep/remove pass). Changes: the list opens on **Active or spent**
  (actively delivering, or spent in the date range, so a just-launched $0 ad set still shows) (RHO Commercial showed 214 campaigns / 718 ad sets, nearly all paused with no spend); the
  chip removes it, an empty range offers "Show all ad sets", search still finds every ad set, and proposal jumps /
  `adsetId` / `niche` links open on All. The Visible total budget counts **active delivery only** ("Active daily";
  it summed paused budgets to $23,635/day on a paused account). The **Brand column is removed**: 2 of 1,013 ad sets
  ever had a brand (last April), and at 1440px it pushed Profit under the sticky Actions column; the Remix drawer
  still reads an existing brand. The close strip says **All accounts** (it is the combined close whatever account is
  selected) and the Details footnote says Everflow, not Switchboard. Escape closes the Filters popover. Kept as
  built: tabs, toolbar chips, Max CPL goal line, proposals rail, Total row, effective status. Found, not changed:
  HELOC / Home Equity rows show no ROAS or profit because rows read RedTrack only (P&L and the close use
  Everflow). Phone width not checked (the Chrome window would not resize below laptop width). **Verified in production**
  (`4c87919`): RHO Commercial last 7 days lists 8 ad sets (was 718), Profit visible at 1440px, budget total `--`
  with nothing active, search for a paused $0 ad set finds it with the chip marked off.
- 2026-11-19 Max CPL prices revenue per lead over the **last 7 complete days**, not 30 (Steve). Switchboard lead
  values fell mid-November after a buyer change (RHO revenue per lead $40.90 on Nov 1-10, $35.81 on Nov 11-17,
  $32.03 on Nov 18), and the 30-day window still priced Max CPL off early-month values. Niches under 40 leads in
  the window use the account average (unchanged rule, so more niches now show "acct avg"). The response carries
  `window.days`; the cell tooltip reads it. **Verified in production** (`6c42594`): window Nov 12-18, 7 days; account
  RPL $35.03 -> Max CPL $26.94 at 1.3x; Car Rental $29.15, Limo $29.43, Auto Dealers $22.24, Trucking $22.85 (niche);
  Cargo Vans and Painting under 40 leads -> account average.
- 2026-11-18 Max CPL skips accounts with no Switchboard offer mapping before its 30-day Meta pull, and the warm job
  no longer warms them (act_708427975139366 and act_831886575104941 failed every 10 min, each after a wasted Meta
  pull). *Verified in production*: first warm run after deploy (16:09 UTC) covered only the 3 mapped accounts.
- 2026-11-18 Max CPL warm starts 1 min after boot instead of 5, so the column isn't cold for the first 5 min
  after each deploy. *Verified in production*: 65ms at boot+86s (was 12.4s).
- 2026-11-18 Date range fixes (verified bug in production): the first load used 'today' whatever the picker
  showed, so a saved "Yesterday" displayed today's numbers; the first date change after a cold load was swallowed
  (picker moved, numbers didn't); a reload on a blank "Custom Range" or an unknown ?preset= now opens on Today.
  Max CPL warm also covers every account with live ad sets (from the DB, survives deploys; ~13s first visit after
  a deploy before). *Unit-tested only*.
- 2026-11-18 Max CPL: "No leads or revenue in the window" is cached 30 min instead of 2 (it re-ran a ~9s pull on
  nearly every load), and the 10-min warm job now also covers any account opened in the last 24h, not just the two
  main ones. Everflow failures still retry after 2 min. *Unit-tested only*.
- 2026-11-15 speed: proposal_viewed events go out in one `POST /proposals/events/batch` (cap 100) instead of one request per proposal. The page made 15 API calls on load, down from 30 (*measured in production*). The Max CPL cache (1h, in memory) is warmed in the background: a job checks every 10 min and pulls when the cached result is missing, failed, or over 30 min old. A failed pull never replaces a still-valid good result. Its first run hit a transient Meta error (code 2), which is why it retries on that schedule. Before this, the first load after every deploy waited about 11s on a cold 30-day pull (*measured*). push-to-meta now resolves the campaign id from the local DB first, then Meta, and never raises, so a throttled lookup no longer drops the GeneratedAd attribution row; if both fail the campaign is left blank (*unit-tested only*).
- 2026-11-11 Morning brief: 09:00 ET Slack DM to Steve only (yesterday's close, MTD pace, top 3 open budget raises by 7-day profit with Ads Manager links, pause count, live data problems). Read-only. Joel doesn't open Campaign Performance, so its decisions go to Steve.
- 2026-11-10 Proposal outcomes: daily 08:05 PT job fills `outcome_3d` (spend/leads/revenue/profit over the 3 days after `as_of`, measured one day after the window closes, plus the buyer's decision). Health monitor: every 30 min, DMs Steve when Max CPL, the proposal evaluator's revenue read, or yesterday's daily close (after 07:30 PT) has been failing for over an hour, and again on recovery. *Dry-run on prod: 76 outcomes; no current problems.*
- 2026-11-10 Proposals: budget raises are now visible to and approvable by Joel and Abel (`PROPOSALS_PUBLIC_ACTIONS`, default `budget_increase`; set it to empty to hide again). Pause proposals and the shadow report stay with shadow viewers. The "first spend in 7+ days, no revenue yet" pause trigger is disabled: in the Nov 2-10 shadow week those 19 ad sets made +$430 over the next 3 days. Do not add `pause` to the public list without re-checking that data.
- 2026-11-10 Winning ads tab (`GET /winners`): creatives ranked by est. profit = leads × niche revenue-per-lead − spend (ads with no rpl excluded, row marked partial), 10-lead floor, Creative/Concept/Headline grouping, RedTrack revenue secondary. Relaunch opens Launch Ads at the Campaign step (never the last-used ad set) with the Drive file preselected; multi-niche concept rows can't relaunch as a group. *Verified on prod data (scratch run): 35/563 creatives ranked over 14d, est. profit reconciled by hand; 26/35 relaunchable, the rest are no longer in Drive.*
- 2026-11-07 Layout pass: close strip, tabs, sticky toolbar + chips, Max CPL goal line, proposals rail, total row, effective status, group-by toggle (Codex build; Claude review fixes for deep-link state, rail width, RT-missing profit).
- 2026-10-07 live-verified the 409 large-change guard on a paused ad set (see Verified).
- 2026-10-07 `merge_duplicate_rows.py` run in prod: merged 14 legacy duplicate campaign/ad-set row pairs, removed
  CLAUDE TEST leftovers (local DB only; backup `/home/ubuntu/backups/pre-dedupe-20261007-172535.sql` on the VPS).
- 2026-10-07 ad status read now **unfiltered** (verified: filter hid 848 of 1,302 ads — parent-paused ones).
- 2026-10-07 `dbf2610` sync badge colours by refreshable rows; `ae3f32d` ads-bulk perf + sync refreshes duplicate rows.
- 2026-10-07 `9916460` last-synced badge (+ `synced_at` migration `d6e8f0a2b4c6`), real ad status, Resume confirm.
- 2026-10-07 `d286cc0` rule validation/2-step modal, `campaigns:write` on status/delete, Meta error mapping.
- 2026-10-07 `8106e24` live budget pre-read + large-change guard, ad set Pause/Resume fixes, sync refreshes budgets.
- Audit that drove all of this: [`CampaignPerformance-MoneySafety-Audit.md`](../../CampaignPerformance-MoneySafety-Audit.md).
## Max CPL and daily close (2026-11-05)

- **Max CPL column:** niche from the campaign name (`services/niche_resolver.py`), then 30 complete PT days
  (ending yesterday) of Switchboard revenue ÷ Meta leads ÷ 1.30. Niches under 40 leads, or with no attributed
  revenue, use the account figure and say "acct avg". Cached 1 h per account; failures cached 2 min and shown
  as "—", never $0. Endpoint `GET /api/v1/insights/max-cpl`. *Unit-tested only.*
- **Leads are counted with `proposal_service.count_leads`**, which prefers Meta's `lead` action. Meta also
  returns `offsite_conversion.fb_pixel_lead` with the same value (RHO 2026-11-04: 167 real leads, 334 if
  summed). *Verified in production* against Meta for that day. Since 2026-11-06 every Leads figure in the app
  uses it (`meta_actions.count_leads`). Before that, the Leads column was 2× and the totals-row CPL was about
  half the real value. See [lead-counting.md](lead-counting.md).
- **Daily close card:** the scheduler writes versions of yesterday's PT close at 00:15–06:15 PT
  (`daily_close_versions`). Topline uses the P&L page's own spend and revenue functions. The card shows the
  newest *available* version; an Everflow failure never replaces a good read, and unavailable month-to-date or
  last-month revenue shows "—", not $0. Movers are colour only. The endpoint never computes a close; before
  the first run it says so. Copy for Slack matches Joel's format. *Unit-tested only.*
- **Not verified yet:** parity with the P&L page to the cent, the first scheduled run, Max CPL spot checks.
