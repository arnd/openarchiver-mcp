import {
  attachmentSha256,
  type EmailAttachment,
  type EmailDetail,
  OpenArchiverError,
  type SearchHit,
  type SearchParams,
  type SearchResponse,
} from "./client.js";

/** Most emails one list_attachments call opens. Also the search page size: the SvelteKit proxy
 * in front of the API is known to fail on large responses, and every hit carries its body. */
export const MAX_ATTACHMENT_SCAN = 25;
export const DEFAULT_ATTACHMENT_SCAN = 20;
/** Parallel get_email requests: quick enough, and gentle on the rate limit and the proxy. */
const DETAIL_CONCURRENCY = 4;

/**
 * Which attachments to list. `mimeTypes` and `extensions` are alternatives (an attachment
 * matching either counts, so "images and PDFs" is one call); `minSize` applies on top.
 */
export interface AttachmentFilter {
  /** MIME type prefixes, e.g. "image/" or "application/pdf"; case-insensitive. */
  mimeTypes?: string[];
  /** File extensions, with or without the dot, e.g. "pdf" or ".jpg"; case-insensitive. */
  extensions?: string[];
  /** Minimum size in bytes; attachments of unknown size are left out when set. */
  minSize?: number;
}

export const normalizeExtension = (ext: string): string => ext.trim().toLowerCase().replace(/^\.+/, "");

/** The lower-cased extension of a filename, or "" when it has none. */
export function fileExtension(filename: string | undefined): string {
  const base = (filename ?? "").split(/[/\\]/).pop() ?? "";
  const dot = base.lastIndexOf(".");
  return dot > 0 ? base.slice(dot + 1).toLowerCase() : "";
}

function matchesExtension(filename: string | undefined, filter: AttachmentFilter): boolean {
  const ext = fileExtension(filename);
  return Boolean(ext) && (filter.extensions ?? []).some((e) => normalizeExtension(e) === ext);
}

/** Does one attachment pass the filter? */
export function matchesAttachmentFilter(attachment: EmailAttachment, filter: AttachmentFilter): boolean {
  const types = filter.mimeTypes?.map((t) => t.trim().toLowerCase()).filter(Boolean) ?? [];
  const exts = filter.extensions?.map(normalizeExtension).filter(Boolean) ?? [];
  if (types.length || exts.length) {
    const mime = (attachment.mimeType ?? "").toLowerCase().split(";")[0].trim();
    const byType = Boolean(mime) && types.some((t) => mime.startsWith(t));
    if (!byType && !matchesExtension(attachment.filename, { extensions: exts })) return false;
  }
  if (filter.minSize !== undefined) {
    return typeof attachment.sizeBytes === "number" && attachment.sizeBytes >= filter.minSize;
  }
  return true;
}

/**
 * Could a search hit hold a matching attachment? The hit names its attachments but gives no
 * type or size, so only an extension-only filter can rule an email out before opening it, and
 * only when every attachment of the hit has a name. Everything else is opened.
 */
export function hitMayMatch(hit: SearchHit, filter: AttachmentFilter): boolean {
  if (!filter.extensions?.length || filter.mimeTypes?.length) return true;
  const names = hit.attachments ?? [];
  if (names.length === 0 || names.some((a) => !a.filename)) return true;
  return names.some((a) => matchesExtension(a.filename, filter));
}

export interface AttachmentRow {
  emailId: string;
  sentAt?: string;
  sender?: string;
  filename?: string;
  mimeType?: string;
  sizeBytes?: number;
  sha256?: string;
  storagePath?: string;
}

export interface ListAttachmentsResult {
  rows: AttachmentRow[];
  search: Pick<SearchResponse, "total" | "page" | "totalPages" | "limit" | "ccBccFallback">;
  /** Emails on this search page. */
  pageHits: number;
  /** Emails opened with get_email. */
  opened: number;
  /** Emails left closed because none of their attachment names has a wanted extension. */
  skippedByName: number;
  /** Emails not opened because the rate limit did not clear; run the same page again later. */
  rateLimited: string[];
  /** Emails that could not be opened for another reason. */
  failed: { id: string; error: string }[];
}

export interface ListAttachmentsParams {
  /** keywords and search filters, as for search_archive; hasAttachments is always set. */
  search: Omit<SearchParams, "hasAttachments" | "page" | "limit">;
  filter: AttachmentFilter;
  page?: number;
  /** Emails per call (search page size); at most MAX_ATTACHMENT_SCAN. */
  pageSize?: number;
}

/** What list_attachments needs from the client: easy to fake in tests. */
export interface AttachmentSource {
  search(params: SearchParams): Promise<SearchResponse>;
  getEmail(id: string): Promise<EmailDetail>;
}

/**
 * One page of matching attachments: a search with hasAttachments=true, then get_email for
 * every hit that may match (see hitMayMatch), filtered per attachment. When the rate limit
 * does not clear, the emails not yet opened are reported instead of failing the whole page.
 */
export async function listAttachments(
  source: AttachmentSource,
  params: ListAttachmentsParams,
): Promise<ListAttachmentsResult> {
  const limit = Math.min(Math.max(1, params.pageSize ?? DEFAULT_ATTACHMENT_SCAN), MAX_ATTACHMENT_SCAN);
  const data = await source.search({ ...params.search, hasAttachments: true, page: params.page ?? 1, limit });
  const hits = data.hits ?? [];
  const toOpen = hits.filter((hit) => hitMayMatch(hit, params.filter));

  const details = new Map<string, EmailDetail>();
  const rateLimited: string[] = [];
  const failed: { id: string; error: string }[] = [];
  let next = 0;
  let stopped = false;
  const worker = async () => {
    while (next < toOpen.length) {
      const { id } = toOpen[next++];
      if (stopped) {
        rateLimited.push(id);
        continue;
      }
      try {
        details.set(id, await source.getEmail(id));
      } catch (err) {
        if (err instanceof OpenArchiverError && err.status === 429) {
          stopped = true;
          rateLimited.push(id);
        } else {
          failed.push({ id, error: err instanceof Error ? err.message : String(err) });
        }
      }
    }
  };
  await Promise.all(Array.from({ length: Math.min(DETAIL_CONCURRENCY, toOpen.length) }, worker));

  // Rows in search order (the requested sort), each email's attachments in their own order.
  const rows: AttachmentRow[] = [];
  for (const hit of toOpen) {
    const detail = details.get(hit.id);
    if (!detail) continue;
    for (const attachment of detail.attachments ?? []) {
      if (!matchesAttachmentFilter(attachment, params.filter)) continue;
      rows.push({
        emailId: detail.id ?? hit.id,
        sentAt: detail.sentAt,
        sender: detail.senderEmail || hit.from,
        filename: attachment.filename,
        mimeType: attachment.mimeType,
        sizeBytes: attachment.sizeBytes,
        sha256: attachmentSha256(attachment),
        storagePath: attachment.storagePath,
      });
    }
  }
  const order = new Map(hits.map((hit, index) => [hit.id, index]));
  rateLimited.sort((a, b) => (order.get(a) ?? 0) - (order.get(b) ?? 0));

  return {
    rows,
    search: {
      total: data.total,
      page: data.page,
      totalPages: data.totalPages,
      limit: data.limit,
      ccBccFallback: data.ccBccFallback,
    },
    pageHits: hits.length,
    opened: details.size,
    skippedByName: hits.length - toOpen.length,
    rateLimited,
    failed,
  };
}
