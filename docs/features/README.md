# Ad Builder — Feature Log

One file per section of the app. Each says **what it does, what protects money, which endpoints it
uses, what is verified vs not, and what's still open** — so anyone (Joel, Golden, Dan, Akini, Codex,
Claude) can see what exists and why before changing it. Update the file in the same PR as the change.

| Section | File | Status |
|---|---|---|
| Campaign Performance (`/campaign-performance`) | [campaign-performance.md](campaign-performance.md) | Money-safety hardening shipped 2026-10-06/07; Pause/Resume live-click verification pending |
| Dashboard (`/`) — budget/scale/pause actions | [dashboard.md](dashboard.md) | Live-budget confirm shipped 2026-10-07; click-through verification pending |
| Auto-Pause Rules (`/auto-pause-rules`) | [auto-pause-rules.md](auto-pause-rules.md) | Backend enforcement hardened 2026-10-07 (unit-tested only); UI round 1 shipped, round 2 with Codex |
| Security guardrails (permissions, safe fetches, caps) | [security-guardrails.md](security-guardrails.md) | Shipped 2026-10-25 |
| Ops & monitoring (backups, watchers, weekly/monthly reviews) | [ops-monitoring.md](ops-monitoring.md) | Nightly backup + restore drill verified 2026-10-25 |
| Profit / Loss (`/pnl`) | [pnl.md](pnl.md) | Revenue rules recorded; non-Meta-id revenue excluded 2026-10-24 |
| Research (`/research`) | [research.md](research.md) | Audited 2026-10-07 (read-only); fixes not started |
| Approvals Queue (proposals on Campaign Performance) | [approvals-queue.md](approvals-queue.md) | Phase 1 backend 2026-11-02; shadow week; panel with Codex |
| Lead counting (cross-cutting: every Leads/CPL figure) | [lead-counting.md](lead-counting.md) | Double-count fixed 2026-11-06, verified in production (RHO 11-05: 184 leads; RedTrack 182, Everflow 190); auto-pause CPL change proposed, not shipped |
| Ad Launcher (Campaign → Ad Set → Drive picker → Review → Launch) | [ad-launcher.md](ad-launcher.md) | Live status gate shipped; browser-verified 2026-10-06 |

## How to add / update an entry
- **Buyer-visible change?** Add a plain-language entry to `frontend/src/lib/releaseNotes.js` in the same commit
  (shown once at login, on `/whats-new`, and with `hint: true` as a one-time note on that page for 21 days).
- Newest change first in the **Changelog**, with the commit hash.
- Mark each claim **Verified in production** (and how/when) or **Unit-tested only** or **Not verified**.
  "Code Claude/Codex said it built it" is not "it's working".
- List known gaps under **Open items** instead of leaving them in chat or commit messages.
- Money-affecting changes: note the guardrail, its threshold, and where it is enforced
  (UI vs server). Server-side is the one that counts.
