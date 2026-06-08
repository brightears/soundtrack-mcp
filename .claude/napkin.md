# Soundtrack MCP — Napkin

Curated runbook for this repo. Keep terse; prune aggressively.

## Build / deploy
- `npm run build` (strict tsc) → `dist/`. Must pass before commit.
- GitHub `brightears/soundtrack-mcp` auto-deploys to Render (srv-d69dvu8gjchc73chumg0, oregon). After a deploy, live MCP sessions reset — start a new chat to reconnect.
- Local test: create `.env` with `SOUNDTRACK_API_TOKEN` (gitignored), then `npm run inspect` (MCP inspector) or `/test-mcp`. `api-tester` agent runs ad-hoc GraphQL against live.

## Architecture
- `src/client.ts` — hardened GraphQL: AbortController timeout, retry/backoff (429/5xx/network), `Semaphore(3)` concurrency, rate-limit pacing, `errorPolicy`, `paginateConnection`. One shared SYB API token (Basic auth).
- `src/queries.ts` — all GraphQL strings.
- `src/tools.ts` — every tool registered via the `tool()` wrapper = error handling + operator-role gating (`OPERATOR_ONLY` / `if (isOperator)`) + automatic scope (keyed on `account_id`/`location_id`/`sound_zone_id(s)`). Playlist-splice helpers live at module scope.
- `src/http.ts` — when `OPERATOR_TOKEN` is set, bare `/mcp`, `/operator/mcp`, and bare `/api` are **operator-only** (token via `X-Operator-Token` header or `?operator_token=` query); unscoped non-operator requests are denied (no all-accounts fallback). `/c/<ids>/mcp` (and `/c/<ids>/api`) = scoped customer, no token. `SCOPE_ALIASES` maps short names → account IDs. Self-host (no `OPERATOR_TOKEN`) = everything operator.
- `src/api.ts` — REST mirror for ChatGPT Actions.

## SYB GraphQL gotchas (verified via introspection + Nina's scripts)
- **Playlist tracks** = `spliceManualPlaylist(SplicePlaylistInput{id,snapshot,start,length,trackIds})`. `snapshot` **stales after every edit** → re-read `PLAYLIST_STATE` before each ≤100-ID batch. Append: start=len,length=0. Remove: length>0,trackIds=[]. (`appendPlaylistTracks`/`replacePlaylistTracks` handle this.) PLAYLIST_STATE reads ≤500 tracks.
- `createSchedule.presentAs = "schedule"` (NOT "daily"). Slots: one BYDAY per rrule, `start` HHMMSS, `duration` ms.
- `addToMusicLibrary`/`removeFromMusicLibrary` → select `__typename` only (no `musicLibrary` field on the payload).
- Address optional on `accountRegister`/`locationCreate`. `AddressCreateInput` requires addressLine1+city+country; postalCode optional.
- `setVolume` uses `Volume!` scalar (0-16). No "get volume" query.
- `blockTrack` reasons enum: `bad_context|dislike|explicit|other|playback`. `unblockTrack{parent,source}`.
- Artist tracks: `artist(id){tracks(first,after){...}}`. Track has `name`+`title`, `version`, `durationMs`, `album.title`. Album has both `title` and `name`.
- Relay pagination everywhere (`first`/`after`, `pageInfo{hasNextPage,endCursor}`).
- `me` uses `...on PublicAPIClient` for API-token auth.
- `accountUpdate(input:{id,settings:AccountSettingsInput})` + `soundZoneUpdateSettings(input:{soundZones:[ID!],settings:SoundZoneSettingsInput})` = lockdown/zone config.

## Policy (hard rules)
- NEVER expose or call `subscriptionActivate` — the only billing trigger. It is permanently unregistered.
- Operator-only: register/onboard, account/zone settings lockdown, user-role mgmt, subscription_cancel, location/zone delete. Scoped customers get the full self-service surface (playback, playlists, schedules, assign, library, search, pairing).

## Rate limits
- Token bucket 3600, recovers +50/s. Headers `x-ratelimiting-cost`, `x-ratelimiting-tokens-available`. client.ts paces when the budget is low; ~0.2s between rapid mutations.
