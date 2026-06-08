// Env vars are passed via claude_desktop_config.json or set manually.
// Do NOT use dotenv here — it prints to stdout which breaks the MCP stdio protocol.

const API_URL =
  process.env.SOUNDTRACK_API_URL || "https://api.soundtrackyourbrand.com/v2";
const API_TOKEN = process.env.SOUNDTRACK_API_TOKEN || "";

// Identify ourselves to the SYB API (helps their rate-limit/abuse tracking).
const VERSION = "1.1.0";
const USER_AGENT = `soundtrack-mcp/${VERSION}`;

if (!API_TOKEN) {
  console.error(
    "SOUNDTRACK_API_TOKEN not set. Add it to .env or set the environment variable."
  );
}

// Optional: scope to specific account IDs (comma-separated)
// When set, list_accounts returns only these accounts instead of paginating all.
// Example: SOUNDTRACK_ACCOUNT_IDS=QWNjb3VudCwsMWNqMTM3Ymp3MXMv,QWNjb3VudCwsMW1sbTJ0ZW52OWMv
const ACCOUNT_IDS_RAW = process.env.SOUNDTRACK_ACCOUNT_IDS || "";

export function getScopedAccountIds(): string[] | null {
  if (!ACCOUNT_IDS_RAW.trim()) return null;
  return ACCOUNT_IDS_RAW.split(",").map((id) => id.trim()).filter(Boolean);
}

export interface GraphQLError {
  message: string;
  path?: string[];
}

interface GraphQLResponse<T = unknown> {
  data?: T;
  errors?: GraphQLError[];
}

/** Error thrown for HTTP-level failures and (under errorPolicy "none") GraphQL errors. */
export class SoundtrackApiError extends Error {
  status?: number;
  errors?: GraphQLError[];
  constructor(message: string, status?: number, errors?: GraphQLError[]) {
    super(message);
    this.name = "SoundtrackApiError";
    this.status = status;
    this.errors = errors;
  }
}

// ── Concurrency limiter ──────────────────────────────────────────────────────
// The whole server shares ONE Soundtrack API token (and therefore one rate-limit
// budget) across every MCP session. Cap in-flight requests so bulk operations
// (e.g. splicing a 300-track playlist) don't stampede the API.
class Semaphore {
  private active = 0;
  private waiters: Array<() => void> = [];
  constructor(private readonly max: number) {}
  async acquire(): Promise<() => void> {
    if (this.active < this.max) {
      this.active++;
      return () => this.release();
    }
    return new Promise<() => void>((resolve) => {
      this.waiters.push(() => {
        this.active++;
        resolve(() => this.release());
      });
    });
  }
  private release(): void {
    this.active--;
    const next = this.waiters.shift();
    if (next) next();
  }
}

const MAX_CONCURRENCY = Number(process.env.SOUNDTRACK_MAX_CONCURRENCY || 3);
const limiter = new Semaphore(Number.isFinite(MAX_CONCURRENCY) ? MAX_CONCURRENCY : 3);

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

// Best-effort rate-limit budget tracking. The SYB token bucket starts at 3600
// and recovers ~50/sec; the API reports remaining budget per response.
let lastTokensAvailable = Number.POSITIVE_INFINITY;
const LOW_BUDGET_FLOOR = 300;

export interface GraphQLOptions {
  /** "none" (default) throws on GraphQL errors; "all" returns { data, errors }. */
  errorPolicy?: "none" | "all";
  timeoutMs?: number;
  retries?: number;
}

const DEFAULT_TIMEOUT_MS = 60_000;
const DEFAULT_RETRIES = 3;

export async function graphql<T = unknown>(
  query: string,
  variables?: Record<string, unknown>,
  options: GraphQLOptions = {}
): Promise<GraphQLResponse<T>> {
  const {
    errorPolicy = "none",
    timeoutMs = DEFAULT_TIMEOUT_MS,
    retries = DEFAULT_RETRIES,
  } = options;

  const release = await limiter.acquire();
  try {
    // Proactively pace when the shared budget is running low.
    if (lastTokensAvailable < LOW_BUDGET_FLOOR) {
      await sleep(500);
    }

    let attempt = 0;
    for (;;) {
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), timeoutMs);
      try {
        const response = await fetch(API_URL, {
          method: "POST",
          headers: {
            Authorization: `Basic ${API_TOKEN}`,
            "Content-Type": "application/json",
            Accept: "application/json",
            "User-Agent": USER_AGENT,
          },
          body: JSON.stringify({ query, variables }),
          signal: controller.signal,
        });

        const tokensHeader = response.headers.get(
          "x-ratelimiting-tokens-available"
        );
        if (tokensHeader != null) lastTokensAvailable = Number(tokensHeader);

        if (!response.ok) {
          const status = response.status;
          const bodyText = await response.text();
          if ((status === 429 || status >= 500) && attempt < retries) {
            const retryAfter = Number(response.headers.get("retry-after"));
            const backoff =
              retryAfter > 0
                ? retryAfter * 1000
                : Math.min(8000, 500 * 2 ** attempt);
            attempt++;
            await sleep(backoff);
            continue;
          }
          throw new SoundtrackApiError(
            `Soundtrack API HTTP ${status}: ${bodyText.slice(0, 500)}`,
            status
          );
        }

        const json = (await response.json()) as GraphQLResponse<T>;

        if (json.errors?.length && errorPolicy === "none") {
          const messages = json.errors.map((e) => e.message).join("; ");
          throw new SoundtrackApiError(
            `GraphQL error: ${messages}`,
            response.status,
            json.errors
          );
        }

        return json;
      } catch (err) {
        // Retry transient network failures and timeouts.
        const isAbort = err instanceof Error && err.name === "AbortError";
        const isNetwork = err instanceof TypeError;
        if ((isAbort || isNetwork) && attempt < retries) {
          attempt++;
          await sleep(Math.min(8000, 500 * 2 ** attempt));
          continue;
        }
        throw err;
      } finally {
        clearTimeout(timer);
      }
    }
  } finally {
    release();
  }
}

// Helper to extract nodes from Relay-style edges
export function extractNodes<T>(connection: {
  edges: Array<{ node: T }>;
}): T[] {
  return connection.edges.map((edge) => edge.node);
}

interface RelayPage<T> {
  edges: Array<{ node: T }>;
  pageInfo: { hasNextPage: boolean; endCursor: string | null };
}

/**
 * Walk a Relay connection to completion. `fetchPage` receives the cursor (null
 * on the first call) and must return one page. Stops at hasNextPage=false or a
 * safety cap to avoid runaway loops.
 */
export async function paginateConnection<T>(
  fetchPage: (after: string | null) => Promise<RelayPage<T>>,
  maxPages = 100
): Promise<T[]> {
  const all: T[] = [];
  let after: string | null = null;
  for (let i = 0; i < maxPages; i++) {
    const page = await fetchPage(after);
    if (page?.edges?.length) all.push(...page.edges.map((e) => e.node));
    if (!page?.pageInfo?.hasNextPage || !page.pageInfo.endCursor) break;
    after = page.pageInfo.endCursor;
  }
  return all;
}
