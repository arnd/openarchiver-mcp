import { convert as htmlToText } from "html-to-text";

import type { AttachmentFilter, ListAttachmentsResult } from "./attachments.js";
import {
  attachmentSha256,
  type EmailDetail,
  type IntegrityCheckResult,
  type SearchParams,
  type SearchResponse,
  type SuggestField,
  type ThreadEmail,
} from "./client.js";

/** Format an epoch-millis number or ISO string as an ISO timestamp; fall back to the raw value. */
export function formatDate(value: string | number | undefined | null): string {
  if (value == null || value === "") return "unknown";
  const date = typeof value === "number" ? new Date(value) : new Date(value);
  return Number.isNaN(date.getTime()) ? String(value) : date.toISOString();
}

/** Collapse whitespace and truncate to `maxLength` characters. */
export function snippet(text: string | undefined, maxLength = 200): string {
  if (!text) return "";
  const oneLine = text.replace(/\s+/g, " ").trim();
  return oneLine.length > maxLength ? `${oneLine.slice(0, maxLength)}…` : oneLine;
}

export function formatBytes(bytes: number | undefined): string {
  if (bytes == null) return "? B";
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

/** Readable size plus the exact byte count once they differ, e.g. "1.2 MB (1 234 567 bytes)":
 * the exact count is what a comparison with local files needs. */
export function formatSize(bytes: number | undefined): string {
  if (bytes == null || bytes < 1024) return formatBytes(bytes);
  return `${formatBytes(bytes)} (${bytes.toLocaleString("en-US").replace(/,/g, " ")} bytes)`;
}

/** One-line summary of the structured filters a search ran with, or "" when none were set.
 * Echoed above the results so the caller can see what the hit list is narrowed to. */
export function describeSearchFilters(params: SearchParams): string {
  const parts: string[] = [];
  const list = (label: string, values?: string[]) => {
    if (values?.length) parts.push(`${label} ${values.join(" | ")}`);
  };
  list("from", params.from);
  list("not from", params.notFrom);
  list("to", params.to);
  list("not to", params.notTo);
  list("cc", params.cc);
  list("bcc", params.bcc);
  list("mailbox", params.mailboxes);
  if (params.dateFrom || params.dateTo) {
    parts.push(`date ${params.dateFrom ?? "…"} – ${params.dateTo ?? "…"}`);
  }
  if (params.hasAttachments !== undefined) {
    parts.push(params.hasAttachments ? "with attachments" : "without attachments");
  }
  if (params.searchIn?.length) parts.push(`keywords in ${params.searchIn.join(", ")}`);
  if (params.sort) parts.push(`sorted ${params.sort}`);
  return parts.join("; ");
}

export function formatSearchResults(data: SearchResponse): string {
  const hits = data.hits ?? [];
  const limit = data.limit || hits.length || 1;
  const offset = ((data.page || 1) - 1) * limit;

  const fallback = data.ccBccFallback;
  if (fallback) {
    // The server ignored cc/bcc (OpenArchiver < 0.7.0); its total and page count describe the
    // broader To/Cc/Bcc search, so say what this page actually is instead of "x of total".
    const note =
      `Note: this OpenArchiver version (< 0.7.0) cannot filter by cc/bcc itself, so the filter was ` +
      `applied to this page only: ${fallback.kept} of ${fallback.pageHits} hit(s) on page ` +
      `${data.page}/${data.totalPages} match (the server matched ${data.total} by To/Cc/Bcc).` +
      (data.page < data.totalPages ? ` Request page ${data.page + 1} for more.` : "");
    if (hits.length === 0) return `No results on this page.\n${note}`;
    return `${note}\n\n${formatHits(hits, offset)}`;
  }

  if (hits.length === 0) {
    return `No results (total ${data.total ?? 0}).`;
  }

  const header = `Results ${offset + 1}–${offset + hits.length} of ${data.total} (page ${data.page}/${data.totalPages}):`;
  return `${header}\n\n${formatHits(hits, offset)}`;
}

function formatHits(hits: SearchResponse["hits"], offset: number): string {
  const blocks = hits.map((hit, index) => {
    const attachments = (hit.attachments ?? [])
      .map((a) => a.filename)
      .filter((name): name is string => Boolean(name));
    const lines = [
      `${offset + index + 1}. ${hit.subject || "(no subject)"}`,
      `   id: ${hit.id}`,
      `   from: ${hit.from || "?"}  →  ${(hit.to ?? []).join(", ") || "?"}`,
      `   date: ${formatDate(hit.timestamp)}`,
    ];
    if (hit.cc?.length) lines.splice(3, 0, `   cc: ${hit.cc.join(", ")}`);
    if (attachments.length > 0) {
      lines.push(`   attachments: ${attachments.join(", ")}`);
    }
    const preview = snippet(hit.body);
    if (preview) {
      lines.push(`   snippet: ${preview}`);
    }
    return lines.join("\n");
  });

  return blocks.join("\n\n");
}

/** Render value suggestions as a list ready to paste into the matching search filter. */
export function formatSuggestions(field: SuggestField, query: string, values: string[]): string {
  const what = field === "from" ? "sender addresses" : "mailboxes (archived accounts)";
  const matching = query.trim() ? ` matching "${query.trim()}"` : "";
  if (values.length === 0) {
    return `No ${what}${matching} found in the archive.`;
  }
  return [
    `${values.length} ${what}${matching}, most frequent first` +
      (values.length >= 10 ? " (top 10 only; type more to narrow)" : "") +
      ":",
    ...values.map((v) => `- ${v}`),
    "",
    `Use them as the \`${field}\` filter of search_archive.`,
  ].join("\n");
}

/** Max characters of the header block in get_email (long Received chains, ARC sets, …). */
export const HEADERS_MAX_CHARS = 20_000;
/** The same with `fullHeaders`, where no single header is shortened. */
export const FULL_HEADERS_MAX_CHARS = 100_000;
/** A header longer than this (whole folded line) is shortened, unless it is exempt. */
export const HEADER_LONG_CHARS = 500;
/** How much of a shortened header is kept. */
export const HEADER_KEEP_CHARS = 200;

/**
 * Headers that are the point of includeHeaders -- delivery path, authentication verdicts,
 * addressing and threading -- and are kept in full however long they are.
 */
const FULL_HEADERS = new Set([
  "received",
  "authentication-results",
  "arc-authentication-results",
  "received-spf",
  "return-path",
  "delivered-to",
  "x-original-to",
  "from",
  "sender",
  "reply-to",
  "to",
  "cc",
  "bcc",
  "subject",
  "date",
  "message-id",
  "in-reply-to",
  "references",
]);
const isFullHeader = (key: string) => FULL_HEADERS.has(key) || key.startsWith("list-");

/** Signature headers: every tag (d=, s=, h=, bh=, t=, …) is kept, only long base64 payloads (b=,
 * DKIM2's signature in s=) are shortened. They prove nothing in text form, but tags do. */
const SIGNATURE_HEADERS = new Set(["dkim-signature", "dkim2-signature", "arc-seal", "arc-message-signature"]);
/** A base64 run, possibly folded over several lines. */
const BASE64_RUN = /[A-Za-z0-9+/=]+(?:\n[ \t]+[A-Za-z0-9+/=]+)*/g;
const BASE64_MIN_CHARS = 64;
const BASE64_KEEP_CHARS = 16;

const truncated = (count: number) => `… [${count} chars truncated]`;

/**
 * Shorten one header (`line` is the whole folded header, `key` its lower-cased name) for the
 * context window, without losing what makes it useful; see FULL_HEADERS and SIGNATURE_HEADERS.
 * Any other header over HEADER_LONG_CHARS (spam-filter state, provider reports, …: mostly opaque
 * base64) keeps its first HEADER_KEEP_CHARS characters, so its name and kind stay visible.
 */
export function shortenHeader(key: string, line: string): string {
  if (isFullHeader(key)) return line;
  if (SIGNATURE_HEADERS.has(key)) {
    return line.replace(BASE64_RUN, (run) => {
      const chars = run.replace(/\s+/g, "");
      if (chars.length < BASE64_MIN_CHARS) return run;
      return chars.slice(0, BASE64_KEEP_CHARS) + truncated(chars.length - BASE64_KEEP_CHARS);
    });
  }
  if (line.length <= HEADER_LONG_CHARS) return line;
  return line.slice(0, HEADER_KEEP_CHARS).trimEnd() + " " + truncated(line.length - HEADER_KEEP_CHARS);
}

/**
 * The original header block, one header per entry as it appeared in the message (folded
 * continuation lines kept), in the original order -- so Received chains read top (last hop)
 * to bottom (first hop). Long opaque values are shortened (see shortenHeader) unless `full` is
 * set. The block is cut at `maxChars` on a header boundary, saying how many were left out.
 */
export function formatHeaderLines(
  lines: readonly { key?: string; line: string }[],
  options: { full?: boolean; maxChars?: number } = {},
): string {
  const full = options.full ?? false;
  const maxChars = options.maxChars ?? (full ? FULL_HEADERS_MAX_CHARS : HEADERS_MAX_CHARS);
  const out: string[] = [];
  let used = 0;
  let shortened = 0;
  for (const { key, line } of lines) {
    const original = line.replace(/\r\n/g, "\n");
    const text = full ? original : shortenHeader((key ?? original.split(":", 1)[0]).trim().toLowerCase(), original);
    if (text !== original) shortened++;
    if (used + text.length > maxChars && out.length > 0) {
      out.push(`… ${lines.length - out.length} more header(s) left out (over ${maxChars} characters).`);
      break;
    }
    out.push(text);
    used += text.length + 1;
  }
  if (shortened > 0) {
    out.push(`(${shortened} long header value(s) shortened; fullHeaders: true shows them in full.)`);
  }
  return out.join("\n");
}

export interface Address {
  name?: string;
  email?: string;
}

/** The address lists of a parsed message (mailparser's AddressObject, structurally). */
interface ParsedAddressObject {
  value: { name?: string; address?: string; group?: { name?: string; address?: string }[] }[];
}

/** Flatten a parsed To/Cc/Bcc header (one object, several, or absent) into addresses,
 * including the members of address groups. */
export function parsedAddresses(field: ParsedAddressObject | ParsedAddressObject[] | undefined): Address[] {
  const objects = field === undefined ? [] : Array.isArray(field) ? field : [field];
  return objects
    .flatMap((o) => o.value ?? [])
    .flatMap((v) => (v.group ? v.group : [v]))
    .filter((v) => v.address)
    .map((v) => ({ name: v.name || undefined, email: v.address }));
}

export interface SplitRecipients {
  to: Address[];
  cc: Address[];
  bcc: Address[];
}

/**
 * Split recipients into To, Cc and Bcc. The API's `recipients` is To, Cc and Bcc concatenated
 * without a type, so the fields come from the parsed message headers; a recipient the API knows
 * but the headers do not name can only be a Bcc (e.g. from journaling or the sender's own copy),
 * and is listed there rather than dropped.
 */
export function splitRecipients(
  apiRecipients: readonly Address[] | undefined,
  headers: { to: Address[]; cc: Address[]; bcc: Address[] },
): SplitRecipients {
  const key = (a: Address) => (a.email ?? "").trim().toLowerCase();
  const named = new Set([...headers.to, ...headers.cc, ...headers.bcc].map(key));
  const extra = (apiRecipients ?? []).filter((r) => r.email && !named.has(key(r)));
  const seen = new Set<string>();
  const bcc = [...headers.bcc, ...extra].filter((a) => !seen.has(key(a)) && seen.add(key(a)));
  return { to: headers.to, cc: headers.cc, bcc };
}

const addressText = (list: readonly Address[]) =>
  list
    .map((r) => (r.name ? `${r.name} <${r.email ?? ""}>` : r.email))
    .filter(Boolean)
    .join(", ");

export interface FormatEmailOptions {
  /** Pre-rendered original header block (see formatHeaderLines), shown before the body. */
  headers?: string;
  /** To/Cc/Bcc split from the message headers; without it the API's combined list is shown. */
  recipients?: SplitRecipients;
}

/** Render a single email's metadata, attachment list, and body. */
export function formatEmail(detail: EmailDetail, body: string, options: FormatEmailOptions = {}): string {
  const { headers, recipients } = options;
  const from = detail.senderName
    ? `${detail.senderName} <${detail.senderEmail ?? ""}>`
    : detail.senderEmail || "?";
  // Without the raw message To, Cc and Bcc cannot be told apart, so say so rather than call all To.
  const recipientLines = recipients
    ? [
        `To: ${addressText(recipients.to) || "?"}`,
        ...(recipients.cc.length ? [`Cc: ${addressText(recipients.cc)}`] : []),
        ...(recipients.bcc.length ? [`Bcc: ${addressText(recipients.bcc)}`] : []),
      ]
    : [`Recipients (To/Cc/Bcc): ${addressText(detail.recipients ?? []) || "?"}`];
  const tags = detail.tags && detail.tags.length > 0 ? detail.tags.join(", ") : "—";

  const lines = [
    `Subject: ${detail.subject || "(no subject)"}`,
    `From: ${from}`,
    ...recipientLines,
    `Date: ${formatDate(detail.sentAt)}`,
    ...(detail.archivedAt ? [`Archived: ${formatDate(detail.archivedAt)}`] : []),
    `Folder: ${detail.path || "?"}    Tags: ${tags}`,
    `Message-ID: ${detail.messageIdHeader || "?"}`,
    `Size: ${formatBytes(detail.sizeBytes)}`,
  ];

  const attachments = detail.attachments ?? [];
  if (attachments.length > 0) {
    lines.push("", `Attachments (${attachments.length}):`);
    attachments.forEach((a, index) => {
      lines.push(
        `  [${index}] ${a.filename || "(unnamed)"} — ${a.mimeType || "?"}, ${formatSize(a.sizeBytes)}`,
        `      storagePath: ${a.storagePath ?? "?"}`,
      );
      const sha256 = attachmentSha256(a);
      if (sha256) lines.push(`      sha256: ${sha256}`);
    });
  } else {
    lines.push("", "Attachments: none");
  }

  const thread = formatThread(detail.thread, detail.id, detail.subject);
  if (thread) lines.push("", thread);

  if (headers !== undefined) {
    lines.push("", "--- Headers ---", headers.trim() || "(raw message not available)");
  }

  lines.push("", "--- Body ---", body.trim() || "(no text body)");
  return lines.join("\n");
}

/** Max thread members listed in get_email; longer threads show a window around the open email. */
export const THREAD_MAX_ENTRIES = 20;

const REPLY_PREFIX = /^\s*((re|aw|antw|fw|fwd|wg|sv|vs|tr)(\s*\[\d+\])?\s*:\s*)+/i;

/** Subject without reply/forward prefixes, whitespace-collapsed and lower-cased, for comparison. */
export function baseSubject(subject: string | null | undefined): string {
  return (subject ?? "").replace(REPLY_PREFIX, "").replace(/\s+/g, " ").trim().toLowerCase();
}

function shortDate(value: string | null | undefined): string {
  if (!value) return "????-??-?? ??:??";
  const date = new Date(value);
  return Number.isNaN(date.getTime()) ? value : date.toISOString().slice(0, 16).replace("T", " ");
}

/**
 * Compact thread overview for get_email: one line per member (date, sender, id), oldest first,
 * with the open email marked. References only -- bodies are one get_email call away, and fetching
 * them all would download every member's raw .eml. To keep the context cost small, the subject is
 * shown only where it differs from the open email's beyond Re:/AW:/Fwd: prefixes, and threads
 * longer than THREAD_MAX_ENTRIES show a window around the open email plus a count of the rest.
 * Returns "" for a single-message thread or when the API sent no thread.
 */
export function formatThread(
  thread: ThreadEmail[] | null | undefined,
  currentId: string,
  currentSubject?: string,
): string {
  if (!Array.isArray(thread) || thread.length <= 1) return "";
  const members = [...thread].sort((a, b) => (a.sentAt ?? "").localeCompare(b.sentAt ?? ""));
  const total = members.length;
  const current = Math.max(0, members.findIndex((m) => m.id === currentId));
  const start =
    total <= THREAD_MAX_ENTRIES
      ? 0
      : Math.min(Math.max(0, current - Math.floor(THREAD_MAX_ENTRIES / 2)), total - THREAD_MAX_ENTRIES);
  const end = Math.min(total, start + THREAD_MAX_ENTRIES);
  const base = baseSubject(currentSubject);

  const lines = [`Thread (${total} messages, oldest first; open one with get_email):`];
  if (start > 0) {
    lines.push(`    … ${start} earlier, oldest ${shortDate(members[0].sentAt).slice(0, 10)}`);
  }
  for (let i = start; i < end; i++) {
    const m = members[i];
    const marker = i === current ? "→" : " ";
    const sender = m.senderName?.trim() || m.senderEmail?.trim() || "?";
    const subject = baseSubject(m.subject) === base ? "" : `  "${m.subject?.trim() || "(no subject)"}"`;
    const self = i === current ? "  (this email)" : "";
    lines.push(`${marker} ${i + 1}. ${shortDate(m.sentAt)}  ${sender}${subject}  id: ${m.id}${self}`);
  }
  if (end < total) {
    lines.push(`    … ${total - end} later, newest ${shortDate(members[total - 1].sentAt).slice(0, 10)}`);
  }
  return lines.join("\n");
}

export type AttachmentKind = "text" | "image" | "blob" | "too_large";

/** Decide how an attachment should be returned over MCP based on type and size. */
export function classifyAttachment(
  mimeType: string,
  sizeBytes: number,
  maxBytes: number,
): AttachmentKind {
  if (sizeBytes > maxBytes) return "too_large";
  const mt = (mimeType || "").toLowerCase().split(";")[0].trim();
  if (mt.startsWith("image/")) return "image";
  if (isTextual(mt)) return "text";
  return "blob";
}

function isTextual(mimeType: string): boolean {
  return (
    mimeType.startsWith("text/") ||
    mimeType === "message/rfc822" ||
    mimeType === "application/json" ||
    mimeType === "application/xml" ||
    mimeType.endsWith("+json") ||
    mimeType.endsWith("+xml")
  );
}

/**
 * Reduce an attachment filename to a safe basename: drop any directory
 * components and characters that could enable path traversal, so the server can
 * never be tricked into writing outside its own managed temp directory.
 */
export function safeAttachmentFilename(name: string | undefined): string {
  const base = (name ?? "").split(/[/\\]/).pop() ?? "";
  const cleaned = base
    .replace(/[^A-Za-z0-9._-]/g, "_") // conservative charset
    .replace(/^[.]+/, "") // no leading dots (".." / hidden files)
    .slice(0, 200);
  return cleaned || "attachment";
}

/**
 * HTML-to-text fallback for emails that only have an HTML part. Delegates to the
 * well-tested `html-to-text` parser (already in our tree via mailparser) rather
 * than hand-rolled regexes, which can't safely handle HTML's many corner cases.
 */
export function stripHtml(html: string): string {
  return htmlToText(html, {
    wordwrap: false,
    selectors: [
      { selector: "img", format: "skip" },
      { selector: "a", options: { ignoreHref: true } },
    ],
  })
    .replace(/ /g, " ") // normalize &nbsp; to a plain space
    .trim();
}

/**
 * Render an integrity report. The verdict goes first — that is the whole point of
 * the call — and full hashes are only spelled out for items that failed, so a
 * clean report stays short; `showHashes` adds the stored hash of every passing item.
 */
export function formatIntegrityResults(
  id: string,
  results: IntegrityCheckResult[],
  options: { showHashes?: boolean } = {},
): string {
  if (results.length === 0) {
    return `Integrity check for ${id}: no items returned by OpenArchiver.`;
  }

  const failed = results.filter((r) => !r.isValid);
  const verdict =
    failed.length === 0
      ? `PASSED — all ${results.length} item(s) match their archived SHA-256 hash.`
      : `FAILED — ${failed.length} of ${results.length} item(s) do not match their archived SHA-256 hash.`;

  const lines = [`Integrity check for ${id}: ${verdict}`, ""];

  for (const result of results) {
    const label =
      result.type === "attachment"
        ? `attachment ${result.filename || "(unnamed)"} [${result.id}]`
        : `email [${result.id}]`;
    lines.push(`  ${result.isValid ? "✓" : "✗"} ${label}`);
    if (!result.isValid) {
      lines.push(
        `      reason:   ${result.reason || "unknown"}`,
        `      stored:   ${result.storedHash || "(none)"}`,
        `      computed: ${result.computedHash || "(unreadable)"}`,
      );
    } else if (options.showHashes) {
      lines.push(`      sha256:   ${result.storedHash || "(none)"}`);
    }
  }

  return lines.join("\n");
}

/** One-line summary of an attachment filter, e.g. "type image/ | application/pdf or extension .pdf; at least 1.0 MB". */
export function describeAttachmentFilter(filter: AttachmentFilter): string {
  const kinds: string[] = [];
  if (filter.mimeTypes?.length) kinds.push(`type ${filter.mimeTypes.join(" | ")}`);
  if (filter.extensions?.length) {
    kinds.push(`extension ${filter.extensions.map((e) => `.${e.trim().replace(/^\.+/, "")}`).join(" | ")}`);
  }
  const parts = kinds.length ? [kinds.join(" or ")] : [];
  if (filter.minSize !== undefined) parts.push(`at least ${formatSize(filter.minSize)}`);
  return parts.join("; ");
}

/** The Meilisearch hit cap: totals stop here and later pages come back empty. */
const SEARCH_TOTAL_CAP = 1000;

/**
 * Render one list_attachments page: a header saying which emails were scanned, one line per
 * attachment (date | sender | email id | filename | type | size [| sha256] [| storagePath]),
 * then what was left out and how to go on.
 */
export function formatAttachmentList(
  result: ListAttachmentsResult,
  options: { filter?: string; showStoragePath?: boolean } = {},
): string {
  const { search, rows } = result;
  const page = search.page || 1;
  const offset = (page - 1) * (search.limit || result.pageHits || 1);
  const scope = options.filter ? ` matching ${options.filter}` : "";
  if (result.pageHits === 0) {
    return page > 1
      ? `No emails with attachments on page ${page} (of ${search.totalPages}).`
      : "No emails with attachments match these filters.";
  }

  const lines = [
    `${rows.length} attachment(s)${scope} in emails ${offset + 1}–${offset + result.pageHits} of ` +
      `${search.total}${search.total >= SEARCH_TOTAL_CAP ? "+" : ""} with attachments (page ${page}/${search.totalPages}).`,
  ];
  if (rows.length) {
    lines.push("", "date | from | email id | filename | type | size | sha256" + (options.showStoragePath ? " | storagePath" : ""));
    for (const r of rows) {
      const cells = [
        r.sentAt ? formatDate(r.sentAt).slice(0, 10) : "?",
        r.sender || "?",
        r.emailId,
        r.filename || "(unnamed)",
        r.mimeType || "?",
        formatSize(r.sizeBytes),
        r.sha256 ?? "-",
      ];
      if (options.showStoragePath) cells.push(r.storagePath ?? "?");
      lines.push(cells.join(" | "));
    }
  }

  const notes: string[] = [];
  if (result.skippedByName) {
    notes.push(`${result.skippedByName} email(s) skipped without opening: no attachment name has a wanted extension.`);
  }
  if (rows.length && rows.every((r) => !r.sha256)) {
    notes.push("This OpenArchiver version does not send attachment hashes; check_integrity with showHashes gives them per email.");
  }
  if (result.failed.length) {
    notes.push(`${result.failed.length} email(s) could not be read: ` + result.failed.map((f) => `${f.id} (${f.error})`).join("; "));
  }
  if (result.rateLimited.length) {
    notes.push(
      `Rate limit: ${result.rateLimited.length} email(s) not checked, run page ${page} again in a minute: ` +
        result.rateLimited.join(", "),
    );
  }
  if (search.ccBccFallback) {
    notes.push("cc/bcc were applied to this page only (OpenArchiver < 0.7.0), so it may hold fewer emails.");
  }
  if (page < search.totalPages) {
    notes.push(`More: page ${page + 1}.`);
  }
  if (search.total >= SEARCH_TOTAL_CAP) {
    notes.push(
      `The search index stops counting at ${SEARCH_TOTAL_CAP} hits and serves no pages beyond them: ` +
        "narrow the date range (dateFrom/dateTo) or the senders to reach older emails.",
    );
  }
  if (notes.length) lines.push("", ...notes);
  return lines.join("\n");
}
