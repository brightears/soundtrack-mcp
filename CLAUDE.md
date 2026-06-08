# Soundtrack MCP Server

## Project Overview
MCP server connecting Soundtrack Your Brand's GraphQL API to Claude and ChatGPT. Natural language control of music playback across 900+ business locations managed by bmasia.

## Status: Live on Claude Desktop + Claude.ai + Render

## Deployments
- **Claude Desktop**: stdio transport via `~/Library/Application Support/Claude/claude_desktop_config.json`
- **Claude.ai**: MCP Connector with OAuth at `https://soundtrack-mcp.onrender.com/mcp`
- **ChatGPT**: MCP Connector (same URL, needs Developer mode setup)
- **REST API**: `https://soundtrack-mcp.onrender.com/api/*`, OpenAPI spec at `/openapi.json`
- **GitHub**: https://github.com/brightears/soundtrack-mcp (public, auto-deploys to Render)
- **Render**: srv-d69dvu8gjchc73chumg0 (paid plan, oregon)

## Architecture
- **Language**: TypeScript (strict mode, ES modules)
- **SDK**: `@modelcontextprotocol/sdk` v1.26 + Zod v4 + Express
- **Transports**: stdio (`src/index.ts`) + HTTP (`src/http.ts`)
- **API**: Soundtrack Your Brand GraphQL at `https://api.soundtrackyourbrand.com/v2`
- **Auth**: Basic Authentication with base64-encoded API token (Soundtrack API)
- **OAuth**: Auto-approving OAuth 2.1 provider for Claude.ai/ChatGPT Connectors (`src/auth.ts`)

## Key Files
- `src/tools.ts` - All 26 tool registrations (shared between transports)
- `src/client.ts` - GraphQL client, auth, scoped account IDs helper
- `src/queries.ts` - All GraphQL query/mutation strings
- `src/index.ts` - stdio entry point (Claude Desktop)
- `src/http.ts` - HTTP entry point (Render / Claude.ai / ChatGPT), serves MCP + REST + OpenAPI + OAuth
- `src/auth.ts` - OAuth 2.1 provider (auto-approving, in-memory tokens, DCR support)
- `src/api.ts` - REST API router for ChatGPT Actions (Express)
- `.env` - API credentials for local dev (NEVER commit)

## Tools

Tools are registered in `src/tools.ts` via a single `tool()` wrapper that adds
(1) graceful error handling, (2) operator-role gating, and (3) automatic scope
enforcement for scoped/customer connections (keyed on `account_id` /
`location_id` / `sound_zone_id(s)` arg names).

### Discovery
`list_accounts`, `search_account`, `list_locations`, `list_sound_zones`, `get_account_overview`

### Playback control
`get_now_playing`, `set_volume` (0-16, `Volume!` scalar), `skip_track`, `play`, `pause`

### Music discovery
`search_music` (playlist/track/artist/album), `browse_categories`, `list_playlists`, `list_schedules`, `get_playlist_tracks` (paginates), `get_artist_tracks`, `get_album_tracks`

### Schedules
`create_schedule` (weekly recurring; `presentAs:"schedule"`), `update_schedule`, `get_schedule_details`

### Zone assignment
`assign_source` (the action that makes music play), `get_zone_source`

### Playlist & content editing
`create_playlist`, `playlist_add_tracks`, `playlist_remove_tracks`, `playlist_set_tracks` (replace/reorder), `update_playlist_info`, `queue_tracks`, `block_track`, `unblock_track`, `add_to_library`, `remove_from_library`

### AI / orchestration
`build_playlist_from_brief` (search + artist tracks → create → fill → add to library), `generate_playlist` (legacy `getMusicFromPrompt`; often needs an app session)

### Lifecycle & admin (scoped client)
`account_add_user`, `list_account_users`, `location_create`, `location_update`, `sound_zone_create`, `sound_zone_update_name`, `sound_zone_initiate_pairing`, `sound_zone_unpair`, `account_billing_status`, `sound_zone_full_state`, `sound_zone_playback_history`

### Operator-only (billing / structural)
`account_register`, `account_onboard` (full account end-to-end), `account_update_settings` (lockdown), `zone_update_settings`, `account_remove_user`, `account_update_user_roles`, `subscription_cancel`, `location_delete`, `sound_zone_delete`

### Permanently disabled
`subscription_activate` — the only billing-triggering action; intentionally NOT exposed. Activation is human-only in the Soundtrack dashboard.

## Customer Scoping
Two methods:
- **URL path** (hosted/multi-client): `/c/ACCOUNT_ID_1,ACCOUNT_ID_2/mcp` or `/c/.../api/*`
- **Env var** (self-hosted): `SOUNDTRACK_ACCOUNT_IDS=id1,id2`

URL path takes priority. Scoping affects account discovery tools (list_accounts, search_account, get_account_overview).

## Commands
- `npm run build` - Compile TypeScript
- `npm run dev` - Watch mode
- `npm run start` - Run stdio server
- `npm run start:http` - Run HTTP server
- `npm run inspect` - MCP inspector

## Security
- Repo is **public** — audited, no secrets in git history or tracked files
- `.env` is gitignored and was never committed
- All credentials via environment variables only
- Share link: https://github.com/brightears/soundtrack-mcp

## Common Gotchas
- **dotenv v17 breaks MCP stdio** — prints to stdout. Use env vars from config instead.
- **StreamableHTTP session ID** is set during `handleRequest`, not `connect` — store transport AFTER handleRequest
- **Claude.ai drops Bearer token** after OAuth (bug #2157) — bearer auth is optional on MCP routes
- Soundtrack API uses Relay pagination (edges/nodes/pageInfo) — always paginate with `after` cursor
- `me` query uses `...on PublicAPIClient` fragment for API token auth
- API tokens get revoked if exposed publicly
- Express 5 types: `req.params` values are `string | string[]` — cast with `as string`
- **`trust proxy` required on Render** — MCP SDK's rate limiter throws `ERR_ERL_UNEXPECTED_X_FORWARDED_FOR` without it
- **Render deploys kill MCP sessions** — users must start a new chat after each deploy
- **Schedule BYDAY accepts only one day per rrule** — `convertSlots()` expands multi-day into separate slots
- **`setVolume` uses `Volume!` scalar** — not `Int!`
- **No "get volume" query exists** — volume is write-only
- **`BlockTrackInput.reasons` is an enum** — valid: `bad_context`, `dislike`, `explicit`, `other`, `playback`
- **Playlist preview URLs** — `https://app.soundtrack.io/music/{id}` included in search, browse, list, and zone source results
- **Schedules are weekly recurring only** — no UNTIL, DTSTART, or FREQ=DAILY. For event/date-bounded scheduling, redirect to Music Brief (https://bmasia-music-brief-v2.onrender.com/) or bmasiamusic.com
- **Playlist editing = `spliceManualPlaylist`** — needs the playlist's `snapshot` token, which **stales after every edit**. The `appendPlaylistTracks`/`replacePlaylistTracks` helpers in `tools.ts` re-read `PLAYLIST_STATE` before each ≤100-track batch. `PLAYLIST_STATE` reads up to 500 tracks.
- **`createSchedule` `presentAs` must be `"schedule"`** (not `"daily"`) — Nina's proven value; "daily" can break it.
- **`addToMusicLibrary`/`removeFromMusicLibrary` payloads have no `musicLibrary` field** — select `__typename` (the previous `musicLibrary { id }` selection made these mutations fail).
- **`account_register` / `location_create` physical address is OPTIONAL** — `AddressCreateInput` only requires addressLine1+city+country, and accounts/locations create fine with none. Don't over-require it.
- **`client.ts` graphql() is hardened** — AbortController timeout (60s), retry+backoff on 429/5xx/network, `Semaphore(3)` shared-token concurrency cap, rate-limit header pacing (`x-ratelimiting-tokens-available`), `User-Agent: soundtrack-mcp/<ver>`. Pass `{ errorPolicy: "all" }` to tolerate partial GraphQL errors.
- **Scope + role are enforced centrally** in the `tool()` wrapper in `tools.ts` — not per-handler. Operator-only tools are listed in `OPERATOR_ONLY` or registered inside `if (isOperator)`. Playlist/Schedule IDs have no owning-account field, so those edit tools rely on every `list_*` enumeration tool being account-scoped.
- **`generate_playlist` (`getMusicFromPrompt`) usually needs a Soundtrack app session** — with an API token it often returns nothing. Use `build_playlist_from_brief` (catalog search + splice) instead.
