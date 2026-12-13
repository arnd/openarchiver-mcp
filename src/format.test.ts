import assert from "node:assert/strict";
import { describe, it } from "node:test";
import type { EmailDetail, IntegrityCheckResult, SearchResponse } from "./client.js";
import {
  baseSubject,
  describeAttachmentFilter,
  describeSearchFilters,
  formatAttachmentList,
  formatSize,
  classifyAttachment,
  formatBytes,
  formatEmail,
  formatHeaderLines,
  HEADER_KEEP_CHARS,
  parsedAddresses,
  shortenHeader,
  splitRecipients,
  formatIntegrityResults,
  formatSearchResults,
  formatSuggestions,
  formatThread,
  safeAttachmentFilename,
  snippet,
  stripHtml,
} from "./format.js";

describe("safeAttachmentFilename", () => {
  it("keeps a normal filename", () => {
    assert.equal(safeAttachmentFilename("invoice 2026.pdf"), "invoice_2026.pdf");
  });
  it("strips directory components and traversal", () => {
    assert.equal(safeAttachmentFilename("../../etc/passwd"), "passwd");
    assert.equal(safeAttachmentFilename("a/b/c\\d.txt"), "d.txt");
    assert.equal(safeAttachmentFilename(".."), "attachment");
  });
  it("drops leading dots and falls back for empty/missing", () => {
    assert.equal(safeAttachmentFilename(".env"), "env");
    assert.equal(safeAttachmentFilename(""), "attachment");
    assert.equal(safeAttachmentFilename(undefined), "attachment");
  });
});

describe("snippet", () => {
  it("collapses whitespace and truncates", () => {
    assert.equal(snippet("a\n\n  b   c", 4), "a b …");
    assert.equal(snippet("short"), "short");
    assert.equal(snippet(undefined), "");
  });
});

describe("formatBytes", () => {
  it("scales units", () => {
    assert.equal(formatBytes(512), "512 B");
    assert.equal(formatBytes(2048), "2.0 KB");
    assert.equal(formatBytes(5 * 1024 * 1024), "5.0 MB");
    assert.equal(formatBytes(undefined), "? B");
  });
});

describe("formatSearchResults", () => {
  const data: SearchResponse = {
    hits: [
      {
        id: "abc-123",
        from: "invoicing@aws.com",
        to: ["me@example.com"],
        subject: "AWS Invoice",
        body: "Greetings, your invoice is ready.",
        attachments: [{ filename: "invoice.pdf", content: "..." }],
        timestamp: 1_777_680_929_000,
      },
    ],
    total: 1000,
    page: 1,
    limit: 10,
    totalPages: 100,
    processingTimeMs: 9,
  };

  it("includes id, subject, attachments and a snippet", () => {
    const out = formatSearchResults(data);
    assert.match(out, /id: abc-123/);
    assert.match(out, /AWS Invoice/);
    assert.match(out, /attachments: invoice\.pdf/);
    assert.match(out, /snippet: Greetings/);
    assert.match(out, /of 1000/);
  });

  it("reports an empty result set", () => {
    const out = formatSearchResults({ ...data, hits: [], total: 0 });
    assert.match(out, /No results/);
  });

  it("shows cc recipients when the hit has any", () => {
    const out = formatSearchResults({ ...data, hits: [{ ...data.hits[0], cc: ["carol@example.com"] }] });
    assert.match(out, /from: invoicing@aws\.com {2}→ {2}me@example\.com\n {3}cc: carol@example\.com\n {3}date:/);
    assert.doesNotMatch(formatSearchResults(data), /cc:/);
  });

  it("explains a page filtered by the client instead of claiming the server total", () => {
    const out = formatSearchResults({ ...data, ccBccFallback: { pageHits: 10, kept: 1 } });
    assert.match(out, /^Note: this OpenArchiver version \(< 0\.7\.0\) cannot filter by cc\/bcc/);
    assert.match(out, /1 of 10 hit\(s\) on page 1\/100 match \(the server matched 1000 by To\/Cc\/Bcc\)\. Request page 2 for more\./);
    assert.doesNotMatch(out, /^Results /m);
    assert.match(out, /id: abc-123/);
    const none = formatSearchResults({ ...data, hits: [], page: 100, ccBccFallback: { pageHits: 10, kept: 0 } });
    assert.match(none, /^No results on this page\.\nNote: .*0 of 10 .*To\/Cc\/Bcc\)\.$/);
  });
});

describe("formatEmail", () => {
  const detail: EmailDetail = {
    id: "abc-123",
    subject: "AWS Invoice",
    senderName: "AWS",
    senderEmail: "invoicing@aws.com",
    recipients: [{ name: "", email: "me@example.com" }],
    sentAt: "2026-05-02T00:15:29.000Z",
    messageIdHeader: "<msg@aws.com>",
    path: "INBOX",
    sizeBytes: 19_687,
    hasAttachments: true,
    attachments: [
      {
        id: "att-1",
        filename: "invoice.pdf",
        mimeType: "application/pdf",
        sizeBytes: 74_611,
        storagePath: "open-archiver/x/attachments/invoice.pdf",
      },
    ],
  };

  it("renders metadata, attachment storagePath and body", () => {
    const out = formatEmail(detail, "Hello world");
    assert.match(out, /Subject: AWS Invoice/);
    assert.match(out, /From: AWS <invoicing@aws.com>/);
    assert.match(out, /storagePath: open-archiver\/x\/attachments\/invoice\.pdf/);
    assert.match(out, /--- Body ---\nHello world/);
  });

  it("shows the archive time only when the API sends it", () => {
    assert.doesNotMatch(formatEmail(detail, ""), /Archived:/);
    const out = formatEmail({ ...detail, archivedAt: "2026-12-01T08:00:00.000Z" }, "");
    assert.match(out, /Date: 2026-05-02T00:15:29\.000Z\nArchived: 2026-12-01T08:00:00\.000Z\n/);
  });

  it("puts the header block before the body only when asked", () => {
    assert.doesNotMatch(formatEmail(detail, "Hi"), /--- Headers ---/);
    const out = formatEmail(detail, "Hi", { headers: "Received: from a\nX-Spam: no" });
    assert.match(out, /\n--- Headers ---\nReceived: from a\nX-Spam: no\n\n--- Body ---\nHi$/);
    assert.match(formatEmail(detail, "Hi", { headers: "" }), /--- Headers ---\n\(raw message not available\)/);
  });

  it("shows To, Cc and Bcc on separate lines, leaving out empty Cc/Bcc", () => {
    const out = formatEmail(detail, "", {
      recipients: {
        to: [{ name: "Bob", email: "bob@example.com" }, { email: "carol@example.com" }],
        cc: [{ name: "Dave", email: "dave@example.com" }],
        bcc: [],
      },
    });
    assert.match(out, /^From: .*\nTo: Bob <bob@example\.com>, carol@example\.com\nCc: Dave <dave@example\.com>\nDate: /m);
    assert.doesNotMatch(out, /^Bcc:/m);
    const withBcc = formatEmail(detail, "", { recipients: { to: [], cc: [], bcc: [{ email: "eve@example.com" }] } });
    assert.match(withBcc, /^To: \?\nBcc: eve@example\.com\n/m);
  });

  it("does not call the API's combined recipient list To when it cannot be split", () => {
    const out = formatEmail(detail, "");
    assert.match(out, /^Recipients \(To\/Cc\/Bcc\): me@example\.com$/m);
    assert.doesNotMatch(out, /^To:/m);
  });

  it("handles a missing body", () => {
    const out = formatEmail({ ...detail, attachments: [] }, "");
    assert.match(out, /Attachments: none/);
    assert.match(out, /\(no text body\)/);
  });
});

describe("classifyAttachment", () => {
  const max = 1000;
  it("classifies by mime type", () => {
    assert.equal(classifyAttachment("image/png", 10, max), "image");
    assert.equal(classifyAttachment("text/plain; charset=utf-8", 10, max), "text");
    assert.equal(classifyAttachment("application/json", 10, max), "text");
    assert.equal(classifyAttachment("application/xhtml+xml", 10, max), "text");
    assert.equal(classifyAttachment("application/pdf", 10, max), "blob");
    assert.equal(classifyAttachment("application/octet-stream", 10, max), "blob");
  });

  it("flags oversize attachments regardless of type", () => {
    assert.equal(classifyAttachment("text/plain", 2000, max), "too_large");
    assert.equal(classifyAttachment("image/png", 2000, max), "too_large");
  });
});

describe("stripHtml", () => {
  it("removes tags and decodes basic entities", () => {
    const out = stripHtml("<p>Hello&nbsp;<b>world</b></p><script>bad()</script>");
    assert.match(out, /Hello world/);
    assert.doesNotMatch(out, /bad\(\)/);
    assert.doesNotMatch(out, /</);
  });

  it("strips script/style with malformed end tags browsers still accept", () => {
    for (const html of [
      "<script>bad()</script >",
      "<script>bad()</script\t\nfoo>",
      '<script>bad()</script foo="bar">',
      "<style>x{}</style bar>",
    ]) {
      const out = stripHtml(html);
      assert.doesNotMatch(out, /bad\(\)/, html);
      assert.doesNotMatch(out, /x\{\}/, html);
    }
  });
});

describe("formatSize", () => {
  it("adds the exact byte count once the readable size rounds", () => {
    assert.equal(formatSize(undefined), "? B");
    assert.equal(formatSize(512), "512 B");
    assert.equal(formatSize(74_611), "72.9 KB (74 611 bytes)");
    assert.equal(formatSize(1_234_567), "1.2 MB (1 234 567 bytes)");
  });
});

describe("formatEmail attachment details", () => {
  const base: EmailDetail = {
    id: "e1",
    attachments: [{ filename: "a.pdf", mimeType: "application/pdf", sizeBytes: 74_611, storagePath: "p/a.pdf" }],
  };

  it("shows the exact size, and no hash line while the API sends none", () => {
    const out = formatEmail(base, "");
    assert.match(out, /\[0\] a\.pdf — application\/pdf, 72\.9 KB \(74 611 bytes\)/);
    assert.doesNotMatch(out, /sha256/);
  });

  it("shows contentHashSha256 when a newer API sends it, ignoring malformed values", () => {
    const hash = "AB".repeat(32);
    const withHash = formatEmail({ ...base, attachments: [{ ...base.attachments![0], contentHashSha256: hash }] }, "");
    assert.match(withHash, new RegExp(`storagePath: p/a\\.pdf\n      sha256: ${"ab".repeat(32)}`));
    for (const bad of ["xyz", "", null]) {
      const out = formatEmail({ ...base, attachments: [{ ...base.attachments![0], contentHashSha256: bad }] }, "");
      assert.doesNotMatch(out, /sha256/);
    }
  });
});

describe("formatAttachmentList", () => {
  const row = {
    emailId: "e1",
    sentAt: "2022-03-04T10:00:00.000Z",
    sender: "billing@example.com",
    filename: "invoice.pdf",
    mimeType: "application/pdf",
    sizeBytes: 74_611,
    storagePath: "p/invoice.pdf",
  };
  const result = {
    rows: [row],
    search: { total: 45, page: 1, totalPages: 3, limit: 20 },
    pageHits: 20,
    opened: 20,
    skippedByName: 0,
    rateLimited: [] as string[],
    failed: [] as { id: string; error: string }[],
  };

  it("prints one line per attachment and the next page", () => {
    const out = formatAttachmentList(result, { filter: "type application/pdf" });
    assert.match(out, /^1 attachment\(s\) matching type application\/pdf in emails 1–20 of 45 with attachments \(page 1\/3\)\./);
    assert.match(out, /\n2022-03-04 \| billing@example\.com \| e1 \| invoice\.pdf \| application\/pdf \| 72\.9 KB \(74 611 bytes\) \| -\n/);
    assert.match(out, /does not send attachment hashes; check_integrity with showHashes/);
    assert.match(out, /More: page 2\./);
    assert.doesNotMatch(out, /storagePath/);
  });

  it("adds hash and storagePath columns on request", () => {
    const hash = "c".repeat(64);
    const out = formatAttachmentList({ ...result, rows: [{ ...row, sha256: hash }] }, { showStoragePath: true });
    assert.match(out, new RegExp(`\\| ${hash} \\| p/invoice\\.pdf$`, "m"));
    assert.doesNotMatch(out, /does not send attachment hashes/);
  });

  it("reports skipped, failed and rate-limited emails, and the 1000-hit cap", () => {
    const out = formatAttachmentList({
      ...result,
      rows: [],
      search: { total: 1000, page: 40, totalPages: 40, limit: 25 },
      pageHits: 25,
      skippedByName: 3,
      failed: [{ id: "e7", error: "boom" }],
      rateLimited: ["e8", "e9"],
    });
    assert.match(out, /^0 attachment\(s\) in emails 976–1000 of 1000\+ with attachments/);
    assert.match(out, /3 email\(s\) skipped without opening/);
    assert.match(out, /1 email\(s\) could not be read: e7 \(boom\)/);
    assert.match(out, /Rate limit: 2 email\(s\) not checked, run page 40 again in a minute: e8, e9/);
    assert.match(out, /stops counting at 1000 hits/);
    assert.doesNotMatch(out, /More: page/);
  });

  it("says when there is nothing to scan", () => {
    const empty = { ...result, rows: [], pageHits: 0, search: { total: 0, page: 1, totalPages: 0, limit: 20 } };
    assert.equal(formatAttachmentList(empty), "No emails with attachments match these filters.");
  });

  it("describes the filter", () => {
    assert.equal(
      describeAttachmentFilter({ mimeTypes: ["image/"], extensions: [".pdf", "heic"], minSize: 2048 }),
      "type image/ or extension .pdf | .heic; at least 2.0 KB (2 048 bytes)",
    );
    assert.equal(describeAttachmentFilter({}), "");
  });
});

describe("formatIntegrityResults", () => {
  const passing: IntegrityCheckResult[] = [
    { type: "email", id: "e1", isValid: true, storedHash: "aa", computedHash: "aa" },
    {
      type: "attachment",
      id: "a1",
      filename: "invoice.pdf",
      isValid: true,
      storedHash: "bb",
      computedHash: "bb",
    },
  ];

  it("lists every stored hash with showHashes", () => {
    const out = formatIntegrityResults("e1", passing, { showHashes: true });
    assert.match(out, /✓ email \[e1\]\n      sha256:   aa\n/);
    assert.match(out, /✓ attachment invoice\.pdf \[a1\]\n      sha256:   bb$/);
  });

  it("reports a clean run without spelling out hashes", () => {
    const out = formatIntegrityResults("e1", passing);
    assert.match(out, /PASSED — all 2 item\(s\)/);
    assert.match(out, /✓ email \[e1\]/);
    assert.match(out, /✓ attachment invoice\.pdf \[a1\]/);
    assert.doesNotMatch(out, /stored:/);
  });

  it("flags failures with reason and both hashes", () => {
    const out = formatIntegrityResults("e1", [
      passing[0],
      {
        type: "attachment",
        id: "a2",
        filename: "note.txt",
        isValid: false,
        reason: "Stored hash does not match current hash.",
        storedHash: "cc",
        computedHash: "dd",
      },
    ]);
    assert.match(out, /FAILED — 1 of 2 item\(s\)/);
    assert.match(out, /✗ attachment note\.txt \[a2\]/);
    assert.match(out, /reason:   Stored hash does not match/);
    assert.match(out, /stored:   cc/);
    assert.match(out, /computed: dd/);
  });

  it("marks an unreadable attachment (empty computed hash) explicitly", () => {
    const out = formatIntegrityResults("e1", [
      {
        type: "attachment",
        id: "a3",
        filename: "gone.bin",
        isValid: false,
        reason: "Could not read attachment file from storage.",
        storedHash: "ee",
        computedHash: "",
      },
    ]);
    assert.match(out, /computed: \(unreadable\)/);
  });

  it("handles an empty report", () => {
    assert.match(formatIntegrityResults("e1", []), /no items returned/);
  });
});

describe("describeSearchFilters", () => {
  it("returns an empty string when no filter is set", () => {
    assert.equal(describeSearchFilters({ keywords: "x", page: 2 }), "");
  });

  it("summarises the filters in one line", () => {
    assert.equal(
      describeSearchFilters({
        from: ["*@telekom.de", "a@b.c"],
        cc: ["carol@example.com"],
        dateFrom: "2025-01-01",
        hasAttachments: true,
        sort: "date_asc",
      }),
      "from *@telekom.de | a@b.c; cc carol@example.com; date 2025-01-01 – …; with attachments; sorted date_asc",
    );
  });
});

describe("baseSubject", () => {
  it("strips stacked reply/forward prefixes in English and German", () => {
    assert.equal(baseSubject("Re: AW: Fwd:  Angebot   Dach"), "angebot dach");
    assert.equal(baseSubject("RE[2]: Angebot Dach"), "angebot dach");
    assert.equal(baseSubject("WG: Angebot Dach"), "angebot dach");
    assert.equal(baseSubject("Reminder: Angebot"), "reminder: angebot");
  });
});

describe("formatThread", () => {
  const member = (n: number, subject = "Angebot Dach", name = `Sender ${n}`) => ({
    id: `id-${n}`,
    subject: n === 1 ? subject : `Re: ${subject}`,
    sentAt: new Date(Date.UTC(2026, 2, n, 9, 30)).toISOString(),
    senderName: name,
    senderEmail: `s${n}@example.com`,
  });

  it("returns nothing for a missing or single-message thread", () => {
    assert.equal(formatThread(undefined, "id-1", "x"), "");
    assert.equal(formatThread(null, "id-1", "x"), "");
    assert.equal(formatThread([member(1)], "id-1", "Angebot Dach"), "");
  });

  it("lists every member, marks the open email and elides Re:-only subjects", () => {
    const out = formatThread([member(1), member(2), member(3)], "id-2", "Re: Angebot Dach");
    assert.equal(
      out,
      [
        "Thread (3 messages, oldest first; open one with get_email):",
        "  1. 2026-03-01 09:30  Sender 1  id: id-1",
        "→ 2. 2026-03-02 09:30  Sender 2  id: id-2  (this email)",
        "  3. 2026-03-03 09:30  Sender 3  id: id-3",
      ].join("\n"),
    );
  });

  it("shows the subject only where it really differs", () => {
    const changed = { ...member(2), subject: "Neues Thema" };
    const out = formatThread([member(1), changed], "id-1", "Angebot Dach");
    assert.match(out, /2\. 2026-03-02 09:30 {2}Sender 2 {2}"Neues Thema" {2}id: id-2$/m);
    assert.doesNotMatch(out, /Angebot Dach/);
  });

  it("falls back to the address when there is no sender name", () => {
    const anon = { ...member(2), senderName: null };
    assert.match(formatThread([member(1), anon], "id-1", "Angebot Dach"), /s2@example\.com {2}id: id-2/);
  });

  it("sorts by date even if the API order is off", () => {
    const out = formatThread([member(3), member(1), member(2)], "id-1", "Angebot Dach");
    assert.ok(out.indexOf("id-1") < out.indexOf("id-2") && out.indexOf("id-2") < out.indexOf("id-3"));
  });

  it("windows a long thread around the open email and counts the rest", () => {
    const thread = Array.from({ length: 28 }, (_, i) => member(i + 1));
    const out = formatThread(thread, "id-15", "Angebot Dach");
    const lines = out.split("\n");
    assert.equal(lines[0], "Thread (28 messages, oldest first; open one with get_email):");
    assert.equal(lines[1], "    … 4 earlier, oldest 2026-03-01");
    assert.match(lines[2], /^ {2}5\. /);
    assert.match(out, /^→ 15\. .*\(this email\)$/m);
    assert.match(lines[21], /^ {2}24\. /);
    assert.equal(lines[22], "    … 4 later, newest 2026-03-28");
    assert.equal(lines.length, 23);
  });

  it("keeps the window inside the thread at either end", () => {
    const thread = Array.from({ length: 28 }, (_, i) => member(i + 1));
    const first = formatThread(thread, "id-1", "Angebot Dach").split("\n");
    assert.match(first[1], /^→ 1\. /);
    assert.equal(first.at(-1), "    … 8 later, newest 2026-03-28");
    const last = formatThread(thread, "id-28", "Angebot Dach").split("\n");
    assert.equal(last[1], "    … 8 earlier, oldest 2026-03-01");
    assert.match(last.at(-1)!, /^→ 28\. /);
  });
});

describe("formatSuggestions", () => {
  it("lists the values and names the filter to use them in", () => {
    const out = formatSuggestions("from", " ali ", ["alice@example.com", "alina@example.org"]);
    assert.equal(
      out,
      '2 sender addresses matching "ali", most frequent first:\n- alice@example.com\n- alina@example.org\n\n' +
        "Use them as the `from` filter of search_archive.",
    );
  });

  it("hints at narrowing when the server's top-10 cap is reached", () => {
    const values = Array.from({ length: 10 }, (_, i) => `box${i}@example.com`);
    assert.match(formatSuggestions("mailboxes", "", values), /^10 mailboxes \(archived accounts\), most frequent first \(top 10 only/);
  });

  it("says so when nothing matches", () => {
    assert.equal(formatSuggestions("from", "zzz", []), 'No sender addresses matching "zzz" found in the archive.');
  });
});

describe("formatHeaderLines", () => {
  it("keeps order and folded lines, normalising CRLF", () => {
    const out = formatHeaderLines([
      { line: "Received: from mx2\r\n\tby mx1; Mon, 1 Jun 2026" },
      { line: "Received: from client by mx2" },
      { line: "Subject: hi" },
    ]);
    assert.equal(out, "Received: from mx2\n\tby mx1; Mon, 1 Jun 2026\nReceived: from client by mx2\nSubject: hi");
  });

  it("cuts on a header boundary and counts what was left out", () => {
    const lines = Array.from({ length: 5 }, (_, i) => ({ line: `X-H${i}: ${"v".repeat(40)}` }));
    const out = formatHeaderLines(lines, { maxChars: 100 });
    assert.equal(out.split("\n").length, 3);
    assert.match(out, /^X-H0: v+\nX-H1: v+\n… 3 more header\(s\) left out \(over 100 characters\)\.$/);
  });

  it("always shows at least the first header, however long", () => {
    assert.equal(formatHeaderLines([{ line: "X-Long: " + "v".repeat(50) }], { maxChars: 10 }), "X-Long: " + "v".repeat(50));
  });
});

describe("splitRecipients", () => {
  const headers = {
    to: [{ name: "Bob", email: "bob@example.com" }],
    cc: [{ email: "carol@example.com" }],
    bcc: [],
  };

  it("takes To and Cc from the headers", () => {
    const api = [{ email: "bob@example.com" }, { email: "carol@example.com" }];
    assert.deepEqual(splitRecipients(api, headers), headers);
  });

  it("lists recipients only the API knows as Bcc, compared case-insensitively and without duplicates", () => {
    const api = [
      { email: "BOB@example.com" },
      { email: "carol@example.com" },
      { name: "Eve", email: "eve@example.com" },
      { email: "Eve@Example.com" },
    ];
    const split = splitRecipients(api, { ...headers, bcc: [{ email: "dave@example.com" }] });
    assert.deepEqual(split.bcc, [{ email: "dave@example.com" }, { name: "Eve", email: "eve@example.com" }]);
    assert.deepEqual(split.to, headers.to);
  });
});

describe("parsedAddresses", () => {
  it("flattens several header objects and address groups", () => {
    assert.deepEqual(
      parsedAddresses([
        { value: [{ name: "Bob", address: "bob@example.com" }] },
        { value: [{ name: "team", group: [{ name: "", address: "a@x.org" }, { address: "b@x.org" }] }] },
      ]),
      [{ name: "Bob", email: "bob@example.com" }, { name: undefined, email: "a@x.org" }, { name: undefined, email: "b@x.org" }],
    );
    assert.deepEqual(parsedAddresses(undefined), []);
    assert.deepEqual(parsedAddresses({ value: [{ name: "no address" }] }), []);
  });
});

describe("shortenHeader", () => {
  const b64 = (n: number) => "QUJD".repeat(Math.ceil(n / 4)).slice(0, n);

  it("cuts a long opaque header to its start and says how much is gone", () => {
    const line = `X-KAS-Sym: v3:${b64(1386)}`;
    const out = shortenHeader("x-kas-sym", line);
    assert.equal(out, `${line.slice(0, HEADER_KEEP_CHARS)} … [${line.length - HEADER_KEEP_CHARS} chars truncated]`);
    assert.equal(shortenHeader("x-short", "X-Short: " + b64(400)), "X-Short: " + b64(400));
  });

  it("keeps delivery, authentication, addressing, threading and List-* headers in full", () => {
    for (const [key, name] of [
      ["received", "Received"],
      ["authentication-results", "Authentication-Results"],
      ["arc-authentication-results", "ARC-Authentication-Results"],
      ["references", "References"],
      ["to", "To"],
      ["list-unsubscribe", "List-Unsubscribe"],
    ]) {
      const line = `${name}: ${"x ".repeat(600)}`;
      assert.equal(shortenHeader(key, line), line, name);
    }
  });

  it("keeps every DKIM tag but shortens the b= payload, also when folded", () => {
    const sig = b64(90);
    const line =
      "DKIM-Signature: v=1; a=rsa-sha256; c=relaxed/relaxed; d=gmx.de;\n\ts=s31663417; t=1794589537;\n" +
      "\tbh=qOh4Gn7QEhlzXmoK/8TNJSR7/fcG4EehcHbkCHb09EQ=;\n" +
      "\th=X-UI-Sender-Class:MIME-Version:Message-ID:From:To:Cc:Subject;\n" +
      `\tb=${sig.slice(0, 40)}\n\t ${sig.slice(40)}`;
    const out = shortenHeader("dkim-signature", line);
    assert.equal(
      out,
      "DKIM-Signature: v=1; a=rsa-sha256; c=relaxed/relaxed; d=gmx.de;\n\ts=s31663417; t=1794589537;\n" +
        "\tbh=qOh4Gn7QEhlzXmoK/8TNJSR7/fcG4EehcHbkCHb09EQ=;\n" +
        "\th=X-UI-Sender-Class:MIME-Version:Message-ID:From:To:Cc:Subject;\n" +
        `\tb=${sig.slice(0, 14)}… [${92 - 16} chars truncated]`,
    );
  });

  it("shortens the signature inside DKIM2's s= tag but keeps selector and algorithm", () => {
    const line = `DKIM2-Signature:  i=1; m=1; d=gmx.de;\n s=s31663417:rsa-sha256:${b64(70)}\n   ${b64(270)};`;
    const out = shortenHeader("dkim2-signature", line);
    assert.match(out, /^DKIM2-Signature: {2}i=1; m=1; d=gmx\.de;\n s=s31663417:rsa-sha256:QUJDQUJDQUJDQUJD… \[324 chars truncated\];$/);
  });
});

describe("formatHeaderLines shortening", () => {
  const lines = [
    { key: "received", line: "Received: from mx by mx2" },
    { key: "ui-outboundreport", line: "UI-OutboundReport: notjunk:1;" + "A".repeat(700) },
  ];

  it("shortens long values, names how many, and points to fullHeaders", () => {
    const out = formatHeaderLines(lines);
    assert.match(out, /^Received: from mx by mx2\nUI-OutboundReport: notjunk:1;A+ … \[529 chars truncated\]\n/);
    assert.match(out, /\n\(1 long header value\(s\) shortened; fullHeaders: true shows them in full\.\)$/);
  });

  it("leaves every header untouched with full", () => {
    assert.equal(formatHeaderLines(lines, { full: true }), lines.map((l) => l.line).join("\n"));
  });

  it("falls back to the name in the line when no key is given", () => {
    assert.match(formatHeaderLines([{ line: "X-Big: " + "A".repeat(600) }]), /\[407 chars truncated\]/);
  });
});
