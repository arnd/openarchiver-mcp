import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  formatAttachmentTexts,
  formatAttachmentTextSlice,
  type IndexSearch,
  LOOKUP_MAX_PAGES,
  LOOKUP_PAGE_SIZE,
  lookupIndexedAttachments,
  lookupParams,
  matchAttachmentTexts,
  normalizeExtractedText,
  unavailableLine,
} from "./attachmentText.js";
import { type EmailDetail, OpenArchiverError, type SearchHit, type SearchParams, type SearchResponse } from "./client.js";

const detail: EmailDetail = {
  id: "11111111-2222-3333-4444-555555555555",
  senderEmail: "Billing@Example.test",
  sentAt: "2026-03-04T23:30:00.000Z",
  hasAttachments: true,
  attachments: [
    { filename: "invoice.pdf", mimeType: "application/pdf", storagePath: "s/a" },
    { filename: "logo.png", mimeType: "image/png", storagePath: "s/b" },
  ],
};

/** A fake search returning the given pages and recording every call. */
function fakeSearch(pages: SearchHit[][] | Error): IndexSearch & { calls: SearchParams[] } {
  const calls: SearchParams[] = [];
  return {
    calls,
    async search(params) {
      calls.push(params);
      if (pages instanceof Error) throw pages;
      const hits = pages[(params.page ?? 1) - 1] ?? [];
      const response: SearchResponse = {
        hits,
        total: pages.flat().length,
        page: params.page ?? 1,
        limit: params.limit ?? 10,
        totalPages: pages.length,
        processingTimeMs: 1,
      };
      return response;
    },
  };
}

const filler = (count: number, prefix: string): SearchHit[] =>
  Array.from({ length: count }, (_, i) => ({ id: `${prefix}-${i}`, attachments: [] }));

describe("lookupParams", () => {
  it("searches the sender on the UTC day of the sent time", () => {
    const result = lookupParams(detail);
    assert.ok("params" in result);
    assert.deepEqual(result.params, {
      from: ["Billing@Example.test"],
      dateFrom: "2026-03-04",
      dateTo: "2026-03-04",
      hasAttachments: true,
      sort: "date_asc",
    });
  });

  it("drops a sender the API would read as a pattern or a list", () => {
    for (const senderEmail of ["odd*name@example.test", "a,b@example.test", "", undefined]) {
      const result = lookupParams({ ...detail, senderEmail });
      assert.ok("params" in result);
      assert.equal(result.params.from, undefined);
      assert.match(result.scope, /any sender/);
    }
  });

  it("only filters by hasAttachments when the email says it has some", () => {
    const result = lookupParams({ ...detail, hasAttachments: undefined });
    assert.ok("params" in result && result.params.hasAttachments === undefined);
  });

  it("gives a reason when there is no usable sent date", () => {
    assert.ok("reason" in lookupParams({ ...detail, sentAt: undefined }));
    assert.ok("reason" in lookupParams({ ...detail, sentAt: "not a date" }));
  });
});

describe("lookupIndexedAttachments", () => {
  const ours: SearchHit = {
    id: detail.id.toUpperCase(),
    attachments: [{ filename: "invoice.pdf", content: "Total 42" }],
  };

  it("picks the hit with the email's id, comparing case-insensitively", async () => {
    const source = fakeSearch([[{ id: "other", attachments: [{ filename: "x", content: "no" }] }, ours]]);
    const result = await lookupIndexedAttachments(source, detail);
    assert.deepEqual(result, { found: true, attachments: ours.attachments });
    assert.equal(source.calls.length, 1);
    assert.equal(source.calls[0].limit, LOOKUP_PAGE_SIZE);
  });

  it("pages on until it finds the email", async () => {
    const source = fakeSearch([filler(LOOKUP_PAGE_SIZE, "a"), filler(LOOKUP_PAGE_SIZE, "b"), [ours]]);
    const result = await lookupIndexedAttachments(source, detail);
    assert.ok(result.found);
    assert.deepEqual(
      source.calls.map((c) => c.page),
      [1, 2, 3],
    );
  });

  it("says so when the index has no entry", async () => {
    const source = fakeSearch([filler(3, "a")]);
    const result = await lookupIndexedAttachments(source, detail);
    assert.ok(!result.found);
    assert.match(result.reason, /no entry for this email \(3 hits for sender Billing@Example.test on 2026-03-04/);
  });

  it("gives up after LOOKUP_MAX_PAGES full pages", async () => {
    const pages = Array.from({ length: LOOKUP_MAX_PAGES + 2 }, (_, p) => filler(LOOKUP_PAGE_SIZE, `p${p}`));
    const source = fakeSearch(pages);
    const result = await lookupIndexedAttachments(source, detail);
    assert.ok(!result.found);
    assert.equal(source.calls.length, LOOKUP_MAX_PAGES);
    assert.match(result.reason, new RegExp(`first ${LOOKUP_MAX_PAGES * LOOKUP_PAGE_SIZE} search hits`));
  });

  it("turns a failed search into a reason instead of throwing", async () => {
    const result = await lookupIndexedAttachments(fakeSearch(new OpenArchiverError("HTTP 502")), detail);
    assert.deepEqual(result, { found: false, reason: "the search failed: HTTP 502" });
  });

  it("does not search without a sent date", async () => {
    const source = fakeSearch([[ours]]);
    const result = await lookupIndexedAttachments(source, { ...detail, sentAt: undefined });
    assert.ok(!result.found);
    assert.equal(source.calls.length, 0);
  });
});

describe("normalizeExtractedText", () => {
  it("unifies line ends, drops trailing blanks and shortens blank runs", () => {
    assert.equal(normalizeExtractedText("  \r\nA  \r\n\r\n\r\n\r\nB\t\rC \n\n"), "A\n\nB\nC");
  });
});

describe("matchAttachmentTexts", () => {
  it("pairs by filename, regardless of the index's order", () => {
    const entries = matchAttachmentTexts(detail.attachments ?? [], [
      { filename: "logo.png", content: "" },
      { filename: "invoice.pdf", content: "Total 42\r\n" },
    ]);
    assert.equal(entries.length, 2);
    assert.deepEqual(
      entries.map((e) => [e.index, e.filename, e.text, e.listed, e.sharedName]),
      [
        [0, "invoice.pdf", "Total 42", true, false],
        [1, "logo.png", "", true, false],
      ],
    );
  });

  it("leaves an attachment without index entry at undefined and appends unclaimed texts", () => {
    const entries = matchAttachmentTexts(detail.attachments ?? [], [
      { filename: "invoice.pdf", content: "A" },
      { filename: "inner.txt", content: "B" },
    ]);
    assert.equal(entries[1].text, undefined);
    assert.deepEqual(
      [entries[2].index, entries[2].filename, entries[2].listed, entries[2].text],
      [2, "inner.txt", false, "B"],
    );
  });

  it("flags attachments that share a name", () => {
    const entries = matchAttachmentTexts(
      [{ filename: "scan.pdf" }, { filename: "scan.pdf" }],
      [
        { filename: "scan.pdf", content: "one" },
        { filename: "scan.pdf", content: "two" },
      ],
    );
    assert.deepEqual(
      entries.map((e) => [e.text, e.sharedName]),
      [
        ["one", true],
        ["two", true],
      ],
    );
  });

  it("does not flag shared names whose texts could not be told apart anyway", () => {
    const flags = (texts: string[]) =>
      matchAttachmentTexts(
        texts.map(() => ({ filename: "image001.png" })),
        texts.map((content) => ({ filename: "image001.png", content })),
      ).map((e) => e.sharedName);
    assert.deepEqual(flags(["", " "]), [false, false], "no text at all");
    assert.deepEqual(flags(["", "LOGO"]), [false, false], "only one has text");
    assert.deepEqual(flags(["LOGO", "LOGO\r\n"]), [false, false], "same text after normalizing");
    assert.deepEqual(flags(["LOGO", "OTHER", ""]), [true, true, false], "the empty one stays unflagged");
  });

  it("notices a text cut at the index's default limit", () => {
    const [entry] = matchAttachmentTexts([{ filename: "big.txt" }], [{ filename: "big.txt", content: "x".repeat(1_000_000) }]);
    assert.ok(entry.cappedByIndex);
    const [small] = matchAttachmentTexts([{ filename: "s.txt" }], [{ filename: "s.txt", content: "x".repeat(999_000) }]);
    assert.ok(!small.cappedByIndex);
  });
});

describe("formatAttachmentTexts", () => {
  const entries = matchAttachmentTexts(
    [
      { filename: "a.pdf", mimeType: "application/pdf" },
      { filename: "photo.jpg", mimeType: "image/jpeg" },
      { filename: "broken.docx" },
      { filename: "b.txt", mimeType: "text/plain" },
    ],
    [
      { filename: "a.pdf", content: "0123456789ABCDEF" },
      { filename: "photo.jpg", content: "  " },
      { filename: "b.txt", content: "short" },
    ],
  );

  it("shows each text under its own heading and names attachments without text", () => {
    const out = formatAttachmentTexts(entries);
    assert.match(out, /^--- Attachment text ---/);
    assert.match(out, /### \[0\] a\.pdf \(application\/pdf\) — 16 characters\n0123456789ABCDEF\n/);
    assert.match(out, /### \[1\] photo\.jpg \(image\/jpeg\)\n\(no text extracted — e\.g\. an image, or a scan without OCR\)/);
    assert.match(out, /### \[2\] broken\.docx\n\(no text in the search index — extraction failed/);
    assert.match(out, /### \[3\] b\.txt \(text\/plain\) — 5 characters\nshort$/);
    assert.doesNotMatch(out, /cut after/);
  });

  it("cuts per attachment and says where to continue", () => {
    const out = formatAttachmentTexts(entries, { perAttachment: 10, total: 100 });
    assert.match(out, /\n0123456789\n… \[cut after 10 of 16 characters; continue with attachmentIndex: 0, attachmentTextOffset: 10\]/);
  });

  it("stops at the total and names what it left out", () => {
    const out = formatAttachmentTexts(entries, { perAttachment: 100, total: 16 });
    assert.match(out, /0123456789ABCDEF/);
    assert.match(out, /### \[3\] b\.txt \(text\/plain\) — 5 characters\n\(not shown: the 16-character total is used up; read it with attachmentIndex: 3\)/);
    assert.doesNotMatch(out, /\nshort/);
  });

  it("never cuts a surrogate pair in half", () => {
    const [emoji] = matchAttachmentTexts([{ filename: "e.txt" }], [{ filename: "e.txt", content: "abc😀def" }]);
    const out = formatAttachmentTexts([emoji], { perAttachment: 4 });
    assert.match(out, /\nabc\n… \[cut after 3 of 8 characters; continue with attachmentIndex: 0, attachmentTextOffset: 3\]/);
  });

  it("says so when the index holds no texts at all", () => {
    assert.match(formatAttachmentTexts([]), /holds no attachment texts/);
  });

  it("marks index-only texts and shared names", () => {
    const out = formatAttachmentTexts(
      matchAttachmentTexts([], [
        { filename: "x.pdf", content: "one" },
        { filename: "x.pdf", content: "two" },
      ]),
    );
    assert.match(out, /### \[0\] x\.pdf — only in the search index, not in the attachment list — 3 characters/);
    assert.match(out, /may be swapped/);
  });
});

describe("formatAttachmentTextSlice", () => {
  const [entry] = matchAttachmentTexts([{ filename: "long.pdf" }], [{ filename: "long.pdf", content: "0123456789" }]);

  it("returns the text from the offset on and points to the next part", () => {
    const out = formatAttachmentTextSlice(entry, 2, 5);
    assert.match(out, /### \[0\] long\.pdf — characters 2–7 of 10\n23456\n… \[cut; continue with attachmentIndex: 0, attachmentTextOffset: 7\]/);
  });

  it("marks the end of the text", () => {
    assert.match(formatAttachmentTextSlice(entry, 7, 5), /\n789\n\[end of text\]$/);
  });

  it("explains an offset past the end", () => {
    assert.match(formatAttachmentTextSlice(entry, 10), /attachmentTextOffset 10 is past the end/);
  });

  it("names an attachment without text", () => {
    const [none] = matchAttachmentTexts([{ filename: "scan.tif" }], [{ filename: "scan.tif", content: "" }]);
    assert.match(formatAttachmentTextSlice(none), /no text extracted/);
  });
});

describe("unavailableLine", () => {
  it("is one line", () => {
    const line = unavailableLine("the search failed: HTTP 502");
    assert.equal(line, "Attachment text: unavailable — the search failed: HTTP 502.");
    assert.ok(!line.includes("\n"));
  });
});
