import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  type AttachmentSource,
  fileExtension,
  hitMayMatch,
  listAttachments,
  matchesAttachmentFilter,
  MAX_ATTACHMENT_SCAN,
} from "./attachments.js";
import { type EmailDetail, OpenArchiverError, type SearchParams, type SearchResponse } from "./client.js";

describe("fileExtension", () => {
  it("takes the last extension, lower-cased", () => {
    assert.equal(fileExtension("Scan.2022.PDF"), "pdf");
    assert.equal(fileExtension("dir/photo.heic"), "heic");
    assert.equal(fileExtension("README"), "");
    assert.equal(fileExtension(".hidden"), "");
    assert.equal(fileExtension(undefined), "");
  });
});

describe("matchesAttachmentFilter", () => {
  const pdf = { filename: "a.PDF", mimeType: "application/pdf", sizeBytes: 5000 };
  const jpg = { filename: "b.jpg", mimeType: "image/jpeg; name=b.jpg", sizeBytes: 900 };
  const odd = { filename: "c.pdf", mimeType: "application/octet-stream", sizeBytes: 5000 };

  it("matches MIME prefixes case-insensitively, ignoring parameters", () => {
    assert.ok(matchesAttachmentFilter(jpg, { mimeTypes: ["IMAGE/"] }));
    assert.ok(!matchesAttachmentFilter(pdf, { mimeTypes: ["image/"] }));
  });

  it("treats mimeTypes and extensions as alternatives", () => {
    const filter = { mimeTypes: ["image/"], extensions: [".pdf"] };
    assert.ok(matchesAttachmentFilter(jpg, filter));
    assert.ok(matchesAttachmentFilter(odd, filter), "a .pdf sent as octet-stream still counts");
    assert.ok(!matchesAttachmentFilter({ filename: "x.zip", mimeType: "application/zip" }, filter));
  });

  it("applies minSize on top, leaving out unknown sizes", () => {
    assert.ok(matchesAttachmentFilter(pdf, { extensions: ["pdf"], minSize: 5000 }));
    assert.ok(!matchesAttachmentFilter(jpg, { minSize: 1000 }));
    assert.ok(!matchesAttachmentFilter({ filename: "d.pdf" }, { minSize: 1 }));
    assert.ok(matchesAttachmentFilter({ filename: "d.pdf" }, {}));
  });
});

describe("hitMayMatch", () => {
  const hit = (...names: (string | undefined)[]) => ({ id: "h", attachments: names.map((filename) => ({ filename })) });

  it("rules out an email only for an extension-only filter and fully named attachments", () => {
    assert.ok(!hitMayMatch(hit("a.zip", "b.txt"), { extensions: ["pdf"] }));
    assert.ok(hitMayMatch(hit("a.zip", "b.PDF"), { extensions: ["pdf"] }));
    assert.ok(hitMayMatch(hit("a.zip", undefined), { extensions: ["pdf"] }));
    assert.ok(hitMayMatch(hit(), { extensions: ["pdf"] }));
    assert.ok(hitMayMatch(hit("a.zip"), { extensions: ["pdf"], mimeTypes: ["image/"] }));
    assert.ok(hitMayMatch(hit("a.zip"), { minSize: 10 }));
  });
});

/** A fake client: search returns `hits`, getEmail serves `emails` (or the error mapped to an id). */
function fakeSource(
  hits: SearchResponse["hits"],
  emails: Record<string, EmailDetail | Error>,
  log: { search: SearchParams[]; opened: string[] } = { search: [], opened: [] },
): AttachmentSource {
  return {
    async search(params) {
      log.search.push(params);
      return { hits, total: 60, page: params.page ?? 1, limit: params.limit ?? 20, totalPages: 3, processingTimeMs: 1 };
    },
    async getEmail(id) {
      log.opened.push(id);
      const email = emails[id];
      if (email instanceof Error) throw email;
      if (!email) throw new OpenArchiverError("Not found (404).", 404);
      // Successes take a tick longer than errors, so an error is seen before the queue moves on.
      await new Promise((resolve) => setImmediate(resolve));
      return email;
    },
  };
}

describe("listAttachments", () => {
  const email = (id: string, ...attachments: EmailDetail["attachments"] & object): EmailDetail => ({
    id,
    sentAt: "2022-05-01T00:00:00.000Z",
    senderEmail: `${id}@example.com`,
    attachments,
  });

  it("searches with hasAttachments, opens the hits and keeps matching attachments in search order", async () => {
    const log = { search: [] as SearchParams[], opened: [] as string[] };
    const hash = "d".repeat(64);
    const source = fakeSource(
      [{ id: "e1" }, { id: "e2" }],
      {
        e1: email("e1", { filename: "logo.png", mimeType: "image/png", sizeBytes: 800 }, {
          filename: "photo.jpg",
          mimeType: "image/jpeg",
          sizeBytes: 2_000_000,
          contentHashSha256: hash,
          storagePath: "p/photo.jpg",
        }),
        e2: email("e2", { filename: "x.pdf", mimeType: "application/pdf", sizeBytes: 50_000 }),
      },
      log,
    );
    const result = await listAttachments(source, {
      search: { from: ["*@example.com"], dateFrom: "2022-01-01", sort: "date_asc" },
      filter: { mimeTypes: ["image/"], minSize: 10_000 },
      page: 2,
      pageSize: 99,
    });

    assert.deepEqual(log.search, [
      { from: ["*@example.com"], dateFrom: "2022-01-01", sort: "date_asc", hasAttachments: true, page: 2, limit: MAX_ATTACHMENT_SCAN },
    ]);
    assert.deepEqual(log.opened.sort(), ["e1", "e2"]);
    assert.deepEqual(result.rows, [
      {
        emailId: "e1",
        sentAt: "2022-05-01T00:00:00.000Z",
        sender: "e1@example.com",
        filename: "photo.jpg",
        mimeType: "image/jpeg",
        sizeBytes: 2_000_000,
        sha256: hash,
        storagePath: "p/photo.jpg",
      },
    ]);
    assert.equal(result.opened, 2);
    assert.equal(result.pageHits, 2);
    assert.deepEqual(result.search, { total: 60, page: 2, totalPages: 3, limit: MAX_ATTACHMENT_SCAN, ccBccFallback: undefined });
  });

  it("skips emails whose attachment names rule them out, without opening them", async () => {
    const log = { search: [] as SearchParams[], opened: [] as string[] };
    const source = fakeSource(
      [
        { id: "e1", attachments: [{ filename: "a.zip" }] },
        { id: "e2", attachments: [{ filename: "b.pdf" }] },
      ],
      { e2: email("e2", { filename: "b.pdf", mimeType: "application/pdf", sizeBytes: 10 }) },
      log,
    );
    const result = await listAttachments(source, { search: {}, filter: { extensions: ["pdf"] } });
    assert.deepEqual(log.opened, ["e2"]);
    assert.equal(result.skippedByName, 1);
    assert.equal(result.rows.length, 1);
  });

  it("stops opening at a persistent 429 and lists what is left, keeping what it has", async () => {
    const ids = Array.from({ length: 8 }, (_, i) => `e${i}`);
    const emails: Record<string, EmailDetail | Error> = Object.fromEntries(
      ids.map((id) => [id, email(id, { filename: `${id}.pdf`, mimeType: "application/pdf", sizeBytes: 1 })]),
    );
    emails.e2 = new OpenArchiverError("rate limited", 429);
    emails.e5 = new OpenArchiverError("Request to OpenArchiver failed: boom");
    const log = { search: [] as SearchParams[], opened: [] as string[] };
    const result = await listAttachments(fakeSource(ids.map((id) => ({ id })), emails, log), { search: {}, filter: {} });

    // Four workers start e0–e3; e2's 429 stops the queue, so e4–e7 are never requested.
    assert.deepEqual(log.opened.sort(), ["e0", "e1", "e2", "e3"]);
    assert.deepEqual(result.rateLimited, ["e2", "e4", "e5", "e6", "e7"]);
    assert.deepEqual(result.rows.map((r) => r.emailId), ["e0", "e1", "e3"]);
    assert.deepEqual(result.failed, []);
  });

  it("records other errors per email and goes on", async () => {
    const result = await listAttachments(
      fakeSource([{ id: "e1" }, { id: "gone" }], { e1: email("e1", { filename: "a.txt", sizeBytes: 3 }) }),
      { search: {}, filter: {} },
    );
    assert.equal(result.rows.length, 1);
    assert.deepEqual(result.failed, [{ id: "gone", error: "Not found (404)." }]);
  });
});
