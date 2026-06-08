import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import { graphql, extractNodes, getScopedAccountIds } from "./client.js";
import * as Q from "./queries.js";

// ── Types ──────────────────────────────────────────────────────────────────

interface Account {
  id: string;
  businessName: string;
  locations?: {
    edges: Array<{
      node: Location;
    }>;
  };
}

interface Location {
  id: string;
  name: string;
  soundZones?: {
    edges: Array<{
      node: SoundZone;
    }>;
  };
}

interface SoundZone {
  id: string;
  name: string;
  isPaired: boolean;
}

interface Track {
  name: string;
  artists: Array<{ name: string }>;
  album?: {
    name: string;
    image?: { url: string; width: number; height: number };
  };
}

interface PageInfo {
  hasNextPage: boolean;
  endCursor: string | null;
}

interface SimpleTrack {
  id: string;
  name: string;
  version?: string;
  durationMs?: number;
  artists: Array<{ name: string }>;
  album?: { title: string };
}

interface PlaylistTracksPageResp {
  playlist: {
    name: string;
    tracks: {
      pageInfo: { hasNextPage: boolean; endCursor: string | null };
      edges: Array<{ node: SimpleTrack }>;
    };
  };
}

interface ArtistTracksResp {
  artist: {
    name: string;
    tracks: {
      pageInfo: { hasNextPage: boolean; endCursor: string | null };
      edges: Array<{ node: SimpleTrack }>;
    };
  } | null;
}

// ── Helpers ────────────────────────────────────────────────────────────────

function text(content: string) {
  return { content: [{ type: "text" as const, text: content }] };
}

function toolError(name: string, err: unknown) {
  const msg = err instanceof Error ? err.message : String(err);
  return text(`⚠️ ${name} failed: ${msg}`);
}

function sybUrl(id: string) {
  return `https://app.soundtrack.io/music/${id}`;
}

// Convert simplified slot format to Soundtrack API format
function convertSlots(
  slots: Array<{
    playlist_id: string;
    days: string;
    start_time: string;
    duration_hours: number;
  }>
) {
  const DAY_MAP: Record<string, string> = {
    daily: "MO,TU,WE,TH,FR,SA,SU",
    weekdays: "MO,TU,WE,TH,FR",
    weekends: "SA,SU",
  };

  return slots.flatMap((s) => {
    const days = (DAY_MAP[s.days] || s.days).split(",");
    const [hh, mm] = s.start_time.split(":");
    const start = `${hh.padStart(2, "0")}${(mm || "00").padStart(2, "0")}00`;
    const duration = Math.round(s.duration_hours * 3600000);

    return days.map((day) => ({
      rrule: `FREQ=WEEKLY;BYDAY=${day.trim()}`,
      start,
      duration,
      playlistIds: [s.playlist_id],
    }));
  });
}

// Fetch accounts by specific IDs (for scoped mode)
async function fetchAccountsByIds(ids: string[]): Promise<Account[]> {
  const results: Account[] = [];
  for (const id of ids) {
    try {
      const res = await graphql<{ account: Account }>(Q.ACCOUNT_BY_ID, {
        id,
      });
      if (res.data?.account) {
        results.push(res.data.account);
      }
    } catch {
      // Skip accounts that fail (may have been deleted)
    }
  }
  return results;
}

// Paginate through ALL accounts (for unscoped/internal mode)
interface AccountsPageData {
  me: {
    accounts: {
      edges: Array<{ node: Account }>;
      pageInfo: PageInfo;
    };
  };
}

async function fetchAllAccounts(): Promise<Account[]> {
  const all: Account[] = [];
  let cursor: string | null = null;
  let hasMore = true;

  while (hasMore) {
    const res: { data?: AccountsPageData } =
      await graphql<AccountsPageData>(Q.ME_ACCOUNTS_PAGE, {
        first: 100,
        after: cursor,
      });

    const page: AccountsPageData["me"]["accounts"] =
      res.data!.me.accounts;
    const nodes: Account[] = extractNodes(page);
    all.push(...nodes);
    hasMore = page.pageInfo.hasNextPage;
    cursor = page.pageInfo.endCursor;
  }

  return all;
}

// Search for an account by name across all pages
async function searchAccountByName(
  searchTerm: string
): Promise<Account[]> {
  const term = searchTerm.toLowerCase();
  const matches: Account[] = [];
  let cursor: string | null = null;
  let hasMore = true;

  while (hasMore) {
    const res: { data?: AccountsPageData } =
      await graphql<AccountsPageData>(Q.ME_ACCOUNTS_PAGE, {
        first: 100,
        after: cursor,
      });

    const page: AccountsPageData["me"]["accounts"] =
      res.data!.me.accounts;
    const nodes: Account[] = extractNodes(page);

    for (const a of nodes) {
      if (a.businessName.toLowerCase().includes(term)) {
        matches.push(a);
      }
    }

    hasMore = page.pageInfo.hasNextPage;
    cursor = page.pageInfo.endCursor;
  }

  return matches;
}

// ── Scope check helpers ────────────────────────────────────────────────────

export type Role = "operator" | "client";

async function assertAccountScope(
  scopedIds: string[] | null,
  accountId: string
): Promise<void> {
  if (!scopedIds) return;
  if (!scopedIds.includes(accountId)) {
    throw new Error(
      `Access denied: account ${accountId} is outside this connection's scope.`
    );
  }
}

async function assertLocationScope(
  scopedIds: string[] | null,
  locationId: string
): Promise<void> {
  if (!scopedIds) return;
  const res = await graphql<{ location?: { account?: { id: string } } }>(
    Q.LOCATION_ACCOUNT_LOOKUP,
    { id: locationId }
  );
  const acctId = res.data?.location?.account?.id;
  if (!acctId || !scopedIds.includes(acctId)) {
    throw new Error(
      `Access denied: location ${locationId} is outside this connection's scope.`
    );
  }
}

async function assertZoneScope(
  scopedIds: string[] | null,
  zoneId: string
): Promise<void> {
  if (!scopedIds) return;
  const res = await graphql<{ soundZone?: { account?: { id: string } } }>(
    Q.SOUND_ZONE_ACCOUNT_LOOKUP,
    { id: zoneId }
  );
  const acctId = res.data?.soundZone?.account?.id;
  if (!acctId || !scopedIds.includes(acctId)) {
    throw new Error(
      `Access denied: sound zone ${zoneId} is outside this connection's scope.`
    );
  }
}

// ── Playlist track-editing helpers (spliceManualPlaylist) ────────────────────
// spliceManualPlaylist needs the playlist's current `snapshot` token, which
// STALES after every edit — so we re-read state before each batch. Track-ID
// inserts are capped at 100 per call. PLAYLIST_STATE reads up to 500 tracks.

const SPLICE_CHUNK = 100;

async function readPlaylistState(
  id: string
): Promise<{ snapshot: string; name: string; trackIds: string[] }> {
  const res = await graphql<{
    playlist: {
      name: string;
      snapshot: string;
      tracks: { edges: Array<{ node: { id: string } }> };
    } | null;
  }>(Q.PLAYLIST_STATE, { id });
  const pl = res.data?.playlist;
  if (!pl) throw new Error(`Playlist ${id} not found (or not a manual playlist).`);
  return {
    snapshot: pl.snapshot,
    name: pl.name,
    trackIds: pl.tracks.edges.map((e) => e.node.id),
  };
}

async function spliceOnce(
  id: string,
  snapshot: string,
  start: number,
  length: number,
  trackIds: string[]
): Promise<void> {
  await graphql(Q.SPLICE_PLAYLIST, {
    input: { id, snapshot, start, length, trackIds },
  });
}

/** Append track IDs to the end of a playlist in ≤100-ID batches. Returns count added. */
async function appendPlaylistTracks(id: string, trackIds: string[]): Promise<number> {
  let added = 0;
  for (let i = 0; i < trackIds.length; i += SPLICE_CHUNK) {
    const chunk = trackIds.slice(i, i + SPLICE_CHUNK);
    const state = await readPlaylistState(id); // fresh snapshot per batch
    await spliceOnce(id, state.snapshot, state.trackIds.length, 0, chunk);
    added += chunk.length;
  }
  return added;
}

/** Replace a playlist's entire track list with the given ordered IDs. Returns final count. */
async function replacePlaylistTracks(id: string, trackIds: string[]): Promise<number> {
  const state = await readPlaylistState(id);
  if (state.trackIds.length > 0) {
    await spliceOnce(id, state.snapshot, 0, state.trackIds.length, []);
  }
  return appendPlaylistTracks(id, trackIds);
}

// BMAsia account-onboarding defaults (mirrors nina_syb_account.py).
const NORBERT_UID = "VXNlciwsMWtnbTgycWs2aW8v";
const DEFAULT_BMA_STAFF: Array<{ email: string; role: string }> = [
  { email: "keith@bmasiamusic.com", role: "ADMIN" },
  { email: "support@bmasiamusic.com", role: "ADMIN" },
  { email: "platzer.norbert@gmail.com", role: "ADMIN" },
  { email: "Production@bmasiamusic.com", role: "USER" },
];

// ── Register All Tools ─────────────────────────────────────────────────────

export function registerTools(
  server: McpServer,
  accountIds?: string[],
  role: Role = "client"
) {
  const scopedIds = accountIds ?? getScopedAccountIds();
  const isScoped = scopedIds !== null;
  const isOperator = role === "operator";

  // Tools that mutate billing/account structure are operator-only. Scoped client
  // connections (customers) get the full self-service surface but not these.
  const OPERATOR_ONLY = new Set<string>([
    "subscription_cancel",
    "location_delete",
    "sound_zone_delete",
    "account_update_settings",
    "zone_update_settings",
    "account_remove_user",
    "account_update_user_roles",
  ]);

  // Single registration helper. Every tool is wrapped with:
  //  1. operator-role gating (OPERATOR_ONLY set),
  //  2. automatic scope enforcement for scoped (customer) connections, keyed on
  //     the conventional argument names account_id / location_id / sound_zone_id
  //     / sound_zone_ids — so a customer can never act on another account's
  //     resources, and
  //  3. graceful error handling (helpful text, never a raw stack trace).
  // Playlist/Schedule IDs have no owning-account field in the SYB schema, so
  // those tools rely on the fact that scoped clients can only DISCOVER their own
  // IDs (every list_* enumeration tool is itself account-scoped here).
  const tool = (
    name: string,
    description: string,
    schema: Record<string, unknown>,
    handler: (args: any) => Promise<{ content: Array<{ type: "text"; text: string }> }>
  ): void => {
    (server as any).tool(name, description, schema, async (args: any) => {
      try {
        if (OPERATOR_ONLY.has(name) && !isOperator) {
          return text(
            `"${name}" is an operator-only action and is not available on this connection.`
          );
        }
        if (scopedIds) {
          if (typeof args?.account_id === "string")
            await assertAccountScope(scopedIds, args.account_id);
          if (typeof args?.location_id === "string")
            await assertLocationScope(scopedIds, args.location_id);
          if (typeof args?.sound_zone_id === "string")
            await assertZoneScope(scopedIds, args.sound_zone_id);
          if (Array.isArray(args?.sound_zone_ids)) {
            for (const z of args.sound_zone_ids) {
              if (typeof z === "string") await assertZoneScope(scopedIds, z);
            }
          }
        }
        return await handler(args);
      } catch (err) {
        return toolError(name, err);
      }
    });
  };

  // ── list_accounts ──────────────────────────────────────────────────────

  tool(
    "list_accounts",
    isScoped
      ? "List your configured Soundtrack Your Brand accounts."
      : "List ALL Soundtrack Your Brand accounts you have access to (paginates through all pages). Use search_account if you know the name.",
    {},
    async () => {
      const accounts = isScoped
        ? await fetchAccountsByIds(scopedIds)
        : await fetchAllAccounts();

      if (accounts.length === 0) {
        return text("No accounts found.");
      }

      const lines = accounts.map(
        (a, i) => `${i + 1}. ${a.businessName.trim()}\n   ID: ${a.id}`
      );

      return text(
        `Found ${accounts.length} account(s):\n\n${lines.join("\n\n")}`
      );
    }
  );

  // ── search_account (only useful when NOT scoped) ───────────────────────

  tool(
    "search_account",
    "Search for an account by name. Searches through ALL accounts (900+) to find matches. Use this instead of list_accounts when looking for a specific account.",
    {
      name: z
        .string()
        .describe(
          "The account/business name to search for (partial match, case-insensitive)"
        ),
    },
    async ({ name }) => {
      if (isScoped) {
        // In scoped mode, just search within the configured accounts
        const accounts = await fetchAccountsByIds(scopedIds);
        const matches = accounts.filter((a) =>
          a.businessName.toLowerCase().includes(name.toLowerCase())
        );

        if (matches.length === 0) {
          return text(
            `No configured account matches "${name}". Your configured accounts: ${accounts.map((a) => a.businessName.trim()).join(", ")}`
          );
        }

        const lines = matches.map(
          (a) => `- ${a.businessName.trim()}\n  ID: ${a.id}`
        );
        return text(`Found ${matches.length} match(es):\n\n${lines.join("\n\n")}`);
      }

      // Unscoped: paginate through all accounts
      const matches = await searchAccountByName(name);

      if (matches.length === 0) {
        return text(`No account found matching "${name}".`);
      }

      const lines = matches.map(
        (a) => `- ${a.businessName.trim()}\n  ID: ${a.id}`
      );
      return text(
        `Found ${matches.length} match(es) for "${name}":\n\n${lines.join("\n\n")}`
      );
    }
  );

  // ── list_locations ─────────────────────────────────────────────────────

  tool(
    "list_locations",
    "List all locations for a specific account. Requires an account ID (get it from list_accounts or search_account first).",
    {
      account_id: z
        .string()
        .describe("The account ID to list locations for"),
    },
    async ({ account_id }) => {
      const res = await graphql<{
        account: Account;
      }>(Q.ACCOUNT_LOCATIONS, { accountId: account_id });

      const account = res.data!.account;
      const locations = extractNodes(account.locations!);

      if (locations.length === 0) {
        return text(`No locations found for ${account.businessName.trim()}.`);
      }

      const lines = locations.map(
        (l, i) => `${i + 1}. ${l.name.trim()}\n   ID: ${l.id}`
      );

      return text(
        `${account.businessName.trim()} - ${locations.length} location(s):\n\n${lines.join("\n\n")}`
      );
    }
  );

  // ── list_sound_zones ───────────────────────────────────────────────────

  tool(
    "list_sound_zones",
    "List all sound zones for an account, organized by location. Shows zone name, ID, and whether a player is paired. Requires an account ID.",
    {
      account_id: z
        .string()
        .describe("The account ID to list sound zones for"),
    },
    async ({ account_id }) => {
      const res = await graphql<{
        account: { locations: { edges: Array<{ node: Location }> } };
      }>(Q.LOCATION_SOUND_ZONES, { accountId: account_id, first: 50 });

      const locations = extractNodes(res.data!.account.locations);
      const sections: string[] = [];

      for (const loc of locations) {
        const zones = loc.soundZones ? extractNodes(loc.soundZones) : [];
        const zoneLines = zones.map(
          (sz) =>
            `  - ${sz.name} ${sz.isPaired ? "(paired)" : "(not paired)"}\n    ID: ${sz.id}`
        );
        sections.push(
          `${loc.name.trim()} (${zones.length} zone${zones.length !== 1 ? "s" : ""}):\n${zoneLines.join("\n")}`
        );
      }

      return text(sections.join("\n\n"));
    }
  );

  // ── get_now_playing ────────────────────────────────────────────────────

  tool(
    "get_now_playing",
    "Get the currently playing track for a specific sound zone. Requires a sound zone ID.",
    {
      sound_zone_id: z
        .string()
        .describe("The sound zone ID to check"),
    },
    async ({ sound_zone_id }) => {
      const res = await graphql<{
        nowPlaying: { track: Track } | null;
      }>(Q.NOW_PLAYING, { soundZone: sound_zone_id });

      const np = res.data!.nowPlaying;

      if (!np?.track) {
        return text(
          "Nothing is currently playing in this zone (player may be offline or paused)."
        );
      }

      const track = np.track;
      const artists = track.artists.map((a) => a.name).join(", ");
      const album = track.album?.name
        ? ` from album "${track.album.name}"`
        : "";

      return text(`Now playing: "${track.name}" by ${artists}${album}`);
    }
  );

  // ── set_volume ─────────────────────────────────────────────────────────

  tool(
    "set_volume",
    "Set the volume for a sound zone. Scale is 0-16 (0=silent, 8=medium, 16=max). There is no way to read the current volume. If the user says 'louder' or 'quieter' without a number, ask them what level to set it to, or suggest a value. Requires a sound zone ID.",
    {
      sound_zone_id: z
        .string()
        .describe("The sound zone ID to adjust volume for"),
      volume: z
        .number()
        .int()
        .min(0)
        .describe("Volume level (typically 0-16, depends on hardware)"),
    },
    async ({ sound_zone_id, volume }) => {
      const res = await graphql<{
        setVolume: { volume: number };
      }>(Q.SET_VOLUME, { soundZone: sound_zone_id, volume });

      return text(`Volume set to ${res.data!.setVolume.volume}.`);
    }
  );

  // ── skip_track ─────────────────────────────────────────────────────────

  tool(
    "skip_track",
    "Skip to the next track in a sound zone. Requires a sound zone ID.",
    {
      sound_zone_id: z
        .string()
        .describe("The sound zone ID to skip the track in"),
    },
    async ({ sound_zone_id }) => {
      const res = await graphql<{
        skipTrack: { nowPlaying: { track: Track } };
      }>(Q.SKIP_TRACK, { soundZone: sound_zone_id });

      const track = res.data!.skipTrack?.nowPlaying?.track;
      if (track) {
        const artists = track.artists.map((a) => a.name).join(", ");
        return text(
          `Track skipped. Now playing: "${track.name}" by ${artists}`
        );
      }
      return text("Track skipped.");
    }
  );

  // ── play ───────────────────────────────────────────────────────────────

  tool(
    "play",
    "Resume playback in a sound zone. Requires a sound zone ID.",
    {
      sound_zone_id: z
        .string()
        .describe("The sound zone ID to resume playback in"),
    },
    async ({ sound_zone_id }) => {
      await graphql(Q.PLAY, { soundZone: sound_zone_id });
      return text("Playback resumed.");
    }
  );

  // ── pause ──────────────────────────────────────────────────────────────

  tool(
    "pause",
    "Pause playback in a sound zone. Requires a sound zone ID.",
    {
      sound_zone_id: z
        .string()
        .describe("The sound zone ID to pause playback in"),
    },
    async ({ sound_zone_id }) => {
      await graphql(Q.PAUSE, { soundZone: sound_zone_id });
      return text("Playback paused.");
    }
  );

  // ── get_account_overview ───────────────────────────────────────────────

  tool(
    "get_account_overview",
    isScoped
      ? "Get a full overview of your configured accounts, locations, and sound zones."
      : "Get a full overview of ALL accounts, locations, and sound zones. Warning: with 900+ accounts this will be very slow. Use search_account first to find specific accounts.",
    {},
    async () => {
      let accounts: Account[];

      if (isScoped) {
        // Fetch full details for each scoped account
        const results: Account[] = [];
        for (const id of scopedIds) {
          try {
            const res = await graphql<{ account: Account }>(
              Q.ACCOUNT_OVERVIEW,
              { id }
            );
            if (res.data?.account) results.push(res.data.account);
          } catch {
            // skip
          }
        }
        accounts = results;
      } else {
        // Paginate all accounts, but only fetch names (overview of 900+ with zones would be too heavy)
        accounts = await fetchAllAccounts();
        return text(
          `You have access to ${accounts.length} accounts. Use search_account to find a specific one, or list_sound_zones with an account ID to see zones.\n\nFirst 20:\n${accounts
            .slice(0, 20)
            .map((a, i) => `${i + 1}. ${a.businessName.trim()} (${a.id})`)
            .join("\n")}\n\n...and ${Math.max(0, accounts.length - 20)} more.`
        );
      }

      const sections: string[] = [];
      let totalLocations = 0;
      let totalZones = 0;
      let pairedZones = 0;

      for (const account of accounts) {
        const locations = account.locations
          ? extractNodes(account.locations)
          : [];
        totalLocations += locations.length;

        const locSections: string[] = [];
        for (const loc of locations) {
          const zones = loc.soundZones ? extractNodes(loc.soundZones) : [];
          totalZones += zones.length;
          pairedZones += zones.filter((sz) => sz.isPaired).length;

          const zoneLines = zones.map(
            (sz) =>
              `      - ${sz.name} ${sz.isPaired ? "(paired)" : "(not paired)"}`
          );
          locSections.push(
            `    ${loc.name.trim()}\n${zoneLines.join("\n")}`
          );
        }

        sections.push(
          `${account.businessName.trim()}\n${locSections.join("\n")}`
        );
      }

      const summary = `Summary: ${accounts.length} accounts, ${totalLocations} locations, ${totalZones} sound zones (${pairedZones} paired)`;

      return text(`${summary}\n\n${sections.join("\n\n")}`);
    }
  );

  // ══════════════════════════════════════════════════════════════════════════
  // Category A: Library & Discovery
  // ══════════════════════════════════════════════════════════════════════════

  // ── list_playlists ────────────────────────────────────────────────────────

  tool(
    "list_playlists",
    "List playlists in an account's music library. Requires an account ID. Use these playlist IDs with create_schedule or assign_source.",
    {
      account_id: z
        .string()
        .describe("The account ID to list playlists for"),
    },
    async ({ account_id }) => {
      const res = await graphql<{
        account: {
          businessName: string;
          musicLibrary: {
            playlists: { edges: Array<{ node: { id: string; name: string } }> };
          };
        };
      }>(Q.LIST_PLAYLISTS, { accountId: account_id, first: 50 });

      const account = res.data!.account;
      const playlists = extractNodes(account.musicLibrary.playlists);

      if (playlists.length === 0) {
        return text(
          `No playlists found in ${account.businessName.trim()}'s music library. Use search_music to find playlists from the Soundtrack catalog.`
        );
      }

      const lines = playlists.map(
        (p, i) => `${i + 1}. ${p.name}\n   ID: ${p.id}\n   Preview: ${sybUrl(p.id)}`
      );

      return text(
        `${account.businessName.trim()} - ${playlists.length} playlist(s):\n\n${lines.join("\n\n")}`
      );
    }
  );

  // ── list_schedules ────────────────────────────────────────────────────────

  tool(
    "list_schedules",
    "List schedules in an account's music library. Requires an account ID. Use get_schedule_details to see a schedule's time slots.",
    {
      account_id: z
        .string()
        .describe("The account ID to list schedules for"),
    },
    async ({ account_id }) => {
      const res = await graphql<{
        account: {
          businessName: string;
          musicLibrary: {
            schedules: { edges: Array<{ node: { id: string; name: string } }> };
          };
        };
      }>(Q.LIST_SCHEDULES, { accountId: account_id, first: 50 });

      const account = res.data!.account;
      const schedules = extractNodes(account.musicLibrary.schedules);

      if (schedules.length === 0) {
        return text(
          `No schedules found in ${account.businessName.trim()}'s music library. Use create_schedule to create one.`
        );
      }

      const lines = schedules.map(
        (s, i) => `${i + 1}. ${s.name}\n   ID: ${s.id}`
      );

      return text(
        `${account.businessName.trim()} - ${schedules.length} schedule(s):\n\n${lines.join("\n\n")}`
      );
    }
  );

  // ── search_music ──────────────────────────────────────────────────────────

  tool(
    "search_music",
    "Search the Soundtrack music catalog for playlists, tracks, artists, or albums. Returns IDs you can use with other tools (e.g. playlist IDs for create_schedule, track IDs for queue_tracks).",
    {
      query: z
        .string()
        .describe("Search query (e.g. 'jazz', 'chill lounge', 'bossa nova')"),
      type: z
        .enum(["playlist", "track", "artist", "album"])
        .default("playlist")
        .describe("Type of content to search for"),
      limit: z
        .number()
        .int()
        .min(1)
        .max(50)
        .default(10)
        .describe("Number of results to return (default 10, max 50)"),
    },
    async ({ query, type, limit }) => {
      const res = await graphql<{
        search: {
          edges: Array<{
            node: {
              __typename: string;
              id: string;
              name: string;
              artists?: Array<{ name: string }>;
            };
          }>;
        };
      }>(Q.SEARCH_MUSIC, { query, type, first: limit });

      const results = res.data!.search.edges.map((e) => e.node);

      if (results.length === 0) {
        return text(`No ${type}s found matching "${query}".`);
      }

      const lines = results.map((r, i) => {
        const artists =
          r.artists && r.artists.length > 0
            ? ` by ${r.artists.map((a) => a.name).join(", ")}`
            : "";
        const link = r.__typename === "Playlist" ? `\n   Preview: ${sybUrl(r.id)}` : "";
        return `${i + 1}. ${r.name}${artists}\n   ID: ${r.id}${link}`;
      });

      return text(
        `Found ${results.length} ${type}(s) matching "${query}":\n\n${lines.join("\n\n")}`
      );
    }
  );

  // ── browse_categories ─────────────────────────────────────────────────────

  tool(
    "browse_categories",
    "Browse music categories from the Soundtrack catalog. Each category contains curated playlists. Pass a category_id to see its playlists, or omit it to list all categories.",
    {
      category_id: z
        .string()
        .optional()
        .describe(
          "A category ID to browse playlists within. Omit to list all categories."
        ),
    },
    async ({ category_id }) => {
      if (category_id) {
        const res = await graphql<{
          browseCategory: {
            name: string;
            playlists: {
              edges: Array<{ node: { id: string; name: string } }>;
            };
          };
        }>(Q.BROWSE_CATEGORY_PLAYLISTS, { id: category_id, first: 30 });

        const cat = res.data!.browseCategory;
        const playlists = cat.playlists.edges.map((e) => e.node);

        if (playlists.length === 0) {
          return text(`No playlists found in category "${cat.name}".`);
        }

        const lines = playlists.map(
          (p, i) => `${i + 1}. ${p.name}\n   ID: ${p.id}\n   Preview: ${sybUrl(p.id)}`
        );

        return text(
          `${cat.name} - ${playlists.length} playlist(s):\n\n${lines.join("\n\n")}`
        );
      }

      const res = await graphql<{
        browseCategories: {
          edges: Array<{ node: { id: string; name: string; slug: string } }>;
        };
      }>(Q.BROWSE_CATEGORIES, {});

      const categories = res.data!.browseCategories.edges.map((e) => e.node);

      if (!categories || categories.length === 0) {
        return text("No categories found.");
      }

      const lines = categories.map(
        (c, i) => `${i + 1}. ${c.name}\n   ID: ${c.id}`
      );

      return text(
        `${categories.length} music categories:\n\n${lines.join("\n\n")}`
      );
    }
  );

  // ── get_playlist_tracks ───────────────────────────────────────────────────

  tool(
    "get_playlist_tracks",
    "See the tracks inside a playlist. Requires a playlist ID (get it from list_playlists or search_music).",
    {
      playlist_id: z.string().describe("The playlist ID to get tracks for"),
      limit: z
        .number()
        .int()
        .min(1)
        .max(1000)
        .default(50)
        .describe("Max tracks to return (default 50, max 1000). Paginates as needed."),
    },
    async ({ playlist_id, limit }) => {
      const collected: SimpleTrack[] = [];
      let after: string | null = null;
      let playlistName = "";
      while (collected.length < limit) {
        const res: { data?: PlaylistTracksPageResp } =
          await graphql<PlaylistTracksPageResp>(Q.PLAYLIST_TRACKS_PAGE, {
            id: playlist_id,
            first: Math.min(100, limit - collected.length),
            after,
          });
        const pl = res.data!.playlist;
        playlistName = pl.name;
        collected.push(...pl.tracks.edges.map((e) => e.node));
        const nextCursor: string | null = pl.tracks.pageInfo.endCursor;
        if (!pl.tracks.pageInfo.hasNextPage || !nextCursor) break;
        after = nextCursor;
      }

      if (collected.length === 0) {
        return text(`No tracks found in playlist "${playlistName}".`);
      }

      const lines = collected.map((t, i) => {
        const artists = t.artists.map((a) => a.name).join(", ");
        return `${i + 1}. ${t.name} - ${artists}\n   ID: ${t.id}`;
      });

      return text(
        `${playlistName} (${sybUrl(playlist_id)}) - ${collected.length} track(s):\n\n${lines.join("\n\n")}`
      );
    }
  );

  // ══════════════════════════════════════════════════════════════════════════
  // Category B: Schedule Management
  // ══════════════════════════════════════════════════════════════════════════

  // ── create_schedule ───────────────────────────────────────────────────────

  tool(
    "create_schedule",
    `Create a music schedule with recurring weekly time slots. Each slot assigns a playlist to specific days and times.

Days options: "daily", "weekdays" (Mon-Fri), "weekends" (Sat-Sun), or specific days like "MO,WE,FR".
Valid day codes: MO, TU, WE, TH, FR, SA, SU.

LIMITATION: Schedules are recurring weekly only — they cannot be set to start/end on specific dates (e.g. "Dec 1-26" or one-time events). For date-bounded or event-based scheduling, bmasia clients can use the Music Brief tool at https://bmasia-music-brief-v2.onrender.com/ — others can contact bmasia at https://bmasiamusic.com for assistance.

After creating, use add_to_library to make it visible in the Soundtrack app, then assign_source to activate it on zones.`,
    {
      account_id: z
        .string()
        .describe("The account ID that will own this schedule"),
      name: z.string().describe("Name for the schedule"),
      description: z.string().optional().describe("Optional description"),
      slots: z
        .array(
          z.object({
            playlist_id: z
              .string()
              .describe(
                "Playlist ID to play (get from search_music, list_playlists, or browse_categories)"
              ),
            days: z
              .string()
              .describe(
                'When to play: "daily", "weekdays", "weekends", or specific days like "MO,WE,FR"'
              ),
            start_time: z
              .string()
              .describe('Start time in HH:MM format (24-hour), e.g. "09:00"'),
            duration_hours: z
              .number()
              .positive()
              .describe(
                "Duration in hours (e.g. 3 for 3 hours, 1.5 for 90 minutes)"
              ),
          })
        )
        .min(1)
        .describe("Time slots defining when each playlist plays"),
    },
    async ({ account_id, name, description, slots }) => {
      const convertedSlots = convertSlots(slots);

      const input: Record<string, unknown> = {
        ownerId: account_id,
        name,
        // "schedule" is the value Nina's proven scheduler uses; "daily" can make
        // createSchedule reject the input or present incorrectly in the app.
        presentAs: "schedule",
        slots: convertedSlots,
      };
      if (description) input.description = description;

      const res = await graphql<{
        createSchedule: { id: string; name: string; slots: Array<{ id: string }> };
      }>(Q.CREATE_SCHEDULE, { input });

      const schedule = res.data!.createSchedule;

      return text(
        `Schedule created: "${schedule.name}"\nID: ${schedule.id}\nSlots: ${schedule.slots.length}\n\nNext steps:\n1. Use add_to_library to make it visible in the Soundtrack app\n2. Use assign_source to activate it on sound zones`
      );
    }
  );

  // ── update_schedule ───────────────────────────────────────────────────────

  tool(
    "update_schedule",
    "Update an existing schedule. WARNING: providing slots replaces ALL existing slots (does not merge). Use get_schedule_details first to see current slots. Requires a schedule ID (get it from list_schedules).",
    {
      schedule_id: z.string().describe("The schedule ID to update"),
      name: z.string().optional().describe("New name for the schedule"),
      description: z
        .string()
        .optional()
        .describe("New description for the schedule"),
      slots: z
        .array(
          z.object({
            playlist_id: z.string().describe("Playlist ID to play"),
            days: z
              .string()
              .describe(
                'When to play: "daily", "weekdays", "weekends", or specific days like "MO,WE,FR"'
              ),
            start_time: z
              .string()
              .describe('Start time in HH:MM format (24-hour), e.g. "09:00"'),
            duration_hours: z
              .number()
              .positive()
              .describe("Duration in hours"),
          })
        )
        .optional()
        .describe(
          "New time slots (REPLACES all existing slots). Omit to only update name/description."
        ),
    },
    async ({ schedule_id, name, description, slots }) => {
      const input: Record<string, unknown> = { id: schedule_id };
      if (name) input.name = name;
      if (description) input.description = description;
      if (slots) input.slots = convertSlots(slots);

      const res = await graphql<{
        updateSchedule: { id: string; name: string; slots: Array<{ id: string }> };
      }>(Q.UPDATE_SCHEDULE, { input });

      const schedule = res.data!.updateSchedule;

      return text(
        `Schedule updated: "${schedule.name}"\nID: ${schedule.id}\nSlots: ${schedule.slots.length}`
      );
    }
  );

  // ── get_schedule_details ──────────────────────────────────────────────────

  tool(
    "get_schedule_details",
    "See the time slots and playlists inside a schedule. Requires a schedule ID (get it from list_schedules).",
    {
      schedule_id: z.string().describe("The schedule ID to get details for"),
    },
    async ({ schedule_id }) => {
      const res = await graphql<{
        schedule: {
          id: string;
          name: string;
          description?: string;
          presentAs?: string;
          slots?: Array<{
            id: string;
            rrule?: string;
            start?: string;
            duration?: number;
            playlistIds?: string[];
          }>;
        };
      }>(Q.SCHEDULE_DETAILS, { id: schedule_id });

      const schedule = res.data!.schedule;
      const parts: string[] = [
        `Schedule: "${schedule.name}"`,
        `ID: ${schedule.id}`,
      ];

      if (schedule.description) {
        parts.push(`Description: ${schedule.description}`);
      }

      if (schedule.slots && schedule.slots.length > 0) {
        parts.push(`\nSlots (${schedule.slots.length}):`);
        for (const slot of schedule.slots) {
          const playlists = slot.playlistIds?.join(", ") || "none";
          const rrule = slot.rrule || "No recurrence";
          const start = slot.start
            ? `${slot.start.slice(0, 2)}:${slot.start.slice(2, 4)}`
            : "?";
          const hours = slot.duration
            ? `${(slot.duration / 3600000).toFixed(1)}h`
            : "?";
          parts.push(`  - ${rrule} | ${start} for ${hours} | playlists: ${playlists}`);
        }
      }

      return text(parts.join("\n"));
    }
  );

  // ══════════════════════════════════════════════════════════════════════════
  // Category C: Zone Assignment
  // ══════════════════════════════════════════════════════════════════════════

  // ── assign_source ─────────────────────────────────────────────────────────

  tool(
    "assign_source",
    "Assign a schedule or playlist to one or more sound zones. This is the action that makes music actually play. Requires zone IDs (from list_sound_zones) and a source ID (from list_playlists, list_schedules, search_music, or create_schedule).",
    {
      sound_zone_ids: z
        .array(z.string())
        .min(1)
        .describe("One or more sound zone IDs to assign the source to"),
      source_id: z
        .string()
        .describe("The schedule or playlist ID to assign as the music source"),
    },
    async ({ sound_zone_ids, source_id }) => {
      const res = await graphql<{
        soundZoneAssignSource: {
          soundZones: string[];
          source?: { id: string; name: string };
        };
      }>(Q.ASSIGN_SOURCE, {
        input: { soundZones: sound_zone_ids, source: source_id },
      });

      const result = res.data!.soundZoneAssignSource;
      const sourceName = result.source?.name || source_id;

      return text(
        `Source assigned to ${sound_zone_ids.length} zone(s).\nSource: "${sourceName}"`
      );
    }
  );

  // ── get_zone_source ───────────────────────────────────────────────────────

  tool(
    "get_zone_source",
    "See what schedule or playlist is currently assigned to a sound zone. This shows the music source, not the current track (use get_now_playing for that). Requires a sound zone ID.",
    {
      sound_zone_id: z
        .string()
        .describe("The sound zone ID to check the music source for"),
    },
    async ({ sound_zone_id }) => {
      const res = await graphql<{
        soundZone: {
          id: string;
          name: string;
          playFrom?: { id: string; name: string; __typename?: string } | null;
        };
      }>(Q.ZONE_SOURCE, { id: sound_zone_id });

      const zone = res.data!.soundZone;

      if (!zone.playFrom) {
        return text(`Zone "${zone.name}" has no music source assigned.`);
      }

      const sourceType = zone.playFrom.__typename || "Source";

      const link = sourceType === "Playlist" ? `\nPreview: ${sybUrl(zone.playFrom.id)}` : "";
      return text(
        `Zone "${zone.name}" is playing from:\n${sourceType}: "${zone.playFrom.name}"\nID: ${zone.playFrom.id}${link}`
      );
    }
  );

  // ══════════════════════════════════════════════════════════════════════════
  // Category D: Content Management
  // ══════════════════════════════════════════════════════════════════════════

  // ── create_playlist ───────────────────────────────────────────────────────

  tool(
    "create_playlist",
    "Create a custom manual playlist, optionally with tracks. Requires an account ID. Use search_music with type 'track' to find track IDs.",
    {
      account_id: z
        .string()
        .describe("The account ID that will own this playlist"),
      name: z.string().describe("Name for the playlist"),
      description: z.string().optional().describe("Optional description"),
      track_ids: z
        .array(z.string())
        .optional()
        .describe(
          "Optional track IDs to add (get from search_music with type 'track')"
        ),
    },
    async ({ account_id, name, description, track_ids }) => {
      const input: Record<string, unknown> = { ownerId: account_id, name };
      if (description) input.description = description;
      if (track_ids && track_ids.length > 0) input.trackIds = track_ids;

      const res = await graphql<{
        createManualPlaylist: { id: string; name: string };
      }>(Q.CREATE_MANUAL_PLAYLIST, { input });

      const playlist = res.data!.createManualPlaylist;

      return text(
        `Playlist created: "${playlist.name}"\nID: ${playlist.id}${
          track_ids ? `\nTracks: ${track_ids.length}` : ""
        }`
      );
    }
  );

  // ── queue_tracks ──────────────────────────────────────────────────────────

  tool(
    "queue_tracks",
    "Queue specific tracks to play next in a sound zone. Use search_music with type 'track' to find track IDs. Requires a sound zone ID.",
    {
      sound_zone_id: z
        .string()
        .describe("The sound zone ID to queue tracks in"),
      track_ids: z
        .array(z.string())
        .min(1)
        .describe(
          "Track IDs to queue (get from search_music with type 'track')"
        ),
      play_next: z
        .boolean()
        .default(true)
        .describe("If true, queued tracks play immediately after the current track; if false, they append to the end of the queue"),
      clear_queue: z
        .boolean()
        .default(false)
        .describe("If true, clear any already-queued tracks before adding these"),
    },
    async ({ sound_zone_id, track_ids, play_next, clear_queue }) => {
      await graphql(Q.QUEUE_TRACKS, {
        input: {
          soundZone: sound_zone_id,
          tracks: track_ids,
          immediate: play_next,
          clearQueuedTracks: clear_queue,
        },
      });

      return text(
        `${track_ids.length} track(s) queued in zone.${
          play_next ? " Will play next." : ""
        }`
      );
    }
  );

  // ── block_track ───────────────────────────────────────────────────────────

  tool(
    "block_track",
    "Block a track from playing in a sound zone. The track will be skipped whenever it comes up. Requires a sound zone ID and track ID (get track ID from get_now_playing or search_music).",
    {
      sound_zone_id: z
        .string()
        .describe("The sound zone ID to block the track in"),
      track_id: z.string().describe("The track ID to block"),
      reason: z
        .enum(["bad_context", "dislike", "explicit", "other", "playback"])
        .default("dislike")
        .describe("Why the track is blocked (shapes how SYB adapts recommendations)"),
    },
    async ({ sound_zone_id, track_id, reason }) => {
      await graphql(Q.BLOCK_TRACK, {
        input: {
          parent: sound_zone_id,
          source: track_id,
          reasons: [reason],
        },
      });

      return text(`Track blocked (${reason}). It will be skipped in this zone.`);
    }
  );

  // ── add_to_library ────────────────────────────────────────────────────────

  tool(
    "add_to_library",
    "Add a schedule or playlist to an account's music library. This makes it visible in the Soundtrack app. Recommended after create_schedule.",
    {
      account_id: z.string().describe("The account ID"),
      source_id: z
        .string()
        .describe("The schedule or playlist ID to add to the library"),
    },
    async ({ account_id, source_id }) => {
      try {
        await graphql(Q.ADD_TO_MUSIC_LIBRARY, {
          input: { parent: account_id, source: source_id },
        });
        return text("Added to music library.");
      } catch (err) {
        return text(
          `Note: Could not add to music library (${err instanceof Error ? err.message : "unknown error"}). The schedule/playlist still works — it just may not appear in the Soundtrack app.`
        );
      }
    }
  );

  // ── remove_from_library ───────────────────────────────────────────────────

  tool(
    "remove_from_library",
    "Remove a schedule or playlist from an account's music library.",
    {
      account_id: z.string().describe("The account ID"),
      source_id: z
        .string()
        .describe("The schedule or playlist ID to remove from the library"),
    },
    async ({ account_id, source_id }) => {
      await graphql(Q.REMOVE_FROM_MUSIC_LIBRARY, {
        input: { parent: account_id, source: source_id },
      });

      return text("Removed from music library.");
    }
  );

  // ══════════════════════════════════════════════════════════════════════════
  // Category E: AI Features
  // ══════════════════════════════════════════════════════════════════════════

  // ── generate_playlist ─────────────────────────────────────────────────────

  tool(
    "generate_playlist",
    "Ask Soundtrack's AI for ready-made playlists matching a text description (mood, genre, venue, occasion). NOTE: this endpoint often requires a Soundtrack app login and may return nothing with an API token — if so, use build_playlist_from_brief (assembles a real playlist from catalog search) or search_music instead.",
    {
      prompt: z
        .string()
        .describe(
          "Describe the music you want (mood, genre, venue, occasion)"
        ),
      market: z
        .string()
        .optional()
        .describe("Country code for regional preferences (e.g. 'US', 'TH')"),
    },
    async ({ prompt, market }) => {
      const variables: Record<string, unknown> = { query: prompt };
      if (market) variables.market = market;

      const res = await graphql<{
        getMusicFromPrompt: {
          playlists: Array<{ id: string; name: string }>;
          trackingId?: string;
        };
      }>(Q.GENERATE_PLAYLIST, variables);

      const playlists = res.data!.getMusicFromPrompt?.playlists;

      if (!playlists || playlists.length === 0) {
        return text(
          `No playlists generated for "${prompt}". Try a different description or use search_music instead.`
        );
      }

      const lines = playlists.map(
        (p, i) => `${i + 1}. ${p.name}\n   ID: ${p.id}`
      );

      return text(
        `Generated ${playlists.length} playlist(s) for "${prompt}":\n\n${lines.join("\n\n")}`
      );
    }
  );

  // ══════════════════════════════════════════════════════════════════════════
  // Category F: Admin — Account / Location / Zone / Subscription Lifecycle
  //
  // Scope rules:
  //   - operator role: full access to every account on the server's API token
  //   - client role:   limited to the accounts in scopedIds (URL or env)
  //
  // Cost-impacting tools (subscription_activate, subscription_cancel,
  // account_register) are operator-only — clients can't trigger billing or
  // create new accounts that bypass scope checks.
  // ══════════════════════════════════════════════════════════════════════════

  // ── account_register (operator only) ──────────────────────────────────────

  if (isOperator) {
    tool(
      "account_register",
      "Create a new Soundtrack account (operator-only). Requires owner user_id, plan, and country; physical address is optional. No billing occurs until a zone subscription is activated — which this MCP never does. Returns the new account ID.",
      {
        business_name: z.string().describe("Customer-facing business name"),
        business_type: z
          .string()
          .default("hotel")
          .describe("hotel | restaurant | retail | gym | spa (lowercase)"),
        country: z
          .string()
          .describe("ISO-2 country code (e.g. ES, TH, IN, US)"),
        plan: z
          .enum(["ESSENTIAL", "UNLIMITED", "STARTER", "ROYALTY_FREE", "SOUNDTRACK"])
          .describe("Subscription plan tier"),
        billing_cycle: z
          .enum(["MONTHLY", "QUARTERLY", "YEARLY", "NOT_SET"])
          .default("YEARLY"),
        owner_user_id: z
          .string()
          .describe(
            "User ID that will own the account. PublicAPIClient tokens cannot own accounts directly."
          ),
        address_line_1: z.string().optional(),
        address_line_2: z.string().optional(),
        city: z.string().optional(),
        postal_code: z.string().optional(),
      },
      async (args) => {
        const input: Record<string, unknown> = {
          businessName: args.business_name,
          businessType: args.business_type,
          country: args.country,
          plan: args.plan,
          billingCycle: args.billing_cycle,
          userId: args.owner_user_id,
          acceptLegalTerms: true,
        };
        // Physical address is optional on AccountRegisterInput; attach only when
        // the required AddressCreateInput fields are present.
        if (args.address_line_1 && args.city) {
          const physicalAddress: Record<string, string> = {
            addressLine1: args.address_line_1,
            city: args.city,
            country: args.country,
          };
          if (args.address_line_2) physicalAddress.addressLine2 = args.address_line_2;
          if (args.postal_code) physicalAddress.postalCode = args.postal_code;
          input.physicalAddress = physicalAddress;
        }

        const res = await graphql<{
          accountRegister: {
            account: { id: string; businessName: string; plan: string; country: string };
          };
        }>(Q.ACCOUNT_REGISTER, { input });

        const a = res.data!.accountRegister.account;
        return text(
          `Account created: ${a.businessName}\n  ID: ${a.id}\n  Plan: ${a.plan}\n  Country: ${a.country}`
        );
      }
    );
  }

  // ── account_add_user ──────────────────────────────────────────────────────

  tool(
    "account_add_user",
    "Add a user (by email) as an admin/contact on an account. Common after account_register.",
    {
      account_id: z.string().describe("The account ID"),
      email: z.string().describe("User email"),
      role: z
        .enum(["ADMIN", "OWNER", "USER", "FINANCE", "CONTACT"])
        .default("ADMIN"),
      contact: z
        .boolean()
        .default(false)
        .describe("If true, also marks user as a primary contact"),
    },
    async ({ account_id, email, role: userRole, contact }) => {
      await assertAccountScope(scopedIds, account_id);
      await graphql(Q.ACCOUNT_ADD_USER, {
        input: { accountId: account_id, email, role: userRole, contact },
      });
      return text(`Added ${email} (${userRole}) to ${account_id}.`);
    }
  );

  // ── location_create ───────────────────────────────────────────────────────

  tool(
    "location_create",
    "Create a location under an account. Only name is required; address is optional (provide address_line_1 + city + country together to attach a physical address). Optionally seeds a first sound zone via sound_zone_name.",
    {
      account_id: z.string(),
      name: z.string().describe("Location display name"),
      sound_zone_name: z
        .string()
        .optional()
        .describe("If set, also creates a first sound zone with this name"),
      country: z.string().optional().describe("ISO-2 country code, e.g. TH"),
      address_line_1: z.string().optional(),
      address_line_2: z.string().optional(),
      city: z.string().optional(),
      postal_code: z.string().optional(),
    },
    async (args) => {
      const input: Record<string, unknown> = {
        account: args.account_id,
        name: args.name,
      };
      if (args.country) input.country = args.country;
      if (args.sound_zone_name) input.soundZoneName = args.sound_zone_name;
      // Attach a physical address only when the AddressCreateInput required
      // fields (addressLine1, city, country) are all present.
      if (args.address_line_1 && args.city && args.country) {
        const physicalAddress: Record<string, string> = {
          addressLine1: args.address_line_1,
          city: args.city,
          country: args.country,
        };
        if (args.address_line_2) physicalAddress.addressLine2 = args.address_line_2;
        if (args.postal_code) physicalAddress.postalCode = args.postal_code;
        input.physicalAddress = physicalAddress;
      }

      const res = await graphql<{
        locationCreate: {
          location: {
            id: string;
            name: string;
            soundZones: { edges: Array<{ node: { id: string; name: string } }> };
          };
        };
      }>(Q.LOCATION_CREATE, { input });

      const loc = res.data!.locationCreate.location;
      const zones = extractNodes(loc.soundZones);
      const zonesLine = zones.length
        ? `\n  Zones created: ${zones.map((z) => `${z.name} (${z.id})`).join(", ")}`
        : "";
      return text(`Location created: ${loc.name}\n  ID: ${loc.id}${zonesLine}`);
    }
  );

  // ── location_update ───────────────────────────────────────────────────────

  tool(
    "location_update",
    "Rename a location. To change address, set additional fields.",
    {
      location_id: z.string(),
      name: z.string().optional(),
    },
    async ({ location_id, name }) => {
      await assertLocationScope(scopedIds, location_id);
      const input: Record<string, unknown> = { id: location_id };
      if (name) input.name = name;
      const res = await graphql<{
        locationUpdate: { location: { id: string; name: string } };
      }>(Q.LOCATION_UPDATE, { input });
      const l = res.data!.locationUpdate.location;
      return text(`Location updated: ${l.name} (${l.id})`);
    }
  );

  // ── location_delete ───────────────────────────────────────────────────────

  tool(
    "location_delete",
    "Delete a location. Will fail if it still has active sound zones — delete or move zones first.",
    {
      location_id: z.string(),
    },
    async ({ location_id }) => {
      await assertLocationScope(scopedIds, location_id);
      const res = await graphql<{
        locationDelete: { location: { id: string; name: string } };
      }>(Q.LOCATION_DELETE, { input: { id: location_id } });
      const l = res.data!.locationDelete.location;
      return text(`Location deleted: ${l.name} (${l.id})`);
    }
  );

  // ── sound_zone_create ─────────────────────────────────────────────────────

  tool(
    "sound_zone_create",
    "Create a new sound zone under a location. Zone is inert (no subscription) until subscription_activate runs — operator action.",
    {
      location_id: z.string(),
      name: z.string(),
    },
    async ({ location_id, name }) => {
      await assertLocationScope(scopedIds, location_id);
      const res = await graphql<{
        soundZoneCreate: { soundZone: { id: string; name: string } };
      }>(Q.SOUND_ZONE_CREATE, { input: { location: location_id, name } });
      const z = res.data!.soundZoneCreate.soundZone;
      return text(`Sound zone created: ${z.name} (${z.id})`);
    }
  );

  // ── sound_zone_update_name ────────────────────────────────────────────────

  tool(
    "sound_zone_update_name",
    "Rename a sound zone. Useful when SYB names need to mirror an external source-of-truth (e.g. a customer's zone naming).",
    {
      sound_zone_id: z.string(),
      name: z.string(),
    },
    async ({ sound_zone_id, name }) => {
      await assertZoneScope(scopedIds, sound_zone_id);
      const res = await graphql<{
        soundZoneUpdate: { soundZone: { id: string; name: string } };
      }>(Q.SOUND_ZONE_UPDATE, { input: { id: sound_zone_id, name } });
      const z = res.data!.soundZoneUpdate.soundZone;
      return text(`Renamed to: ${z.name} (${z.id})`);
    }
  );

  // ── sound_zone_delete ─────────────────────────────────────────────────────

  tool(
    "sound_zone_delete",
    "Delete a sound zone. Safe when the zone has no active subscription. If sub is active, cancel it first or it will continue to bill till month end.",
    {
      sound_zone_id: z.string(),
    },
    async ({ sound_zone_id }) => {
      await assertZoneScope(scopedIds, sound_zone_id);
      const res = await graphql<{
        soundZoneDelete: { soundZone: { id: string; name: string } };
      }>(Q.SOUND_ZONE_DELETE, { input: { id: sound_zone_id } });
      const z = res.data!.soundZoneDelete.soundZone;
      return text(`Sound zone deleted: ${z.name} (${z.id})`);
    }
  );

  // ── sound_zone_initiate_pairing ───────────────────────────────────────────

  tool(
    "sound_zone_initiate_pairing",
    "Generate a pairing code for an unpaired sound zone. Customer enters this code on the Soundtrack player. Already-paired zones return an empty code — unpair first if a fresh code is needed.",
    {
      sound_zone_id: z.string(),
    },
    async ({ sound_zone_id }) => {
      await assertZoneScope(scopedIds, sound_zone_id);
      const res = await graphql<{
        soundZoneInitiatePairing: { device: { pairingCode: string } };
      }>(Q.SOUND_ZONE_INITIATE_PAIRING, {
        input: { soundZone: sound_zone_id },
      });
      const code = res.data!.soundZoneInitiatePairing.device?.pairingCode || "";
      if (!code) {
        return text(
          "No pairing code returned — zone may already be paired. Run sound_zone_unpair first to free the device, then re-initiate."
        );
      }
      return text(`Pairing code: ${code}`);
    }
  );

  // ── sound_zone_unpair ─────────────────────────────────────────────────────

  tool(
    "sound_zone_unpair",
    "Unpair a sound zone from its current device. The customer's existing device stops playing until they re-pair. Use this only when switching devices or when a customer explicitly asks for a fresh pairing code.",
    {
      sound_zone_id: z.string(),
    },
    async ({ sound_zone_id }) => {
      await assertZoneScope(scopedIds, sound_zone_id);
      const res = await graphql<{
        soundZoneUnpair: { soundZone: { id: string; name: string; isPaired: boolean } };
      }>(Q.SOUND_ZONE_UNPAIR, { input: { soundZone: sound_zone_id } });
      const z = res.data!.soundZoneUnpair.soundZone;
      return text(
        `Unpaired: ${z.name} (${z.id})  isPaired=${z.isPaired}`
      );
    }
  );

  // ── subscription_activate — INTENTIONALLY NOT EXPOSED ─────────────────────
  // Activating a subscription is the ONLY billing-triggering action on SYB and
  // is permanently disabled in this MCP by product decision. Activation must be
  // performed by a human in the Soundtrack dashboard. (Q.SUBSCRIPTION_ACTIVATE
  // is kept in queries.ts for reference only and is never called.)

  // ── subscription_cancel ───────────────────────────────────────────────────

  tool(
    "subscription_cancel",
    "Cancel the subscription on a sound zone. The zone continues to play until end of the current billing period, then goes silent. Reactivation re-bills.",
    {
      sound_zone_id: z.string(),
    },
    async ({ sound_zone_id }) => {
      await assertZoneScope(scopedIds, sound_zone_id);
      const res = await graphql<{
        subscriptionCancel: { soundZone: { id: string; name: string } };
      }>(Q.SUBSCRIPTION_CANCEL, { input: { soundZoneId: sound_zone_id } });
      const z = res.data!.subscriptionCancel.soundZone;
      return text(`Subscription cancelled: ${z.name} (${z.id})`);
    }
  );

  // ── account_billing_status ────────────────────────────────────────────────

  tool(
    "account_billing_status",
    "Read account-level subscription state — the authoritative source for whether activations took effect. activeStreamingSubscriptions count should equal the number of active zones on the account.",
    {
      account_id: z.string(),
    },
    async ({ account_id }) => {
      await assertAccountScope(scopedIds, account_id);
      const res = await graphql<{
        account: {
          id: string;
          businessName: string;
          plan: string;
          country: string;
          soundZoneStatuses: Array<{ status: string; total: number }>;
          billing: {
            subscription: {
              activeFrom: string;
              activeTo: string;
              billingCycle: string;
              activeStreamingSubscriptions: number;
              checkoutState: string;
            };
          };
        };
      }>(Q.ACCOUNT_BILLING_STATUS, { id: account_id });
      const a = res.data!.account;
      const sub = a.billing.subscription;
      const statusLines = a.soundZoneStatuses
        .map((s) => `${s.status}=${s.total}`)
        .join(" | ");
      return text(
        [
          `${a.businessName} (${a.plan}, ${a.country})`,
          `  active from: ${sub.activeFrom}`,
          `  active to:   ${sub.activeTo}`,
          `  billing cycle: ${sub.billingCycle}`,
          `  active streaming subs: ${sub.activeStreamingSubscriptions}`,
          `  checkout state: ${sub.checkoutState}`,
          `  zones by status: ${statusLines}`,
        ].join("\n")
      );
    }
  );

  // ── sound_zone_full_state ─────────────────────────────────────────────────

  tool(
    "sound_zone_full_state",
    "Full state for a single zone: pairing, online, subscription, current source. Use this BEFORE any 'please revert music' work to check whether the zone is actually playing the schedule the customer thinks it is.",
    {
      sound_zone_id: z.string(),
    },
    async ({ sound_zone_id }) => {
      await assertZoneScope(scopedIds, sound_zone_id);
      const res = await graphql<{
        soundZone: {
          id: string;
          name: string;
          isPaired: boolean;
          online: boolean;
          subscription?: { state: string; isActive: boolean; activeUntil: string };
          playFrom?: { __typename: string; id?: string; name?: string };
        };
      }>(Q.SOUND_ZONE_FULL_STATE, { id: sound_zone_id });
      const z = res.data!.soundZone;
      const sub = z.subscription;
      const src = z.playFrom;
      return text(
        [
          `${z.name} (${z.id})`,
          `  paired: ${z.isPaired}`,
          `  online: ${z.online}`,
          `  subscription: ${sub ? `${sub.state} active=${sub.isActive} until ${sub.activeUntil}` : "n/a"}`,
          `  playFrom: ${src ? `${src.__typename} '${src.name}' (${src.id})` : "none"}`,
        ].join("\n")
      );
    }
  );

  // ── sound_zone_playback_history ───────────────────────────────────────────

  tool(
    "sound_zone_playback_history",
    "Last N tracks played in a zone with timestamps and source. Use this to distinguish a music-design issue (wrong tracks) from a device issue (no playback at all).",
    {
      sound_zone_id: z.string(),
      first: z.number().int().positive().max(50).default(20),
    },
    async ({ sound_zone_id, first }) => {
      await assertZoneScope(scopedIds, sound_zone_id);
      const res = await graphql<{
        soundZone: {
          id: string;
          name: string;
          playbackHistory: {
            edges: Array<{
              node: {
                startedAt: string;
                track: { name: string; artists: Array<{ name: string }> };
                playFrom?: { __typename: string; id?: string; name?: string };
              };
            }>;
          };
        };
      }>(Q.SOUND_ZONE_PLAYBACK_HISTORY, { id: sound_zone_id, first });
      const edges = res.data!.soundZone.playbackHistory.edges;
      if (edges.length === 0) {
        return text(
          `No playback history for ${res.data!.soundZone.name}. Zone may have never played, or device has been offline since SYB started tracking.`
        );
      }
      const lines = edges.map((e) => {
        const n = e.node;
        const artists = n.track.artists.map((a) => a.name).join(", ");
        const src = n.playFrom?.name ?? "?";
        return `${n.startedAt.slice(0, 19)} | ${n.track.name} — ${artists} | from: ${src}`;
      });
      return text(
        `Last ${edges.length} tracks for ${res.data!.soundZone.name}:\n\n${lines.join("\n")}`
      );
    }
  );

  // ══════════════════════════════════════════════════════════════════════════
  // Category G: Music Discovery — artist / album catalogues
  // ══════════════════════════════════════════════════════════════════════════

  tool(
    "get_artist_tracks",
    "Get an artist's tracks from the Soundtrack catalog. First find the artist ID with search_music (type 'artist'). Returns track IDs you can use with playlist_add_tracks, build_playlist_from_brief, or queue_tracks.",
    {
      artist_id: z.string().describe("The artist ID (from search_music type 'artist')"),
      limit: z
        .number()
        .int()
        .min(1)
        .max(500)
        .default(50)
        .describe("Max tracks (default 50, max 500). Paginates as needed."),
    },
    async ({ artist_id, limit }) => {
      const collected: SimpleTrack[] = [];
      let after: string | null = null;
      let artistName = "";
      while (collected.length < limit) {
        const res: { data?: ArtistTracksResp } =
          await graphql<ArtistTracksResp>(Q.ARTIST_TRACKS, {
            id: artist_id,
            first: Math.min(100, limit - collected.length),
            after,
          });
        const ar = res.data?.artist;
        if (!ar) return text(`No artist found for ID ${artist_id}.`);
        artistName = ar.name;
        collected.push(...ar.tracks.edges.map((e) => e.node));
        const nextCursor: string | null = ar.tracks.pageInfo.endCursor;
        if (!ar.tracks.pageInfo.hasNextPage || !nextCursor) break;
        after = nextCursor;
      }
      if (collected.length === 0) return text(`No tracks found for "${artistName}".`);
      const lines = collected.map((t, i) => {
        const v = t.version ? ` (${t.version})` : "";
        const al = t.album?.title ? ` — ${t.album.title}` : "";
        return `${i + 1}. ${t.name}${v}${al}\n   ID: ${t.id}`;
      });
      return text(`${artistName} — ${collected.length} track(s):\n\n${lines.join("\n")}`);
    }
  );

  tool(
    "get_album_tracks",
    "Get the tracks on an album. Find the album ID with search_music (type 'album').",
    {
      album_id: z.string().describe("The album ID (from search_music type 'album')"),
    },
    async ({ album_id }) => {
      const res = await graphql<{
        album: {
          title: string;
          tracks: {
            edges: Array<{
              node: { id: string; name: string; artists: Array<{ name: string }> };
            }>;
          };
        } | null;
      }>(Q.ALBUM_TRACKS, { id: album_id });
      const al = res.data?.album;
      if (!al) return text(`No album found for ID ${album_id}.`);
      const tracks = al.tracks.edges.map((e) => e.node);
      if (tracks.length === 0) return text(`No tracks found on "${al.title}".`);
      const lines = tracks.map(
        (t, i) =>
          `${i + 1}. ${t.name} - ${t.artists.map((a) => a.name).join(", ")}\n   ID: ${t.id}`
      );
      return text(`${al.title} — ${tracks.length} track(s):\n\n${lines.join("\n")}`);
    }
  );

  // ══════════════════════════════════════════════════════════════════════════
  // Category H: Playlist Editing (manual playlists)
  // ══════════════════════════════════════════════════════════════════════════

  tool(
    "playlist_add_tracks",
    "Add tracks to the END of an existing manual playlist. Get track IDs from search_music (type 'track'), get_artist_tracks, or get_album_tracks. Handles large batches automatically.",
    {
      playlist_id: z.string().describe("The manual playlist ID to add tracks to"),
      track_ids: z.array(z.string()).min(1).describe("Track IDs to append, in order"),
    },
    async ({ playlist_id, track_ids }) => {
      const added = await appendPlaylistTracks(playlist_id, track_ids);
      return text(`Added ${added} track(s) to the playlist.`);
    }
  );

  tool(
    "playlist_remove_tracks",
    "Remove specific tracks (by track ID) from a manual playlist, wherever they appear. To reorder or fully rebuild instead, use playlist_set_tracks.",
    {
      playlist_id: z.string().describe("The manual playlist ID"),
      track_ids: z.array(z.string()).min(1).describe("Track IDs to remove"),
    },
    async ({ playlist_id, track_ids }) => {
      const remove = new Set(track_ids);
      const state = await readPlaylistState(playlist_id);
      const before = state.trackIds.length;
      const desired = state.trackIds.filter((id) => !remove.has(id));
      const removed = before - desired.length;
      if (removed === 0) return text("None of those track IDs were in the playlist.");
      await replacePlaylistTracks(playlist_id, desired);
      return text(`Removed ${removed} track(s). Playlist now has ${desired.length}.`);
    }
  );

  tool(
    "playlist_set_tracks",
    "Set a manual playlist's tracks to EXACTLY this ordered list (replaces all existing tracks). Use to reorder, curate, or fully rebuild a playlist. Pass an empty list to clear it.",
    {
      playlist_id: z.string().describe("The manual playlist ID"),
      track_ids: z.array(z.string()).describe("The complete, ordered list of track IDs"),
    },
    async ({ playlist_id, track_ids }) => {
      const count = await replacePlaylistTracks(playlist_id, track_ids);
      return text(`Playlist set to ${count} track(s).`);
    }
  );

  tool(
    "update_playlist_info",
    "Rename a manual playlist or change its description (does NOT change tracks — use playlist_set_tracks for that).",
    {
      playlist_id: z.string().describe("The manual playlist ID"),
      name: z.string().optional().describe("New name"),
      description: z.string().optional().describe("New description"),
      short_description: z.string().optional().describe("New short description"),
    },
    async ({ playlist_id, name, description, short_description }) => {
      const input: Record<string, unknown> = { id: playlist_id };
      if (name !== undefined) input.name = name;
      if (description !== undefined) input.description = description;
      if (short_description !== undefined) input.shortDescription = short_description;
      const res = await graphql<{
        updateManualPlaylist: { id: string; name: string };
      }>(Q.UPDATE_MANUAL_PLAYLIST, { input });
      const p = res.data!.updateManualPlaylist;
      return text(`Playlist updated: "${p.name}" (${p.id})`);
    }
  );

  // ══════════════════════════════════════════════════════════════════════════
  // Category I: AI / Orchestration
  // ══════════════════════════════════════════════════════════════════════════

  tool(
    "build_playlist_from_brief",
    "Build a real manual playlist from a brief by pulling tracks from the catalog. Provide search phrases and/or artist names; this searches, dedupes, creates the playlist, fills it, and adds it to the account's library. Great for 'make a chill lobby playlist' requests. Afterwards use assign_source to play it on a zone.",
    {
      account_id: z.string().describe("The account that will own the playlist"),
      name: z.string().describe("Name for the new playlist"),
      description: z.string().optional().describe("Optional description"),
      track_searches: z
        .array(z.string())
        .optional()
        .describe("Search phrases; each contributes its top matching tracks (e.g. 'bossa nova', 'deep house')"),
      artist_names: z
        .array(z.string())
        .optional()
        .describe("Artist names; each contributes their top tracks"),
      per_source: z
        .number()
        .int()
        .min(1)
        .max(50)
        .default(15)
        .describe("Tracks to pull per search term / artist (default 15)"),
      target_size: z
        .number()
        .int()
        .min(1)
        .max(500)
        .default(50)
        .describe("Max total tracks (default 50)"),
    },
    async ({ account_id, name, description, track_searches, artist_names, per_source, target_size }) => {
      const seen = new Set<string>();
      const trackIds: string[] = [];
      const notes: string[] = [];

      const addId = (id: string) => {
        if (!seen.has(id) && trackIds.length < target_size) {
          seen.add(id);
          trackIds.push(id);
        }
      };

      for (const q of track_searches ?? []) {
        if (trackIds.length >= target_size) break;
        const res = await graphql<{
          search: { edges: Array<{ node: { __typename: string; id: string } }> };
        }>(Q.SEARCH_MUSIC, { query: q, type: "track", first: per_source });
        const ids =
          res.data?.search.edges
            .map((e) => e.node)
            .filter((n) => n.__typename === "Track")
            .map((n) => n.id) ?? [];
        ids.forEach(addId);
        notes.push(`"${q}": ${ids.length} track(s)`);
      }

      for (const a of artist_names ?? []) {
        if (trackIds.length >= target_size) break;
        const ares = await graphql<{
          search: { edges: Array<{ node: { __typename: string; id: string; name?: string } }> };
        }>(Q.SEARCH_MUSIC, { query: a, type: "artist", first: 1 });
        const artist = ares.data?.search.edges
          .map((e) => e.node)
          .find((n) => n.__typename === "Artist");
        if (!artist) {
          notes.push(`artist "${a}": not found`);
          continue;
        }
        const tres = await graphql<{
          artist: { tracks: { edges: Array<{ node: { id: string } }> } } | null;
        }>(Q.ARTIST_TRACKS, { id: artist.id, first: per_source });
        const ids = tres.data?.artist?.tracks.edges.map((e) => e.node.id) ?? [];
        ids.forEach(addId);
        notes.push(`artist "${a}": ${ids.length} track(s)`);
      }

      if (trackIds.length === 0) {
        return text(
          "Couldn't find any tracks for that brief. Try different search terms or artist names."
        );
      }

      const firstBatch = trackIds.slice(0, 100);
      const createInput: Record<string, unknown> = {
        ownerId: account_id,
        name,
        trackIds: firstBatch,
      };
      if (description) createInput.description = description;
      const cres = await graphql<{
        createManualPlaylist: { id: string; name: string };
      }>(Q.CREATE_MANUAL_PLAYLIST, { input: createInput });
      const playlist = cres.data!.createManualPlaylist;

      if (trackIds.length > 100) {
        await appendPlaylistTracks(playlist.id, trackIds.slice(100));
      }
      try {
        await graphql(Q.ADD_TO_MUSIC_LIBRARY, {
          input: { parent: account_id, source: playlist.id },
        });
      } catch {
        // non-fatal — playlist still exists, just may not show in the app yet
      }

      return text(
        `Built playlist "${playlist.name}" with ${trackIds.length} track(s).\n  ID: ${playlist.id}\n  Preview: ${sybUrl(playlist.id)}\n\nSources:\n- ${notes.join("\n- ")}\n\nNext: use assign_source to play it on a sound zone.`
      );
    }
  );

  // ══════════════════════════════════════════════════════════════════════════
  // Category J: Account / Zone administration
  // ══════════════════════════════════════════════════════════════════════════

  tool(
    "list_account_users",
    "List the users (and pending invites) on an account, with their roles. Use this to find a user_id before account_remove_user or account_update_user_roles.",
    {
      account_id: z.string().describe("The account ID"),
    },
    async ({ account_id }) => {
      const res = await graphql<{
        account: {
          businessName: string;
          access: {
            users: {
              edges: Array<{
                role: string;
                contact: boolean;
                node: { id: string; email: string; name?: string };
              }>;
            };
            pendingUsers: { edges: Array<{ role: string; node: { email: string } }> };
          };
        };
      }>(Q.ACCOUNT_USERS, { id: account_id });
      const acc = res.data!.account;
      const users = acc.access.users.edges;
      const pending = acc.access.pendingUsers.edges;
      const lines = users.map(
        (u) =>
          `- ${u.node.email}${u.node.name ? ` (${u.node.name})` : ""} — ${u.role}${u.contact ? ", contact" : ""}\n  user_id: ${u.node.id}`
      );
      const pendLines = pending.map((p) => `- ${p.node.email} — ${p.role} (pending)`);
      return text(
        `${acc.businessName} — ${users.length} user(s)${pending.length ? `, ${pending.length} pending` : ""}:\n\n${lines.join("\n")}${pendLines.length ? `\n\nPending:\n${pendLines.join("\n")}` : ""}`
      );
    }
  );

  tool(
    "unblock_track",
    "Unblock a previously-blocked track in a sound zone (reverses block_track).",
    {
      sound_zone_id: z.string().describe("The sound zone ID"),
      track_id: z.string().describe("The track ID to unblock"),
    },
    async ({ sound_zone_id, track_id }) => {
      await graphql(Q.UNBLOCK_TRACK, {
        input: { parent: sound_zone_id, source: track_id },
      });
      return text("Track unblocked.");
    }
  );

  if (isOperator) {
    tool(
      "account_onboard",
      "Create a complete new account end-to-end (operator-only): registers the account, creates a location with the first zone, adds extra zones, and invites the standard BMAsia staff as admins. Zones are created INERT — no subscription is activated and no billing occurs. Returns IDs for everything created.",
      {
        business_name: z.string().describe("Customer business name as it appears in Soundtrack"),
        country: z.string().describe("ISO-2 country code (e.g. TH, AE, GB)"),
        zones: z
          .array(z.string())
          .min(1)
          .describe("Zone names to create, e.g. ['Lobby','Pool','Restaurant']"),
        plan: z
          .enum(["ESSENTIAL", "UNLIMITED", "STARTER", "ROYALTY_FREE", "SOUNDTRACK"])
          .default("ESSENTIAL"),
        billing_cycle: z
          .enum(["MONTHLY", "QUARTERLY", "YEARLY", "NOT_SET"])
          .default("YEARLY"),
        business_type: z
          .string()
          .default("hotel")
          .describe("hotel | restaurant | retail | gym | spa (lowercase)"),
        location_name: z.string().optional().describe("Defaults to business_name"),
        owner_user_id: z
          .string()
          .default(NORBERT_UID)
          .describe("Owner user ID (defaults to the BMAsia owner)"),
        add_default_staff: z
          .boolean()
          .default(true)
          .describe("Invite the standard BMAsia admin/staff users"),
      },
      async (args) => {
        const out: string[] = [];
        const reg = await graphql<{
          accountRegister: { account: { id: string; businessName: string } };
        }>(Q.ACCOUNT_REGISTER, {
          input: {
            businessName: args.business_name,
            businessType: args.business_type,
            country: args.country,
            plan: args.plan,
            billingCycle: args.billing_cycle,
            userId: args.owner_user_id,
            acceptLegalTerms: true,
          },
        });
        const accountId = reg.data!.accountRegister.account.id;
        out.push(`Account: ${args.business_name}\n  ID: ${accountId}`);

        const loc = await graphql<{
          locationCreate: {
            location: {
              id: string;
              name: string;
              soundZones: { edges: Array<{ node: { id: string; name: string } }> };
            };
          };
        }>(Q.LOCATION_CREATE, {
          input: {
            account: accountId,
            name: args.location_name || args.business_name,
            country: args.country,
            soundZoneName: args.zones[0],
          },
        });
        const location = loc.data!.locationCreate.location;
        out.push(`Location: ${location.name}\n  ID: ${location.id}`);
        for (const zn of extractNodes(location.soundZones)) {
          out.push(`Zone: ${zn.name}\n  ID: ${zn.id}`);
        }

        for (const zname of args.zones.slice(1)) {
          const zr = await graphql<{
            soundZoneCreate: { soundZone: { id: string; name: string } };
          }>(Q.SOUND_ZONE_CREATE, {
            input: { location: location.id, name: zname },
          });
          const zz = zr.data!.soundZoneCreate.soundZone;
          out.push(`Zone: ${zz.name}\n  ID: ${zz.id}`);
        }

        if (args.add_default_staff) {
          for (const staff of DEFAULT_BMA_STAFF) {
            try {
              await graphql(Q.ACCOUNT_ADD_USER, {
                input: {
                  accountId,
                  email: staff.email,
                  role: staff.role,
                  contact: false,
                },
              });
              out.push(`User: ${staff.email} (${staff.role}) ✓`);
            } catch (e) {
              out.push(
                `User: ${staff.email} (${staff.role}) — skipped (${e instanceof Error ? e.message : "error"})`
              );
            }
          }
        }

        return text(
          `Onboarding complete. No subscription was activated (no billing).\n\n${out.join("\n")}\n\nNext: pair players (sound_zone_initiate_pairing), assign music (assign_source), and activate subscriptions in the Soundtrack dashboard when ready to go live.`
        );
      }
    );

    tool(
      "account_update_settings",
      "Update account-wide restriction settings (operator-only) — e.g. to lock down a customer on an unpaid invoice. Pass only the flags you want to change.",
      {
        account_id: z.string(),
        restrict_edit_music: z.boolean().optional(),
        restrict_block_tracks: z.boolean().optional(),
        restrict_discover_music: z.boolean().optional(),
        restrict_unpairing: z
          .boolean()
          .optional()
          .describe("Restrict unpairing from paired devices"),
        filter_explicit: z.boolean().optional(),
      },
      async (args) => {
        const settings: Record<string, boolean> = {};
        if (args.restrict_edit_music !== undefined) settings.restrictEditMusic = args.restrict_edit_music;
        if (args.restrict_block_tracks !== undefined) settings.restrictBlockTracks = args.restrict_block_tracks;
        if (args.restrict_discover_music !== undefined) settings.restrictDiscoverMusic = args.restrict_discover_music;
        if (args.restrict_unpairing !== undefined) settings.restrictUnpairingFromPairedDevices = args.restrict_unpairing;
        if (args.filter_explicit !== undefined) settings.filterExplicit = args.filter_explicit;
        if (Object.keys(settings).length === 0) return text("No settings provided to change.");
        const res = await graphql<{
          accountUpdate: { account: { id: string; businessName: string } };
        }>(Q.ACCOUNT_UPDATE_SETTINGS, { input: { id: args.account_id, settings } });
        const a = res.data!.accountUpdate.account;
        return text(
          `Updated settings for ${a.businessName}: ${Object.entries(settings).map(([k, v]) => `${k}=${v}`).join(", ")}`
        );
      }
    );

    tool(
      "zone_update_settings",
      "Update playback settings on one or more sound zones (operator-only): staff_control (let staff change music from the player), volume_control, crossfade. Pass only what you want to change.",
      {
        sound_zone_ids: z.array(z.string()).min(1).describe("Zone IDs to update"),
        staff_control: z.boolean().optional(),
        volume_control: z.boolean().optional(),
        crossfade: z.boolean().optional(),
      },
      async ({ sound_zone_ids, staff_control, volume_control, crossfade }) => {
        const settings: Record<string, boolean> = {};
        if (staff_control !== undefined) settings.staffControl = staff_control;
        if (volume_control !== undefined) settings.volumeControl = volume_control;
        if (crossfade !== undefined) settings.crossfade = crossfade;
        if (Object.keys(settings).length === 0) return text("No settings provided to change.");
        const res = await graphql<{
          soundZoneUpdateSettings: { soundZones: Array<{ id: string; name: string }> };
        }>(Q.SOUND_ZONE_UPDATE_SETTINGS, {
          input: { soundZones: sound_zone_ids, settings },
        });
        const zones = res.data!.soundZoneUpdateSettings.soundZones;
        return text(
          `Updated ${zones.length} zone(s): ${Object.entries(settings).map(([k, v]) => `${k}=${v}`).join(", ")}`
        );
      }
    );

    tool(
      "account_remove_user",
      "Remove a user from an account (operator-only). Get the user_id from list_account_users.",
      {
        account_id: z.string(),
        user_id: z.string().describe("The user ID to remove (from list_account_users)"),
      },
      async ({ account_id, user_id }) => {
        await graphql(Q.ACCOUNT_REMOVE_USER, {
          input: { accountId: account_id, userId: user_id },
        });
        return text(`Removed user ${user_id} from ${account_id}.`);
      }
    );

    tool(
      "account_update_user_roles",
      "Change a user's role on an account (operator-only). Get the user_id from list_account_users.",
      {
        account_id: z.string(),
        user_id: z.string().describe("The user ID (from list_account_users)"),
        role: z.enum(["ADMIN", "OWNER", "USER", "FINANCE", "CONTACT"]),
        contact: z.boolean().default(false).describe("Also mark as a primary contact"),
      },
      async ({ account_id, user_id, role, contact }) => {
        await graphql(Q.ACCOUNT_UPDATE_USER_ROLES, {
          input: { accountId: account_id, userId: user_id, role, contact },
        });
        return text(`Updated ${user_id}: role=${role}${contact ? ", contact" : ""}.`);
      }
    );
  }
}
