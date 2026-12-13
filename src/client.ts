export type FetchLike = typeof fetch;

export type MatchingStrategy = "last" | "all" | "frequency";

export type SearchScope = "subject" | "body" | "attachment_name" | "attachment_content" | "from" | "to";
export type SearchSort = "relevance" | "date_desc" | "date_asc";

/** Structured filters of OpenArchiver's advanced search (0.5.2+). List values are OR-combined
 * within one filter and AND-combined across filters. Address values accept `*@domain` and
 * `name@*` patterns. */
export interface SearchFilters {
  from?: string[];
  notFrom?: string[];
  /** Matches To, Cc or Bcc. */
  to?: string[];
  notTo?: string[];
  /** Only the Cc field, exact addresses (no patterns). OpenArchiver 0.7.0+ filters this
   * server-side; on older versions the client falls back, see {@link OpenArchiverClient.search}. */
  cc?: string[];
  /** Only the Bcc field, exact addresses (no patterns). Same version notes as `cc`. */
  bcc?: string[];
  /** Mailbox owner, i.e. the account an email was archived from. */
  mailboxes?: string[];
  /** Inclusive, UTC, yyyy-mm-dd. */
  dateFrom?: string;
  dateTo?: string;
  hasAttachments?: boolean;
}

export interface SearchParams extends SearchFilters {
  /** Optional when at least one filter is set (filter-only browsing). */
  keywords?: string;
  searchIn?: SearchScope[];
  sort?: SearchSort;
  page?: number;
  limit?: number;
  matchingStrategy?: MatchingStrategy;
}

const LIST_FILTERS = ["from", "notFrom", "to", "notTo", "cc", "bcc", "mailboxes"] as const;

/** True when at least one structured filter is set (searchIn/sort only shape a keyword search). */
export function hasSearchFilters(params: SearchFilters): boolean {
  return (
    LIST_FILTERS.some((key) => (params[key]?.length ?? 0) > 0) ||
    Boolean(params.dateFrom) ||
    Boolean(params.dateTo) ||
    params.hasAttachments !== undefined
  );
}

/** Build the `/search` query string. The API takes list filters comma-separated. */
export function buildSearchQuery(params: SearchParams): URLSearchParams {
  const query = new URLSearchParams();
  if (params.keywords?.trim()) query.set("keywords", params.keywords.trim());
  for (const key of LIST_FILTERS) {
    const values = params[key]?.map((v) => v.trim()).filter(Boolean);
    if (values?.length) query.set(key, values.join(","));
  }
  if (params.dateFrom) query.set("dateFrom", params.dateFrom);
  if (params.dateTo) query.set("dateTo", params.dateTo);
  if (params.hasAttachments !== undefined) query.set("hasAttachments", String(params.hasAttachments));
  if (params.searchIn?.length) query.set("searchIn", params.searchIn.join(","));
  if (params.sort) query.set("sort", params.sort);
  if (params.page != null) query.set("page", String(params.page));
  if (params.limit != null) query.set("limit", String(params.limit));
  if (params.matchingStrategy) query.set("matchingStrategy", params.matchingStrategy);
  return query;
}

/** Filter fields `/search/facets` can suggest values for. `mailboxes` = the archived account. */
export type SuggestField = "from" | "mailboxes";

export interface SearchAttachment {
  filename?: string;
  content?: string;
}

export interface SearchHit {
  id: string;
  from?: string;
  to?: string[];
  cc?: string[];
  bcc?: string[];
  subject?: string;
  body?: string;
  attachments?: SearchAttachment[];
  timestamp?: number;
}

export interface SearchResponse {
  hits: SearchHit[];
  total: number;
  page: number;
  limit: number;
  totalPages: number;
  processingTimeMs: number;
  /** Set by the client (never by the API) when the server could not apply the cc/bcc filters
   * itself (OpenArchiver before 0.7.0) and they were applied to this page of hits instead. */
  ccBccFallback?: { pageHits: number; kept: number };
}

/** An address the way the search index stores it: trimmed and lower-cased. */
const normalizeAddress = (value: string): string => value.trim().toLowerCase();

/** Does a hit satisfy the cc and bcc filters (any listed address in that one field)? */
export function matchesCcBcc(hit: SearchHit, params: Pick<SearchFilters, "cc" | "bcc">): boolean {
  const check = (wanted: string[] | undefined, actual: string[] | undefined) => {
    if (!wanted?.length) return true;
    const have = new Set((actual ?? []).map(normalizeAddress));
    return wanted.some((address) => have.has(normalizeAddress(address)));
  };
  return check(params.cc, hit.cc) && check(params.bcc, hit.bcc);
}

export interface EmailAttachment {
  id?: string;
  filename?: string;
  mimeType?: string;
  sizeBytes?: number;
  storagePath?: string;
  /** SHA-256 of the attachment content as stored by OpenArchiver. Not sent by the API up to at
   * least 0.7.0 (it is only in the database); read when a future version includes it. */
  contentHashSha256?: string | null;
}

/** The attachment's SHA-256 as lower-case hex, when the API sent a well-formed one. */
export function attachmentSha256(attachment: EmailAttachment): string | undefined {
  const value = attachment.contentHashSha256;
  return typeof value === "string" && /^[0-9a-f]{64}$/i.test(value.trim()) ? value.trim().toLowerCase() : undefined;
}

export interface EmailDetail {
  id: string;
  subject?: string;
  senderName?: string;
  senderEmail?: string;
  recipients?: { name?: string; email?: string }[];
  sentAt?: string;
  messageIdHeader?: string;
  path?: string;
  tags?: string[] | null;
  sizeBytes?: number;
  hasAttachments?: boolean;
  storagePath?: string;
  attachments?: EmailAttachment[];
  /** When OpenArchiver stored the email (ISO timestamp); differs from sentAt for imported mail. */
  archivedAt?: string;
  /** All emails of this email's thread (including itself), oldest first. */
  thread?: ThreadEmail[] | null;
  /** Raw RFC822 message, serialized as a Node Buffer (`{ type: "Buffer", data: number[] }`). */
  raw?: { type: "Buffer"; data: number[] } | null;
}

/** One thread member as embedded in `GET /archived-emails/{id}` (metadata only, no body). */
export interface ThreadEmail {
  id: string;
  subject?: string | null;
  sentAt?: string | null;
  senderName?: string | null;
  senderEmail?: string | null;
}

/** One line of a `/integrity/{id}` verification report: the email itself or one attachment. */
export interface IntegrityCheckResult {
  type: "email" | "attachment";
  id: string;
  filename?: string;
  isValid: boolean;
  /** Why the item failed; absent when `isValid` is true. */
  reason?: string;
  /** SHA-256 recorded at archival time. */
  storedHash: string;
  /** SHA-256 computed during this verification (empty when the file could not be read). */
  computedHash: string;
}

export interface DownloadResult {
  bytes: Buffer;
  contentType: string;
  filename: string;
}

export class OpenArchiverError extends Error {
  constructor(
    message: string,
    public readonly status?: number,
  ) {
    super(message);
    this.name = "OpenArchiverError";
  }
}

/** Extract `filename` from a Content-Disposition header value. */
export function parseContentDispositionFilename(value: string | null): string | undefined {
  if (!value) return undefined;
  const star = value.match(/filename\*=(?:UTF-8'')?"?([^";]+)"?/i);
  if (star) {
    try {
      return decodeURIComponent(star[1]);
    } catch {
      return star[1];
    }
  }
  const plain = value.match(/filename="?([^";]+)"?/i);
  return plain ? plain[1] : undefined;
}

const DEFAULT_NOT_FOUND = "Not found (404). The email id or storage path does not exist.";

function mapStatusToMessage(status: number, body: string, notFound = DEFAULT_NOT_FOUND): string {
  if (status === 401 || status === 403) {
    return `Authentication failed (${status}). Check OPENARCHIVER_API_KEY and that it has the required permissions (search:archive, read:archive).`;
  }
  if (status === 404) {
    return notFound;
  }
  if (status === 429) {
    return (
      "OpenArchiver's rate limit was hit (429) and did not clear within the retry budget " +
      "(OPENARCHIVER_RATE_LIMIT_WAIT_MS). Wait about a minute and try again, or make fewer calls."
    );
  }
  const detail = body.trim().slice(0, 300);
  return `OpenArchiver request failed (${status})${detail ? `: ${detail}` : ""}`;
}

/** Default cap for one response body. `get_email` embeds the raw .eml as a JSON number array
 * (~4 bytes per message byte), so this must comfortably fit large mails, not just metadata. */
export const DEFAULT_MAX_RESPONSE_BYTES = 256 * 1024 * 1024;
const ERROR_BODY_MAX_BYTES = 64 * 1024;

/**
 * Read a response body, but never more than `maxBytes`: a broken or hostile server (or a
 * proxy error page) must not be able to make the process buffer an unbounded body. Checks the
 * declared Content-Length up front and the actual (decoded) size while streaming.
 */
export async function readBounded(res: Response, maxBytes: number): Promise<Buffer> {
  const tooLarge = () =>
    new OpenArchiverError(
      `OpenArchiver response exceeds the ${maxBytes}-byte limit (OPENARCHIVER_MAX_RESPONSE_BYTES).`,
    );
  const declared = Number(res.headers.get("content-length"));
  if (Number.isFinite(declared) && declared > maxBytes) {
    await res.body?.cancel().catch(() => {});
    throw tooLarge();
  }
  if (!res.body) return Buffer.alloc(0);
  const reader = res.body.getReader();
  const chunks: Uint8Array[] = [];
  let size = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      size += value.byteLength;
      if (size > maxBytes) {
        await reader.cancel().catch(() => {});
        throw tooLarge();
      }
      chunks.push(value);
    }
  } finally {
    reader.releaseLock();
  }
  return Buffer.concat(chunks, size);
}

async function safeText(res: Response): Promise<string> {
  try {
    return (await readBounded(res, ERROR_BODY_MAX_BYTES)).toString("utf8");
  } catch {
    return "";
  }
}

/**
 * Encode an email id as one path segment. `encodeURIComponent` already escapes `/`, `%` and
 * `?`, but leaves `.` and `..` alone -- and URL parsing resolves those as dot segments, so
 * `/archived-emails/..` would silently hit `/api/v1/` instead of an email. Control characters
 * are never part of a real id and are rejected too.
 */
export function encodeEmailId(id: string): string {
  if (!id.trim() || id === "." || id === ".." || /[\u0000-\u001f\u007f]/.test(id)) {
    throw new OpenArchiverError(`Invalid email id ${JSON.stringify(id)}. Use an id returned by search_archive.`);
  }
  return encodeURIComponent(id);
}

/** How long to wait on a rate-limited (429) request, by default: OpenArchiver's limiter counts
 * per minute, so up to a minute is what it can take to clear. */
export const DEFAULT_RATE_LIMIT_WAIT_MS = 60_000;
const RATE_LIMIT_MAX_RETRIES = 4;
const RATE_LIMIT_FIRST_BACKOFF_MS = 2_000;

export interface RetryOptions {
  /** Total time one request may spend waiting on 429 answers; 0 turns retries off. */
  maxWaitMs?: number;
  /** Injectable for tests. */
  sleep?: (ms: number) => Promise<void>;
}

/**
 * How long a 429 asks to wait, in ms: `Retry-After` (seconds or an HTTP date), else the
 * `RateLimit-Reset` seconds that OpenArchiver's limiter (express-rate-limit) sends; undefined
 * when neither is usable.
 */
export function retryAfterMs(headers: Headers, now = Date.now()): number | undefined {
  const retryAfter = headers.get("retry-after")?.trim();
  if (retryAfter) {
    if (/^\d+$/.test(retryAfter)) return Number(retryAfter) * 1000;
    const date = Date.parse(retryAfter);
    if (!Number.isNaN(date)) return Math.max(0, date - now);
  }
  const reset = headers.get("ratelimit-reset")?.trim();
  if (reset && /^\d+$/.test(reset)) return Number(reset) * 1000;
  return undefined;
}

const defaultSleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

/** Thin client over the OpenArchiver REST API. `fetch` is injectable for testing. */
export class OpenArchiverClient {
  constructor(
    private readonly apiBase: string,
    private readonly apiKey: string,
    private readonly fetchImpl: FetchLike = fetch,
    private readonly timeoutMs = 30_000,
    private readonly maxResponseBytes = DEFAULT_MAX_RESPONSE_BYTES,
    private readonly retry: RetryOptions = {},
  ) {}

  private async json(res: Response): Promise<unknown> {
    const text = (await readBounded(res, this.maxResponseBytes)).toString("utf8");
    try {
      return JSON.parse(text);
    } catch {
      throw new OpenArchiverError("OpenArchiver returned a response that is not valid JSON.");
    }
  }

  async search(params: SearchParams): Promise<SearchResponse> {
    if (!params.keywords?.trim() && !hasSearchFilters(params)) {
      throw new OpenArchiverError(
        "Provide keywords, or at least one filter (from, to, notFrom, notTo, cc, bcc, mailboxes, dateFrom, dateTo, hasAttachments).",
      );
    }
    const wantsCcBcc = Boolean(params.cc?.length || params.bcc?.length);
    if (!wantsCcBcc || (await this.supportsCcBccFilters())) {
      return (await this.json(await this.request(`/search?${buildSearchQuery(params).toString()}`))) as SearchResponse;
    }

    // OpenArchiver before 0.7.0 ignores cc/bcc and would return unfiltered hits. Narrow the
    // server-side search with the `to` filter instead -- it matches To, Cc *or* Bcc, so it is a
    // superset of the cc/bcc match (if the caller set `to` too, that already narrows enough) --
    // and apply the exact cc/bcc check to the returned page here.
    const { cc, bcc, ...rest } = params;
    const serverParams: SearchParams = rest.to?.length ? rest : { ...rest, to: [...(cc ?? []), ...(bcc ?? [])] };
    const data = (await this.json(
      await this.request(`/search?${buildSearchQuery(serverParams).toString()}`),
    )) as SearchResponse;
    const pageHits = data.hits?.length ?? 0;
    const hits = (data.hits ?? []).filter((hit) => matchesCcBcc(hit, { cc, bcc }));
    return { ...data, hits, ccBccFallback: { pageHits, kept: hits.length } };
  }

  private ccBccProbe?: Promise<boolean>;

  /**
   * Whether the server applies the `cc`/`bcc` search filters (OpenArchiver 0.7.0+). There is no
   * version endpoint, so this probes once per client: 0.7.0+ refuses a wildcard in `cc` with 400
   * before searching, while older versions ignore the unknown parameter and answer 200. The
   * probe's date filter lies far in the future, so an old server's search is empty and cheap.
   */
  supportsCcBccFilters(): Promise<boolean> {
    this.ccBccProbe ??= (async () => {
      try {
        const res = await this.request("/search?keywords=probe&dateFrom=2999-01-01&cc=*&limit=1");
        await res.body?.cancel().catch(() => {});
        return false;
      } catch (err) {
        if (err instanceof OpenArchiverError && err.status === 400) return true;
        throw err;
      }
    })();
    // A failed probe (network, auth) must not be cached: the next search should try again.
    this.ccBccProbe.catch(() => (this.ccBccProbe = undefined));
    return this.ccBccProbe;
  }

  /**
   * Suggest values for a search filter from `/search/facets` (OpenArchiver 0.5.2+): up to 10
   * distinct values of the field among emails whose value matches `query`, most frequent first,
   * scoped to what the API key may search. An empty query gives the most common values overall.
   */
  async suggestValues(field: SuggestField, query = ""): Promise<string[]> {
    const params = new URLSearchParams({ field });
    if (query.trim()) params.set("query", query.trim());
    const res = await this.request(
      `/search/facets?${params.toString()}`,
      "Not found (404). This OpenArchiver version has no value suggestions (/search/facets needs 0.5.2+).",
    );
    const data = (await this.json(res)) as { values?: unknown };
    if (!Array.isArray(data?.values) || data.values.some((v) => typeof v !== "string")) {
      throw new OpenArchiverError(
        "Unexpected response from the OpenArchiver facets endpoint (expected a list of values).",
      );
    }
    return data.values as string[];
  }

  async getEmail(id: string): Promise<EmailDetail> {
    const res = await this.request(
      `/archived-emails/${encodeEmailId(id)}`,
      "Not found (404). No archived email with this id.",
    );
    return (await this.json(res)) as EmailDetail;
  }

  async checkIntegrity(id: string): Promise<IntegrityCheckResult[]> {
    const res = await this.request(
      `/integrity/${encodeEmailId(id)}`,
      "Not found (404). No archived email with this id.",
    );
    const data = await this.json(res);
    // The endpoint returns a bare array; anything else means the API changed under us,
    // and a clear error beats a downstream "results.filter is not a function".
    if (!Array.isArray(data)) {
      throw new OpenArchiverError(
        "Unexpected response from the OpenArchiver integrity endpoint (expected a list of results).",
      );
    }
    return data as IntegrityCheckResult[];
  }

  async download(path: string): Promise<DownloadResult> {
    // Since OpenArchiver 0.6.0 the download endpoint ties the path back to an archived email
    // the key's role actually covers, and answers 404 (not 403) when it does not -- deliberately,
    // so a path cannot be probed. Without this hint a scoped key looks like a wrong path.
    const res = await this.request(
      `/storage/download?path=${encodeURIComponent(path)}`,
      "Not found (404). The storage path does not exist, or this API key's role does not cover the " +
        "email it belongs to (OpenArchiver 0.6.0+ checks the individual record and answers 404 " +
        "rather than 403). Re-check the storagePath from get_email, and the key's permissions.",
    );
    const bytes = await readBounded(res, this.maxResponseBytes);
    const filename =
      parseContentDispositionFilename(res.headers.get("content-disposition")) ??
      path.split("/").pop() ??
      "download";
    return {
      bytes,
      contentType: res.headers.get("content-type") ?? "application/octet-stream",
      filename,
    };
  }

  /**
   * One API request, retried while OpenArchiver answers 429: each wait follows the server's
   * Retry-After / RateLimit-Reset (else 2 s, 4 s, 8 s, …), and all waits of one request together
   * stay within the retry budget. When the next wait would not fit, the 429 is reported.
   */
  private async request(pathAndQuery: string, notFound?: string): Promise<Response> {
    const budget = this.retry.maxWaitMs ?? DEFAULT_RATE_LIMIT_WAIT_MS;
    const sleep = this.retry.sleep ?? defaultSleep;
    let waited = 0;
    for (let attempt = 0; ; attempt++) {
      const res = await this.requestOnce(pathAndQuery);
      if (res.status === 429 && attempt < RATE_LIMIT_MAX_RETRIES) {
        // A small margin past the reset, so the retry does not land in the old window.
        const wait = (retryAfterMs(res.headers) ?? RATE_LIMIT_FIRST_BACKOFF_MS * 2 ** attempt) + 250;
        if (waited + wait <= budget) {
          await res.body?.cancel().catch(() => {});
          await sleep(wait);
          waited += wait;
          continue;
        }
      }
      return this.check(res, notFound);
    }
  }

  private async requestOnce(pathAndQuery: string): Promise<Response> {
    const url = `${this.apiBase}${pathAndQuery}`;
    let res: Response;
    try {
      res = await this.fetchImpl(url, {
        // Never follow redirects: fetch strips only `Authorization` on a cross-origin hop,
        // so a redirect (misconfigured proxy, compromised server) would forward X-API-KEY
        // to whatever host it points at.
        redirect: "manual",
        headers: { "X-API-KEY": this.apiKey },
        signal: AbortSignal.timeout(this.timeoutMs),
      });
    } catch (err) {
      const reason = err instanceof Error ? err.message : String(err);
      throw new OpenArchiverError(`Request to OpenArchiver failed: ${reason}`);
    }
    return res;
  }

  private async check(res: Response, notFound?: string): Promise<Response> {
    if (res.status >= 300 && res.status < 400) {
      await res.body?.cancel().catch(() => {});
      const location = res.headers.get("location");
      throw new OpenArchiverError(
        `OpenArchiver answered with a redirect (${res.status})${location ? ` to ${location}` : ""}. ` +
          "Redirects are not followed, so the API key is never sent to another URL. " +
          "Set OPENARCHIVER_BASE_URL to the final address of your instance (e.g. https:// instead of http://).",
        res.status,
      );
    }
    if (!res.ok) {
      throw new OpenArchiverError(
        mapStatusToMessage(res.status, await safeText(res), notFound),
        res.status,
      );
    }
    return res;
  }
}
