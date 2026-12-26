#!/usr/bin/env node
import { randomUUID } from "node:crypto";
import { mkdir, writeFile } from "node:fs/promises";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { simpleParser } from "mailparser";
import { z } from "zod";
import { DEFAULT_ATTACHMENT_SCAN, listAttachments, MAX_ATTACHMENT_SCAN } from "./attachments.js";
import {
  ATTACHMENT_TEXT_MAX_CHARS,
  ATTACHMENT_TEXT_SLICE_CHARS,
  ATTACHMENT_TEXT_TOTAL_CHARS,
  formatAttachmentTexts,
  formatAttachmentTextSlice,
  lookupIndexedAttachments,
  matchAttachmentTexts,
  unavailableLine,
} from "./attachmentText.js";
import { OpenArchiverClient, OpenArchiverError } from "./client.js";
import { loadConfig } from "./config.js";
import {
  classifyAttachment,
  describeAttachmentFilter,
  describeSearchFilters,
  formatAttachmentList,
  formatEmail,
  formatHeaderLines,
  formatIntegrityResults,
  parsedAddresses,
  splitRecipients,
  formatSearchResults,
  formatSuggestions,
  safeAttachmentFilename,
  stripHtml,
} from "./format.js";

const DEFAULT_MAX_ATTACHMENT_BYTES = 5_000_000;

// Read the version from the package manifest rather than hardcoding it here: this
// value is what clients show for the server (serverInfo in the initialize response),
// and a hand-maintained copy silently goes stale on every release. From dist/index.js
// this resolves to the package's own package.json, which npm always ships.
const { version: VERSION } = createRequire(import.meta.url)("../package.json") as {
  version: string;
};

const HELP = `openarchiver-mcp ${VERSION}

An MCP server that lets an AI assistant search and read an OpenArchiver email archive.
It speaks the Model Context Protocol over stdio and is normally launched by an MCP
client, not by hand.

Usage: openarchiver-mcp [--version] [--help]

Environment:
  OPENARCHIVER_BASE_URL   required  your OpenArchiver instance, e.g. https://archive.example.com
                                    (the /api/v1 suffix is added automatically)
  OPENARCHIVER_API_KEY    required  API key with the search:archive and read:archive permissions
  OPENARCHIVER_TIMEOUT_MS optional  request timeout in ms (default 30000)
  OPENARCHIVER_MAX_RESPONSE_BYTES
                          optional  max size of one API response in bytes (default 268435456 = 256 MiB)
  OPENARCHIVER_RATE_LIMIT_WAIT_MS
                          optional  how long one request may wait on rate limiting (HTTP 429)
                                    before giving up, in ms (default 60000; 0 = no retries)

Tools: search_archive, suggest_archive_values, get_email, list_attachments, check_integrity,
       get_attachment (all read-only).
Docs: https://github.com/arnd/openarchiver-mcp`;

type ToolResult = {
  content: ({ type: "text"; text: string } | { type: "image"; data: string; mimeType: string })[];
  isError?: boolean;
};

function errorResult(err: unknown): ToolResult {
  const message =
    err instanceof OpenArchiverError
      ? err.message
      : err instanceof Error
        ? err.message
        : String(err);
  return { content: [{ type: "text", text: `Error: ${message}` }], isError: true };
}

function text(value: string): ToolResult {
  return { content: [{ type: "text", text: value }] };
}

async function main(): Promise<void> {
  // Handled before the transport is connected, so stdout is still ours to write to;
  // once the server is serving, stdout carries the MCP protocol and nothing else.
  const argv = process.argv.slice(2);
  if (argv.includes("--version") || argv.includes("-v")) {
    console.log(VERSION);
    return;
  }
  if (argv.includes("--help") || argv.includes("-h")) {
    console.log(HELP);
    return;
  }

  // Build the client lazily so the server can start and answer tools/list even
  // when OPENARCHIVER_BASE_URL/OPENARCHIVER_API_KEY are not set — e.g. when an MCP
  // directory or client validates the package by listing its tools. Config is
  // validated on the first actual tool call (a missing var then surfaces as a
  // normal tool error instead of crashing the server before the MCP handshake).
  let client: OpenArchiverClient | undefined;
  const getClient = (): OpenArchiverClient => {
    if (!client) {
      const config = loadConfig();
      client = new OpenArchiverClient(
        config.apiBase,
        config.apiKey,
        fetch,
        config.timeoutMs,
        config.maxResponseBytes,
        { maxWaitMs: config.rateLimitWaitMs },
      );
    }
    return client;
  };

  const server = new McpServer(
    { name: "openarchiver-mcp", version: VERSION },
    {
      // Surfaced to clients in the initialize response so users/agents learn how to
      // configure the server at runtime without the secret ever passing through a tool.
      instructions:
        "Read-only wrapper around the OpenArchiver email-archive REST API. " +
        "Requires two environment variables, set by the MCP client: " +
        "OPENARCHIVER_BASE_URL (your OpenArchiver instance URL, e.g. https://openarchiver.example.com — " +
        "the /api/v1 suffix is added automatically) and OPENARCHIVER_API_KEY (an API key with the " +
        "'search:archive' and 'read:archive' permissions). Optional: OPENARCHIVER_TIMEOUT_MS " +
        "(request timeout in ms, default 30000) and OPENARCHIVER_MAX_RESPONSE_BYTES (max size of one " +
        "API response, default 256 MiB) and OPENARCHIVER_RATE_LIMIT_WAIT_MS (how long to wait out HTTP 429, " +
        "default 60000). Typical workflow: search_archive to find emails " +
        "(returns ids; suggest_archive_values finds exact sender/mailbox addresses for its filters) → get_email to read one by id (lists attachments with a storagePath) → " +
        "get_attachment to download an attachment. list_attachments lists attachments by type, extension and size " +
        "across the emails a search finds. check_integrity re-verifies an archived email's " +
        "SHA-256 hashes on demand. An authentication error or a '… is not set' error " +
        "means these environment variables are missing or invalid in the client configuration.",
    },
  );

  const address = z
    .string()
    .min(1)
    .regex(/^[^,\s]+$/, "one address or pattern per entry, without commas or spaces");
  const addressList = (what: string) =>
    z
      .array(address)
      .min(1)
      .max(20)
      .optional()
      .describe(
        `${what} Several values are OR-combined. Each entry is an exact address or a pattern: ` +
          "'*@example.com' (anyone at that domain) or 'alice@*' (that name at any domain).",
      );
  const exactAddressList = (what: string) =>
    z
      .array(address.refine((v) => !v.includes("*"), "exact addresses only, no '*' patterns"))
      .min(1)
      .max(20)
      .optional()
      .describe(`${what} Several values are OR-combined. Exact addresses only (no '*' patterns).`);
  const day = z
    .string()
    .regex(/^\d{4}-\d{2}-\d{2}$/, "use yyyy-mm-dd");

  // keywords and structured filters, shared by search_archive and list_attachments.
  const searchFilters = {
    keywords: z
      .string()
      .optional()
      .describe("Search query, e.g. 'invoice' or 'contract renewal'. Optional when a filter is set."),
    from: addressList("Only emails from these senders."),
    notFrom: addressList("Exclude emails from these senders."),
    to: addressList("Only emails to these recipients (matches To, Cc or Bcc)."),
    notTo: addressList("Exclude emails to these recipients (To, Cc and Bcc)."),
    cc: exactAddressList(
      "Only emails with one of these addresses in Cc (only that field, unlike `to`), e.g. to find " +
        "where someone was only copied.",
    ),
    bcc: exactAddressList("Only emails with one of these addresses in Bcc (only that field)."),
    mailboxes: addressList("Only emails archived from these mailbox accounts."),
    dateFrom: day.optional().describe("Sent on or after this day (UTC, yyyy-mm-dd, inclusive)."),
    dateTo: day.optional().describe("Sent on or before this day (UTC, yyyy-mm-dd, inclusive)."),
  };

  server.registerTool(
    "search_archive",
    {
      title: "Search the email archive",
      description:
        "Search archived emails — full text over subject, body and extracted attachment text, " +
        "optionally narrowed by structured filters (sender, recipient, cc/bcc, mailbox, date range, attachments). " +
        "Filters are AND-combined with each other and with the keywords; keywords may be omitted when a " +
        "filter is set, to browse e.g. all mail from one sender in a date range. Prefer filters over " +
        "putting addresses or dates into keywords. Returns compact hits, each with an `id`; use " +
        "`get_email` with that id to read the full message. Filters, searchIn and sort need " +
        "OpenArchiver 0.5.2+ (older versions ignore them). cc/bcc are filtered by the server from " +
        "OpenArchiver 0.7.0; on older versions they are applied to each returned page instead (the " +
        "output then says so, and a page may hold fewer hits than `limit`).",
      inputSchema: {
        ...searchFilters,
        hasAttachments: z
          .boolean()
          .optional()
          .describe("true = only emails with attachments, false = only emails without."),
        searchIn: z
          .array(z.enum(["subject", "body", "attachment_name", "attachment_content", "from", "to"]))
          .min(1)
          .optional()
          .describe("Restrict which parts the keywords are matched against (default: everywhere)."),
        sort: z
          .enum(["date_desc", "date_asc", "relevance"])
          .optional()
          .describe("Result order: 'date_desc' newest first (server default), 'date_asc' oldest first, 'relevance' best match first."),
        page: z.number().int().min(1).optional().describe("Page number (default 1)."),
        limit: z.number().int().min(1).max(50).optional().describe("Results per page (default 10)."),
        matchingStrategy: z
          .enum(["last", "all", "frequency"])
          .optional()
          .describe(
            "Meilisearch strategy: 'last' = at least one keyword (default), 'all' = every keyword, 'frequency' = rank by frequency.",
          ),
      },
    },
    async (args) => {
      try {
        if (args.dateFrom && args.dateTo && args.dateFrom > args.dateTo) {
          return errorResult(new OpenArchiverError("dateFrom must not be after dateTo."));
        }
        const data = await getClient().search(args);
        const filters = describeSearchFilters(args);
        return text((filters ? `Filters: ${filters}\n` : "") + formatSearchResults(data));
      } catch (err) {
        return errorResult(err);
      }
    },
  );

  server.registerTool(
    "suggest_archive_values",
    {
      title: "Suggest sender or mailbox addresses",
      description:
        "Look up the exact addresses the archive knows, to use as search_archive filters: up to 10 " +
        "sender addresses (field 'from') or archived mailbox accounts (field 'mailboxes') that match " +
        "a partial name or address, most frequent first. An empty query lists the most common ones. " +
        "Use it when only part of a name or address is known, before filtering by it. Needs " +
        "OpenArchiver 0.5.2+.",
      inputSchema: {
        field: z
          .enum(["from", "mailboxes"])
          .describe("'from' = sender addresses, 'mailboxes' = the accounts emails were archived from."),
        query: z
          .string()
          .max(200)
          .optional()
          .describe("Part of a name or address, e.g. 'alice' or 'telekom'. Omit for the most common values."),
      },
    },
    async ({ field, query }) => {
      try {
        const values = await getClient().suggestValues(field, query ?? "");
        return text(formatSuggestions(field, query ?? "", values));
      } catch (err) {
        return errorResult(err);
      }
    },
  );

  server.registerTool(
    "get_email",
    {
      title: "Read a full archived email",
      description:
        "Fetch a single archived email by id: metadata (incl. sent and archived time), full body text, the list of attachments " +
        "(each with its size, a `storagePath` you can pass to `get_attachment`, and its SHA-256 where the " +
        "OpenArchiver version sends it), and — if it belongs to a " +
        "conversation — a compact thread overview (date, sender and id of each message, the open one " +
        "marked; subjects only where they differ). Open another thread message by passing its id to get_email. " +
        "With includeHeaders, also the original header block (Received chain, Authentication-Results, " +
        "DKIM/ARC signatures, List-*, …) for questions about delivery path, spoofing or mailing lists. " +
        "Long opaque header values (spam-filter state, signature payloads) are shortened unless fullHeaders is set. " +
        "With includeAttachmentText, also the text OpenArchiver extracted from each attachment (PDF, Office, " +
        `text files; up to ${ATTACHMENT_TEXT_MAX_CHARS} characters per attachment and ${ATTACHMENT_TEXT_TOTAL_CHARS} in all), ` +
        "so a PDF need not be downloaded with get_attachment; attachments without text (images, scans " +
        "without OCR) are named as such, and a cut text says where to continue. With attachmentIndex " +
        `(and optionally attachmentTextOffset), only that attachment's text is returned, up to ${ATTACHMENT_TEXT_SLICE_CHARS} ` +
        "characters, without the rest of the email: use it to read on in a long attachment. The texts come " +
        "from the search index, found by sender and sent day; if that lookup fails, the email is " +
        "returned as usual with one line saying why the texts are missing.",
      inputSchema: {
        id: z.string().min(1).describe("The archived email id, as returned by search_archive."),
        includeHeaders: z
          .boolean()
          .optional()
          .describe(
            "Also return the original message headers, in their original order (default false; " +
              "they can be long, so only ask when needed).",
          ),
        fullHeaders: z
          .boolean()
          .optional()
          .describe(
            "With includeHeaders: do not shorten long header values (default false). Received, " +
              "Authentication-Results, addressing, threading and List-* headers and every signature tag " +
              "are kept in full either way; only opaque base64 payloads are shortened.",
          ),
        includeAttachmentText: z
          .boolean()
          .optional()
          .describe(
            "Also return the extracted text of the attachments, after the body (default false; it can be long). " +
              "Costs one or a few extra search requests.",
          ),
        attachmentIndex: z
          .number()
          .int()
          .min(0)
          .optional()
          .describe(
            "Return only the extracted text of this attachment (its [n] from the attachment list or the " +
              "attachment-text section) instead of the whole email. Use it to read on where a text was cut.",
          ),
        attachmentTextOffset: z
          .number()
          .int()
          .min(0)
          .optional()
          .describe("With attachmentIndex: the character to start at (default 0), as a cut text names it."),
      },
    },
    async ({ id, includeHeaders, fullHeaders, includeAttachmentText, attachmentIndex, attachmentTextOffset }) => {
      try {
        if (attachmentTextOffset !== undefined && attachmentIndex === undefined) {
          return errorResult(new OpenArchiverError("attachmentTextOffset needs attachmentIndex."));
        }
        const client = getClient();
        const detail = await client.getEmail(id);
        const hasAttachments = (detail.attachments?.length ?? 0) > 0 || detail.hasAttachments === true;

        if (attachmentIndex !== undefined) {
          const head = [`Subject: ${detail.subject || "(no subject)"}`, `Email id: ${detail.id ?? id}`, ""];
          if (!hasAttachments) return errorResult(new OpenArchiverError("This email has no attachments."));
          const found = await lookupIndexedAttachments(client, detail);
          if (!found.found) return text([...head, unavailableLine(found.reason)].join("\n"));
          const entries = matchAttachmentTexts(detail.attachments ?? [], found.attachments);
          const entry = entries[attachmentIndex];
          if (!entry) {
            return errorResult(
              new OpenArchiverError(
                entries.length === 0
                  ? "The search index holds no attachment texts for this email."
                  : `No attachment [${attachmentIndex}]; this email has ${entries.length} (indices 0–${entries.length - 1}).`,
              ),
            );
          }
          return text([...head, formatAttachmentTextSlice(entry, attachmentTextOffset ?? 0)].join("\n"));
        }

        let body = "";
        let headers = includeHeaders ? "" : undefined;
        let recipients;
        if (detail.raw?.data?.length) {
          const parsed = await simpleParser(Buffer.from(detail.raw.data));
          if (parsed.text) {
            body = parsed.text;
          } else if (parsed.html) {
            body = stripHtml(parsed.html);
          }
          if (includeHeaders) headers = formatHeaderLines(parsed.headerLines ?? [], { full: fullHeaders });
          recipients = splitRecipients(detail.recipients, {
            to: parsedAddresses(parsed.to),
            cc: parsedAddresses(parsed.cc),
            bcc: parsedAddresses(parsed.bcc),
          });
        }
        let output = formatEmail(detail, body, { headers, recipients });
        if (includeAttachmentText && hasAttachments) {
          const found = await lookupIndexedAttachments(client, detail);
          output +=
            "\n\n" +
            (found.found
              ? formatAttachmentTexts(matchAttachmentTexts(detail.attachments ?? [], found.attachments))
              : unavailableLine(found.reason));
        }
        return text(output);
      } catch (err) {
        return errorResult(err);
      }
    },
  );

  server.registerTool(
    "list_attachments",
    {
      title: "List attachments by type and size",
      description:
        "List the attachments of the emails a search finds, filtered by MIME type, file extension and " +
        "minimum size: one line per attachment with date, sender, email id, filename, type, size and " +
        "SHA-256 (when the OpenArchiver version sends it). Takes the same keywords and filters as " +
        "search_archive. Meant for targeted questions such as 'which PDFs did example.com send in " +
        "2022?' or 'photos from alice@ last summer', not for scanning or reconciling the whole archive: " +
        "the API cannot filter by attachment type, so each call runs one search page of emails with " +
        "attachments and opens up to " + MAX_ATTACHMENT_SCAN + " of them one by one (rate-limited " +
        "by the server). Narrow by sender and date first; go on with `page`. The search index serves " +
        "at most 1000 hits per query, so split longer periods by date. To download one, take its " +
        "storagePath (showStoragePath, or get_email) to get_attachment.",
      inputSchema: {
        ...searchFilters,
        mimeTypes: z
          .array(z.string().trim().min(1).max(100))
          .min(1)
          .max(20)
          .optional()
          .describe("MIME type prefixes, OR-combined, e.g. ['image/'] or ['application/pdf']; case-insensitive."),
        extensions: z
          .array(z.string().trim().min(1).max(20).regex(/^\.?[^./\\\s]+$/, "one extension, e.g. 'pdf' or '.jpg'"))
          .min(1)
          .max(20)
          .optional()
          .describe(
            "File extensions, OR-combined, e.g. ['pdf', 'jpg', 'heic']. An attachment matching a mimeTypes " +
              "prefix or an extension is listed. An extension-only filter also skips emails whose " +
              "attachment names do not fit, without opening them, so it is the cheaper filter.",
          ),
        minSize: z
          .number()
          .int()
          .min(0)
          .optional()
          .describe("Minimum attachment size in bytes, e.g. 100000 to leave out small inline logos."),
        sort: z
          .enum(["date_desc", "date_asc"])
          .optional()
          .describe("Email order: 'date_desc' newest first (default), 'date_asc' oldest first."),
        page: z.number().int().min(1).optional().describe("Search page (default 1); the output names the next one."),
        pageSize: z
          .number()
          .int()
          .min(1)
          .max(MAX_ATTACHMENT_SCAN)
          .optional()
          .describe(`Emails scanned per call (default ${DEFAULT_ATTACHMENT_SCAN}, at most ${MAX_ATTACHMENT_SCAN}).`),
        showStoragePath: z
          .boolean()
          .optional()
          .describe("Add each attachment's storagePath (for get_attachment) to its line (default false)."),
      },
    },
    async ({ mimeTypes, extensions, minSize, page, pageSize, showStoragePath, ...search }) => {
      try {
        if (search.dateFrom && search.dateTo && search.dateFrom > search.dateTo) {
          return errorResult(new OpenArchiverError("dateFrom must not be after dateTo."));
        }
        const filter = { mimeTypes, extensions, minSize };
        const result = await listAttachments(getClient(), { search, filter, page, pageSize });
        const searchDesc = describeSearchFilters(search);
        return text(
          (searchDesc ? `Filters: ${searchDesc}\n` : "") +
            formatAttachmentList(result, { filter: describeAttachmentFilter(filter), showStoragePath }),
        );
      } catch (err) {
        return errorResult(err);
      }
    },
  );

  server.registerTool(
    "check_integrity",
    {
      title: "Verify an archived email's integrity",
      description:
        "Re-compute the SHA-256 hashes of an archived email and each of its attachments and compare " +
        "them against the hashes stored at archival time. Use this to prove an archived message has " +
        "not been altered or corrupted in storage. Returns a per-item pass/fail report; with showHashes " +
        "also every item's stored SHA-256. Each call re-reads and re-hashes the stored files, so it is " +
        "slow for large emails and not meant for bulk use.",
      inputSchema: {
        id: z
          .string()
          .min(1)
          .describe("The archived email id (a UUID), as returned by search_archive."),
        showHashes: z
          .boolean()
          .optional()
          .describe(
            "Also list the stored SHA-256 of every item that passed, e.g. to compare attachments with " +
              "local files (default false: hashes are shown only for failed items).",
          ),
      },
    },
    async ({ id, showHashes }) => {
      try {
        const results = await getClient().checkIntegrity(id);
        return text(formatIntegrityResults(id, results, { showHashes }));
      } catch (err) {
        return errorResult(err);
      }
    },
  );

  server.registerTool(
    "get_attachment",
    {
      title: "Download an attachment",
      description:
        "Download an attachment by its `storagePath` (from get_email). " +
        "mode 'inline' (default): text files are returned as text, images as image content, " +
        "other binaries (PDF, Office, …) as base64. " +
        "mode 'file': write the bytes to a server-managed temp file and return only its path — " +
        "use this for large binaries to avoid huge base64 in the context. The returned path is only " +
        "usable when this server runs on the same machine as the client (local stdio); the server " +
        "chooses the path itself, so callers cannot point it at arbitrary files. " +
        "Tip: for the text of a PDF or Office file, get_email with includeAttachmentText is usually enough.",
      inputSchema: {
        path: z
          .string()
          .min(1)
          .describe("The attachment's storagePath, e.g. 'open-archiver/.../attachments/xyz.pdf'."),
        mode: z
          .enum(["inline", "file"])
          .optional()
          .describe("'inline' (default) returns content in the response; 'file' saves to a temp file and returns its path."),
        maxBytes: z
          .number()
          .int()
          .min(1)
          .optional()
          .describe(`Max bytes to return inline (default ${DEFAULT_MAX_ATTACHMENT_BYTES}); ignored for mode 'file'.`),
      },
    },
    async ({ path, mode, maxBytes }) => {
      try {
        const { bytes, contentType, filename } = await getClient().download(path);

        if (mode === "file") {
          const dir = join(tmpdir(), "openarchiver-mcp");
          await mkdir(dir, { recursive: true });
          // Server-generated path inside our own dir: a random prefix guarantees
          // uniqueness, and the sanitized basename can't escape `dir`.
          const target = join(dir, `${randomUUID()}-${safeAttachmentFilename(filename)}`);
          await writeFile(target, bytes, { flag: "wx" });
          return text(
            `Saved "${filename || "attachment"}" (${contentType}, ${bytes.length} bytes) to:\n${target}`,
          );
        }

        const max = maxBytes ?? DEFAULT_MAX_ATTACHMENT_BYTES;
        const kind = classifyAttachment(contentType, bytes.length, max);

        switch (kind) {
          case "too_large":
            return text(
              `Attachment "${filename}" is ${bytes.length} bytes which exceeds maxBytes (${max}). ` +
                `Re-run with a larger maxBytes to fetch it. mimeType=${contentType}`,
            );
          case "image":
            return { content: [{ type: "image", data: bytes.toString("base64"), mimeType: contentType }] };
          case "text":
            return text(`# ${filename} (${contentType})\n\n${bytes.toString("utf8")}`);
          case "blob":
            return text(
              `# ${filename} (${contentType}, ${bytes.length} bytes)\n` +
                `Base64-encoded content:\n\n${bytes.toString("base64")}`,
            );
        }
      } catch (err) {
        return errorResult(err);
      }
    },
  );

  const transport = new StdioServerTransport();
  await server.connect(transport);
  // stderr is safe for logging; stdout is reserved for the MCP protocol.
  console.error("openarchiver-mcp connected (stdio)");
}

main().catch((err) => {
  console.error(err instanceof Error ? err.message : String(err));
  process.exit(1);
});
