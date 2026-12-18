# Creative Variables — Brief

**Status:** Draft for review, 2026-12-17. Prototype: `AdBuilder-Creative-Variables-Prototype.html` (sample data, clickable).
**Source:** Denis Kim, *The Art of Engineering Winning Meta Ads* (X article, Dec 10 2026) plus the Creative Studio strategy post and builder handoff (builtwithai.com, Dec 12 2026) that Jason Akatiff shared. Kim's results are self-reported; the Studio posts say they used no campaign data.
**Decision asked:** build this inside the Ad Builder as a new "By variable" view on Winners, in three phases. Phase 1 is read-only and needs no migration.

---

## 1. Executive summary

**Problem.** Winners ranks individual creatives and concepts by estimated profit. It can't answer the questions Kim says separate a $500K/day account from a lucky one: how much of our spend rides on one angle or one format, which winning angle we've only tried in one format, and which combinations we keep losing on. Joel and Abel decide what to make next from memory.

**Solution.** Treat every ad as a bundle of variables (angle, sub-angle, format, hook/message). Roll up spend, leads and estimated profit per variable. Show a gap grid (angle × format) with untested cells visible. Add one guided action, **Make Similar**, that changes exactly one variable and keeps a link to the original so the result is readable later.

**Economics.** No new spend path, no Meta writes, no revenue-path change. Phase 1 reuses `GET /winners` data (Meta insights, RedTrack, max-CPL rpl). Cost is one endpoint plus one UI view. The value is concentration risk made visible: in the sample, one angle (Cost) is 64% of tagged spend, and losing 30% of it is a gap we can name in dollars.

**What the real data says (queried read-only on prod, 2026-12-17).**

| Check | Result | Consequence |
|---|---|---|
| `facebook_ads` rows / distinct `creative_name` | 872 / 801 | Enough volume for rollups |
| Names with a `-IMG-` / `-VID-` tag | 752 (86%) | **Format** can be parsed for free |
| Names with a hook/body/CTA code (`-H#-B#-`) | 0 | Hook tests aren't in launched-ad names yet; don't rely on it |
| Ad sets matching `CODE-CODE \| ANGLE` | 221 of 1,094 (20%) | **Angle from ad set name is too sparse** to be the source |
| Concept token (e.g. `SmallBizCosts`, `RepoCosts`) | free text, angle and sub-angle fused | Angle/sub-angle can't be parsed; they need tags |

So: format is parseable, angle and sub-angle are not. Phase 1 must lean on a tagging step, assisted by AI suggestions that a human confirms.

**Answer to "inside or outside the Ad Builder?"** Inside for the tagging, rollup, gap grid and Make Similar, because the spend, leads, rpl and Relaunch plumbing are already here. Outside for the weekly "what should we make" judgment (Kim's upside/evidence/risk/cost scoring). That stays a human or Claude-assisted process until the tags have run for a few weeks.

---

## 2. Flow

```
Meta insights + RedTrack + rpl  (existing /winners data)
              │
              ▼
   concept_key (existing parser: concept_from_filename)
              │
     ┌────────┴─────────┐
     ▼                  ▼
 format (parsed     angle / sub-angle / hook
 from -IMG/-VID)    (tag table; AI suggests, human confirms)
     └────────┬─────────┘
              ▼
   Rollup by variable ──► concentration flag (>50% of tagged spend)
              │
              ▼
   Gap grid: angle × format ──► cell: untested / inconclusive / below target / profitable
              │
              ▼
   Make Similar (change ONE variable, parent link kept)
              │
              ▼
   Launch Ads (Campaign step, nothing sent to Meta until Joel/Abel launch)
```

---

## 3. Spec

### Ready for review: Phase 1 (read-only, no migration)

**3.1 Variable rollup.** New group-by "Variable" on Winners. Dimension selector: Angle, Sub-angle, Format.
Per row: concepts, spend, share of tagged spend, leads, CPL, est. profit (same formula as Winners: leads × rpl − spend), `enough_data` at the existing 10-lead floor.
Concentration: flag any row above 50% of tagged spend, with the dollar exposure ("lose 30% = $X per 14 days to replace").
Coverage banner: "Tagged: N% of spend." Untagged spend is its own row, never spread across tags.

**3.2 Gap grid.** Angle (rows) × Format (columns). Cell shows concepts tested, spend, est. profit, and one status:

| Status | Rule |
|---|---|
| Untested | 0 concepts |
| Inconclusive | under 10 leads in the cell |
| Below target | 10+ leads and est. profit ≤ 0 |
| Profitable | 10+ leads and est. profit > 0 |

An untested cell next to a profitable neighbor is the opportunity. Count **concepts, not ads or sizes** (three sizes of one design are one idea). Never label a winner automatically; show the numbers.

**3.3 Tag queue.** Untagged concepts listed by spend. Each shows AI-suggested angle/sub-angle (Gemini, the project's existing copy model, from concept name + headline + body). One click confirms; edits allowed. Nothing is written without a human confirm.

**3.4 Money rules.** Profit uses rpl from max-CPL entries exactly as Winners does. A concept whose ad set has no rpl is counted in spend/leads, excluded from est. profit, and marked partial. No ROAS-only ranking: Kim's own caveat is that ROAS or win rate alone doesn't show a creative's value.

### Phase 1b (needs one migration)

**3.5 Tag storage.** New table `creative_variable_tags`, keyed `(brand_id, concept_key)` because a concept spans sizes:
`id, brand_id, concept_key, angle, sub_angle, hook, icp NULL, creator NULL, source ('ai_suggested'|'human'), confirmed_by, confirmed_at, created_at, updated_at`.
`icp` and `creator` are reserved (always null in MVP) per the schema-reservation rule. Unique on `(brand_id, concept_key)`. Controlled vocabulary per brand so "Cost", "cost" and "Costs" don't fragment. Migration needs the `has_table()` guard and a single Alembic head.
Rejected alternative: `DriveAsset.soft_tags` (a String column, per-file, not per-concept, and not every launched ad has a Drive row).

### Phase 2 directional (not for review yet)

**3.6 Make Similar.** On a profitable concept, two actions: **New format** (keep message, change format) or **New message** (keep format, change message).
- All other fields locked and shown as locked; create is disabled until the candidate differs in the chosen variable.
- Server re-validates (one variable changed, parent exists and is visible to the user) so a direct API call can't break the rule.
- Reuses what exists: Remix drawer for new message, Quick Generate/BatchGenerate for new format. `GeneratedAd.source_ad_id` already stores provenance; add `vary_dimension` and a stable `parent_concept_key`.
- Result readout later: original vs child, changed variable, common date range, spend, leads, CPL, est. profit. "No results yet" for missing data; "No qualified leads" for observed zero; never divide by zero; no auto-winner.

**3.7 Test log and suggestions.** Save hypothesis/outcome per Make Similar pair, including inconclusive. Suggest up to three tests a week (upside, evidence, risk, cost). Only after Phase 1/1b data has run about a month.

**Not building:** Kim's "ascension rate", new-visitor share and launch-cohort durability (need reliable audience/dedup data we don't have), and anything that auto-launches or changes budgets.

---

## 4. Decision table

| Situation | Behavior |
|---|---|
| Concept untagged | Counted in totals and in the "Untagged" row; excluded from angle/format cells |
| Format missing from filename | Format = "Unknown"; offer manual pick in the tag queue |
| Concept under 10 leads | Greyed, "Inconclusive", never ranked as a winner or loser |
| One angle above 50% of tagged spend | Concentration flag with dollar exposure |
| No rpl for the ad set | Partial: spend and leads shown, profit blank |
| Make Similar, same value as original | Create disabled, reason shown |
| Tag source is AI suggestion | Shown dashed/"suggested"; counts only after human confirm |

---

## 5. Integration specs

- **Data:** extend `winners_service.py`; one new endpoint `GET /api/v1/winners/variables` (params as `/winners` plus `dimension`). Same 15-minute cache keyed by (account, range, dimension). Same account gating as `/winners`.
- **Parser:** keep `concept_from_filename` as the single server-side concept key; format parsed from the existing `-(IMG|VID)-(1x1|4x5|9x16)` suffix. Do not add a second filename parser.
- **AI suggestions:** reuse the Gemini path in `copy_generation.py`. If any Anthropic model is used instead, query `/v1/models` with the project key first.
- **session_id / revenue:** untouched. This is read-only analysis over existing joins (Meta ad id = RedTrack sub1). Make Similar launches go through the normal Launch Ads path, which already carries `sub1/sub2/sub3` macros.
- **No Slack.** No messages to `#media-buys` or the buyers (standing rules).

---

## 6. Tracking and analytics

Events (custom endpoint, GA4 not needed for an internal view): `variables_view_opened{dimension}`, `gap_cell_clicked{angle,format,status}`, `tag_suggestion_confirmed|edited|rejected`, `concentration_flag_shown`, `make_similar_started{mode}`, `make_similar_created{mode}`.
Success measures: tagged share of spend (target 80%+ within two weeks), % of Make Similar children that reach 10 leads, share of top-angle spend over time (should fall if we are building pillars).

---

## 7. Build priority

| Phase | Scope | Size | Migration |
|---|---|---|---|
| 1 | Variable rollup by Format only (parsed), concentration flag, coverage banner | ~1 day | No |
| 1b | Tag table, tag queue with AI suggestions, angle/sub-angle rollups, gap grid | ~2–3 days | Yes |
| 2 | Make Similar with locks and lineage, side-by-side readout | ~3 days | Likely (`vary_dimension`) |
| 3 | Test log, weekly suggestions | later | Maybe |

Phase 1 alone is weak (format only), so I would ship 1 and 1b together for Joel to judge. Touching `facebook_service.py` or Launch Ads trigger files in Phase 2 triggers the mandatory 2-agent review.

---

## 8. Open questions and dependencies

1. **Vocabulary.** **Decided (Steve, 2026-12-17): Joel owns the angle/sub-angle list.** Seed it from existing ad-set angle suffixes and Remix `CreativeAngle` rows; Joel edits.
2. **Which accounts.** **Decided (Steve): apply to all accounts and verticals** (commercial, auto, gutters, Nada, others), not just RHO Commercial. Vocabulary is per brand/vertical.
2a. **Tag source (ask Joel).** Can Joel add an Angle and Sub-angle line to the copy handoff files he already writes for Drive? That would tag concepts with no new work; Abel confirms at launch. Fallback: AI suggestions confirmed in the tag queue.
3. **Hook tests.** Joel's `AUTO-20V-H#-B#-C#` video tests are in Drive but not in launched-ad names. Do they become a `hook` tag source once launched?
4. **Cost ceiling and evidence minimum per offer (ask Joel and Abel).** The Builder Handoff says to set, before launch and per offer from historical economics: a cost ceiling per qualified lead, the minimum evidence required, the evaluation window, and how long buyer revenue takes to arrive. It deliberately gives no numbers ("Kim's dollar milestones reflect his accounts") and leaves them to the performance owner. We already have max CPL and rpl per ad set; the open items are the evidence minimum (our 10-lead floor is a placeholder) and the evaluation window per vertical.
5. **Joel/Abel adoption.** Per the standing rule, no feature announcement; the view lives inside Winners where they already work. Ask whether they would look at the gap grid at all, and how they decide what to make next today.
5a. **GetHookd.** It is Joel's competitor-research tool (saved ads and boards named after our verticals), reference-only via the Research bridge. It says nothing about how he iterates his own winners, so that question stays open for the call.
6. **Replay safety.** The handoff flags that its importer double-counts on replay. Our `/winners` path reads Meta/RedTrack live, so it doesn't share that risk; a persisted test log (Phase 3) would need the same check.

## 9. What was and wasn't verified

- Verified: article and both builtwithai posts read in full; prod counts above are a read-only query run 2026-12-17; existing `/winners`, `concept_from_filename`, `GeneratedAd.source_ad_id`, `DriveAsset.soft_tags` read in code.
- Not verified: how well AI suggestions tag real concepts (needs a trial on ~50 concepts before Phase 1b is committed); how Joel and Abel would actually use the grid. Prototype numbers are illustrative, not account data.
