import type { EmailAttachment, EmailDetail, SearchAttachment, SearchParams, SearchResponse } from "./client.js";

/**
 * Attachment text for get_email.
 *
 * OpenArchiver keeps the text it extracts from attachments only in its search index: the email
 * detail endpoint and the database carry none (checked against 0.7.0). The index document of an
 * email has the email id as its primary key, but `/search` cannot filter by id. It can filter by
 * the two fields the index copies from the same database row as the detail response: the sender
 * address (`from`) and the sent time (`timestamp`, filterable by UTC day). Searching for exactly
 * that sender on exactly that day is therefore certain to include the email, if it is indexed at
 * all, and the hit is then picked by comparing ids. Only a sender with more emails with attachments
 * on one day than get_email scans (LOOKUP_PAGE_SIZE × LOOKUP_MAX_PAGES) can make it miss, and the
 * output says so.
 */

/** Characters of one attachment's text in the get_email overview. */
export const ATTACHMENT_TEXT_MAX_CHARS = 10_000;
/** Characters of all attachment texts together in the get_email overview. */
export const ATTACHMENT_TEXT_TOTAL_CHARS = 40_000;
/** Characters of one attachment's text when it is read on its own (attachmentIndex). */
export const ATTACHMENT_TEXT_SLICE_CHARS = 40_000;
/** Hits per lookup page. Small, because every hit carries its whole body and attachment texts. */
export const LOOKUP_PAGE_SIZE = 10;
/** Lookup pages searched before giving up. */
export const LOOKUP_MAX_PAGES = 5;
/** OpenArchiver's default INDEXING_MAX_TEXT_BYTES: it cuts every text to this many UTF-8 bytes,
 * silently. A text this close to it was most likely cut. */
const INDEX_TEXT_CAP_BYTES = 1_000_000;

/** What the lookup needs from the client: easy to fake in tests. */
export interface IndexSearch {
  search(params: SearchParams): Promise<SearchResponse>;
}

export type IndexLookup = { found: true; attachments: SearchAttachment[] } | { found: false; reason: string };

/** The search that is certain to include this email, or why there is none. */
export function lookupParams(detail: EmailDetail): { params: SearchParams; scope: string } | { reason: string } {
  const sent = detail.sentAt ? new Date(detail.sentAt) : undefined;
  if (!sent || Number.isNaN(sent.getTime())) {
    return { reason: "the email has no sent date to look it up in the search index by" };
  }
  const day = sent.toISOString().slice(0, 10);
  const params: SearchParams = { dateFrom: day, dateTo: day, sort: "date_asc" };
  if (detail.hasAttachments === true) params.hasAttachments = true;
  // The API reads `*` as a wildcard and splits filter values at commas; an address with either
  // (or none at all) would not match itself, so the day alone has to do.
  const sender = detail.senderEmail?.trim();
  if (sender && !/[*,]/.test(sender)) {
    params.from = [sender];
    return { params, scope: `sender ${sender} on ${day}` };
  }
  return { params, scope: `${day} (any sender)` };
}

/**
 * Find the email's search-index document and return its attachment texts. Never throws: a failed
 * or fruitless search comes back as a reason, so get_email can still answer.
 */
export async function lookupIndexedAttachments(source: IndexSearch, detail: EmailDetail): Promise<IndexLookup> {
  const lookup = lookupParams(detail);
  if ("reason" in lookup) return { found: false, reason: lookup.reason };
  const wanted = detail.id.trim().toLowerCase();
  let scanned = 0;
  try {
    for (let page = 1; page <= LOOKUP_MAX_PAGES; page++) {
      const data = await source.search({ ...lookup.params, page, limit: LOOKUP_PAGE_SIZE });
      const hits = data.hits ?? [];
      const hit = hits.find((h) => typeof h.id === "string" && h.id.trim().toLowerCase() === wanted);
      if (hit) return { found: true, attachments: Array.isArray(hit.attachments) ? hit.attachments : [] };
      scanned += hits.length;
      if (hits.length < LOOKUP_PAGE_SIZE || page >= (data.totalPages ?? page)) {
        return {
          found: false,
          reason: `the search index has no entry for this email (${scanned} hit${scanned === 1 ? "" : "s"} for ${lookup.scope}; not indexed yet, or the index is incomplete)`,
        };
      }
    }
  } catch (err) {
    return { found: false, reason: `the search failed: ${err instanceof Error ? err.message : String(err)}` };
  }
  return {
    found: false,
    reason: `not among the first ${scanned} search hits for ${lookup.scope}; that is more emails with attachments than get_email scans`,
  };
}

/** One attachment with the text the index holds for it. */
export interface AttachmentText {
  /** Position in get_email's attachment list; index-only texts are numbered after the list. */
  index: number;
  filename: string;
  mimeType?: string;
  /** False for a text the index holds under a name the attachment list does not have (e.g.
   * archives stored as the original .eml, which have no attachment records). */
  listed: boolean;
  /** Normalized text; undefined when the index has no entry for this attachment. */
  text?: string;
  /** Another attachment has the same name and a different, non-empty text. Same-named texts are
   * paired in order, which OpenArchiver does not guarantee, so these could be swapped. */
  sharedName: boolean;
  /** The text is as long as the index keeps by default, so it was most likely cut there. */
  cappedByIndex: boolean;
}

/** Line ends unified, trailing blanks dropped, runs of blank lines shortened, ends trimmed. The
 * same input always gives the same text, so offsets stay valid across calls. */
export function normalizeExtractedText(text: string): string {
  return text
    .replace(/\r\n?/g, "\n")
    .replace(/[ \t\f\v ]+$/gm, "")
    .replace(/\n{3,}/g, "\n\n")
    .trim();
}

/**
 * Pair the attachment list with the index's texts. The index names each text only by filename
 * and drops attachments whose extraction failed, so the pairing is by name: the k-th attachment of
 * a name gets the k-th text of that name. Both lists come from the same database query, so the
 * order agrees in practice (verified on a live archive), but no ORDER BY guarantees it. Texts no
 * listed attachment claims are appended.
 */
export function matchAttachmentTexts(listed: EmailAttachment[], indexed: SearchAttachment[]): AttachmentText[] {
  const used = new Array<boolean>(indexed.length).fill(false);
  const entry = (raw: string | undefined) => ({
    text: typeof raw === "string" ? normalizeExtractedText(raw) : undefined,
    cappedByIndex: typeof raw === "string" && Buffer.byteLength(raw, "utf8") > INDEX_TEXT_CAP_BYTES - 4,
  });

  const result: AttachmentText[] = listed.map((attachment, index) => {
    const name = attachment.filename ?? "";
    const j = indexed.findIndex((candidate, k) => !used[k] && (candidate.filename ?? "") === name);
    if (j >= 0) used[j] = true;
    return {
      index,
      filename: attachment.filename || "(unnamed)",
      mimeType: attachment.mimeType,
      listed: true,
      sharedName: false,
      ...(j >= 0 ? entry(indexed[j].content) : { text: undefined, cappedByIndex: false }),
    };
  });
  indexed.forEach((candidate, k) => {
    if (used[k]) return;
    const name = candidate.filename ?? "";
    result.push({
      index: result.length,
      filename: name || "(unnamed)",
      listed: false,
      sharedName: false,
      ...entry(candidate.content),
    });
  });
  // Flag a name only where a swap would show: two or more different texts under it. Same-named
  // signature images (image001.png, …) mostly have no text, and those need no warning.
  const textsByName = new Map<string, Set<string>>();
  for (const e of result) {
    if (!e.text) continue;
    const texts = textsByName.get(e.filename) ?? new Set<string>();
    texts.add(e.text);
    textsByName.set(e.filename, texts);
  }
  for (const e of result) e.sharedName = Boolean(e.text) && (textsByName.get(e.filename)?.size ?? 0) > 1;
  return result;
}

/** End of a slice that does not split a surrogate pair. */
function safeEnd(text: string, end: number): number {
  if (end <= 0 || end >= text.length) return Math.max(0, Math.min(end, text.length));
  const code = text.charCodeAt(end - 1);
  return code >= 0xd800 && code <= 0xdbff ? end - 1 : end;
}

/** Start of a slice that does not begin with the second half of a surrogate pair. */
function safeStart(text: string, start: number): number {
  if (start <= 0 || start >= text.length) return Math.max(0, start);
  const code = text.charCodeAt(start);
  return code >= 0xdc00 && code <= 0xdfff ? start - 1 : start;
}

function heading(entry: AttachmentText, detail: string): string {
  const type = entry.mimeType ? ` (${entry.mimeType})` : "";
  const where = entry.listed ? "" : " — only in the search index, not in the attachment list";
  return `### [${entry.index}] ${entry.filename}${type}${where}${detail ? ` — ${detail}` : ""}`;
}

function notes(entry: AttachmentText): string[] {
  const lines: string[] = [];
  if (entry.sharedName) {
    lines.push(
      "(Other attachments have this name, with different text. The search index tells them apart only by order, " +
        "which OpenArchiver does not guarantee, so in rare cases their texts may be swapped.)",
    );
  }
  if (entry.cappedByIndex) {
    lines.push("(The search index keeps at most 1 MB of text per attachment by default; this text most likely ends there.)");
  }
  return lines;
}

function noText(entry: AttachmentText): string {
  return entry.text === undefined
    ? "(no text in the search index — extraction failed, or the attachment was not indexed)"
    : "(no text extracted — e.g. an image, or a scan without OCR)";
}

const continueHint = (index: number, offset: number) =>
  `continue with attachmentIndex: ${index}, attachmentTextOffset: ${offset}`;

/** The attachment-text section of a full get_email answer, cut per attachment and in total. */
export function formatAttachmentTexts(
  entries: AttachmentText[],
  limits: { perAttachment?: number; total?: number } = {},
): string {
  const perAttachment = limits.perAttachment ?? ATTACHMENT_TEXT_MAX_CHARS;
  let remaining = limits.total ?? ATTACHMENT_TEXT_TOTAL_CHARS;
  const lines = [
    "--- Attachment text ---",
    `(Extracted by OpenArchiver for its search index. Up to ${perAttachment} characters per attachment and ${limits.total ?? ATTACHMENT_TEXT_TOTAL_CHARS} in all; cut texts say where to continue.)`,
  ];
  if (entries.length === 0) lines.push("", "(the search index holds no attachment texts for this email)");
  for (const entry of entries) {
    const text = entry.text ?? "";
    lines.push("");
    if (!text) {
      lines.push(heading(entry, ""), noText(entry), ...notes(entry));
      continue;
    }
    const budget = Math.min(perAttachment, remaining);
    if (budget <= 0) {
      lines.push(
        heading(entry, `${text.length} characters`),
        `(not shown: the ${limits.total ?? ATTACHMENT_TEXT_TOTAL_CHARS}-character total is used up; read it with attachmentIndex: ${entry.index})`,
        ...notes(entry),
      );
      continue;
    }
    const end = safeEnd(text, budget);
    remaining -= end;
    lines.push(heading(entry, `${text.length} characters`), ...notes(entry), text.slice(0, end));
    if (end < text.length) {
      lines.push(`… [cut after ${end} of ${text.length} characters; ${continueHint(entry.index, end)}]`);
    }
  }
  return lines.join("\n");
}

/** One attachment's text from `offset` on, for get_email with attachmentIndex. */
export function formatAttachmentTextSlice(
  entry: AttachmentText,
  offset = 0,
  maxChars = ATTACHMENT_TEXT_SLICE_CHARS,
): string {
  const lines = ["--- Attachment text ---"];
  const text = entry.text ?? "";
  if (!text) {
    lines.push(heading(entry, ""), noText(entry), ...notes(entry));
    return lines.join("\n");
  }
  if (offset >= text.length) {
    lines.push(
      heading(entry, `${text.length} characters`),
      `(attachmentTextOffset ${offset} is past the end of the text)`,
    );
    return lines.join("\n");
  }
  const start = safeStart(text, offset);
  const end = safeEnd(text, start + maxChars);
  lines.push(
    heading(entry, `characters ${start}–${end} of ${text.length}`),
    ...notes(entry),
    text.slice(start, end),
    end < text.length ? `… [cut; ${continueHint(entry.index, end)}]` : "[end of text]",
  );
  return lines.join("\n");
}

/** The one line get_email shows when it could not get the attachment texts. */
export const unavailableLine = (reason: string) => `Attachment text: unavailable — ${reason}.`;
