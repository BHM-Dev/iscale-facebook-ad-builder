# Security guardrails (permissions, outbound fetches, cost caps)

What the backend enforces today and where. Written 2026-10-25 after the full-app review; other findings from that review are tracked outside this repo.

## Who can change what (server-side — the UI is not the guard)
All routes require a logged-in, **active** user. Mutating routes additionally require a permission (admin holds all of them; today all 6 active users are admins):

| Area | Permission |
|---|---|
| Create/edit/delete auto-pause rules; `POST /facebook/push-to-meta`; CAPI sync; Meta budget/status/delete routes; **save naming presets (`PUT /naming-presets/{acct}`); create/delete launch packs (2026-12-01)** | `campaigns:write` |
| Delete templates (bulk), prompts, ad styles | `templates:delete`; create/edit prompts & styles → `templates:write` |
| Ad Copy Library sync/pin; Drive upload, sync-now, refresh-copy-metadata | `ads:write`; delete copy-library entries → `ads:delete` |
| Delete saved searches / brand scrapes / blacklist entries / a vertical's catalog (Research) | `ads:delete` (boards: creator or `ads:delete`) |
| `GET /generated-ads/test-kie` (spends kie.ai credits) | superuser |
| `POST /research/run-scheduled-searches` | superuser |

`push-to-meta` and `/upload-image` reject any `image_url` that isn't http(s) with a 400 (2026-12-01, review M5: a non-http value used to reach the SDK's local-file upload and read a file off the server's disk); the service refuses it too.
`push-to-meta` also normalises `status`: null/blank → `PAUSED`; anything but `ACTIVE`/`PAUSED` → 400.
**Scoped users** (limited to some ad accounts): `POST /ai-insights/query` now resolves/validates the account like the other routes.

## Outbound media fetches — `backend/app/services/safe_fetch.py`
Every place the server downloads a media URL goes through one hardened fetcher: crop-to-aspect (`/uploads/crop-to-aspect`), overlay logo, product-shot reference, Meta image/video upload helpers, and the remix source image.
- http(s) only, no embedded credentials, ports 80/443; refuses any host that resolves to a private, loopback, link-local (incl. the cloud metadata address), CGNAT, multicast or reserved address — including IPv4-mapped IPv6, NAT64, 6to4, Teredo and site-local forms.
- Redirects are followed **manually, max 3, every hop re-validated**; https→http downgrades refused; proxy environment variables ignored.
- Hard size cap and overall time budget while streaming; after connecting, the peer address is checked again (best-effort DNS-rebinding backstop).
- **strict mode** (URLs that arrive from the browser at crop / remix): approved hosts only — Meta CDN suffixes, our R2 public host, our API host. **public mode** (overlay logo, product shots, Meta upload helpers): any *public* host.
- Images are refused before decoding if they exceed a pixel budget (64 MP — covers 48–50 MP phone photos; 16 MP for logos) — blocks decompression bombs on the single worker. A failed/oversized video download no longer leaves a partial temp file.

## Cost caps
- `POST /generated-ads/generate-image`: variations 1–10, ≤6 sizes, **≤30 images per request** (the wizard's own maximums), ≤50 product shots. No per-user daily cap yet — real batch sizes are unknown and a wrong guess would block the buyers; add one once usage is measured.
- AI insights: question ≤1,500 characters, 30 questions / 10 min per user. Research Ask: 20 / 10 min per user. Research searches: `limit` ≤300 and the Meta call budget is checked first (see research.md).

## Verified vs not
- **Unit/route-tested** (`tests/test_permission_hardening.py`, `tests/test_safe_fetch.py`): every gated route 403s a read-only user and names the permission; holding it passes the gate; status validation; scoping; caps; SSRF cases (internal/metadata/redirect/IPv6/numeric hosts/size/time); temp-file cleanup. These were run against the **original** code to confirm they fail there (32 failures; the SSRF tests initially passed on old code and were rewritten to assert no connection is attempted).
- **Verified in production** after deploy: see the Changelog.
- **Not covered:** the DNS-rebinding window is only narrowed (best-effort peer check), not closed by IP pinning. The cloud metadata service answers from inside the app container (HTTP 401 — it wants a token), so the fetcher's block is the protection that matters; an iptables drop for that address from the Docker network would add a second layer (not done).

## Changelog
- 2026-12-01 review M5 + Security-1: non-http(s) `image_url` -> 400; `campaigns:write` on naming-preset PUT and launch-pack create/delete. *Unit-tested only* (19 image-url tests, 18 fail on the old code; 3 permission rows). **Not changed:** account scoping still fails open for a non-superuser with no `user_ad_accounts` rows (Security-2). One active admin is in that state in production, so flipping the default would lock them out; waiting on Steve.
- 2026-11-15 infra (review N12): the API container stops gracefully. uvicorn is exec'd under tini, gets 10s to drain requests, then running scheduler jobs get up to 25s; `stop_grace_period` is 40s. *Verified on the VPS:* the deploy sent SIGTERM and the container exited 0 in about 1s, where Docker used to SIGKILL it after 10s. On both hosts, plain http:// now 308-redirects to https; it was a 404 because of duplicated Traefik labels (*verified with curl*). Memory caps: api 2g, db 1g, web 256m (*live in docker stats*). On first load the app retries `/auth/me` for up to 40s while the API is restarting, instead of showing the login page (*not seen in a browser during a restart*).
- 2026-11-15 per-user AI limits (review N6): `/copy-generation/{generate,regenerate-field,remix-variations}` share 60 calls / 10 min per user; `/ad-remix/{deconstruct,reconstruct,reconstruct-from-url}` share another 60 / 10 min. 429 with a plain message. *Unit-tested only.*
- 2026-11-15 credential changes (review N3): `PUT /auth/me` needs `current_password` to change email or password; a superuser changing their OWN email/password in User Management needs it too; any credential change or deactivation deletes the user's refresh tokens (sessions end when the current 8h access token expires); new passwords need 12+ characters (existing shorter ones still log in). Startup role seeding now grants only permissions new to the system, so a permission an admin removes from a role stays removed (prod roles checked: all four already hold exactly their defined permissions). Scheduler `misfire_grace_time` 900s (was APScheduler's 1s). Backup script: in-container `pg_dump` timeout, alert falls back to a direct host-side Slack post when the API container can't send, a held lock now alerts. *Unit-tested only* for the auth changes (DB tests run in CI); backup fallback alert *verified on the VPS* with two TEST messages to Steve's DM; not seen in a browser.
- 2026-10-25 permission gates, `safe_fetch`, generation/AI caps, push-to-meta status validation (`73b379a`).
  **Verified in production right after deploy** (from inside the app container, no real data touched): a real R2 image fetches in strict and public mode with the pixel check passing; the connected-address backstop reads the real peer on a live connection; 18/18 attempts at internal targets refused (metadata address, localhost, 10.x, the Docker hostnames for the database / API / Traefik, userinfo trick); the deployed routes refuse a read-only user on 9 gated routes with 403, reject `status=DELETED` (400), 11 variations (422), 40 images in one request (422) and a 1,501-character AI question (422); and the real crop endpoint refused 4 internal URLs with **0** connection attempts. Not seen in a browser UI (no signed-in browser session was available).
  Also fixed in the same pass after review: a 40 MP image limit that would have refused 48–50 MP phone photos (now 64 MP); an existing video-upload test that mocked the old download call.
