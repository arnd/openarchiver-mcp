import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  attachmentSha256,
  buildSearchQuery,
  encodeEmailId,
  hasSearchFilters,
  matchesCcBcc,
  OpenArchiverClient,
  OpenArchiverError,
  parseContentDispositionFilename,
  readBounded,
  retryAfterMs,
} from "./client.js";

interface Recorded {
  url: string;
  headers: Record<string, string>;
  redirect?: RequestRedirect;
}

/** Build a fetch stub that records the call and returns a canned response. */
function stubFetch(response: Response, recorded: Recorded[] = []): typeof fetch {
  return (async (input: string | URL | Request, init?: RequestInit) => {
    const headers = new Headers(init?.headers);
    recorded.push({
      url: String(input),
      headers: Object.fromEntries(headers.entries()),
      redirect: init?.redirect,
    });
    return response;
  }) as typeof fetch;
}

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json" },
  });
}

describe("parseContentDispositionFilename", () => {
  it("parses a quoted filename", () => {
    assert.equal(
      parseContentDispositionFilename('attachment; filename="invoice.pdf"'),
      "invoice.pdf",
    );
  });

  it("parses an RFC 5987 filename*", () => {
    assert.equal(
      parseContentDispositionFilename("attachment; filename*=UTF-8''r%C3%A9sum%C3%A9.pdf"),
      "résumé.pdf",
    );
  });

  it("returns undefined when absent", () => {
    assert.equal(parseContentDispositionFilename(null), undefined);
  });
});

describe("OpenArchiverClient.search", () => {
  it("builds the search URL and sends the API key header", async () => {
    const recorded: Recorded[] = [];
    const client = new OpenArchiverClient(
      "https://host/api/v1",
      "secret-key",
      stubFetch(jsonResponse({ hits: [], total: 0, page: 1, limit: 10, totalPages: 0, processingTimeMs: 1 }), recorded),
    );

    await client.search({ keywords: "invoice 2026", page: 2, limit: 5, matchingStrategy: "all" });

    assert.equal(recorded.length, 1);
    assert.equal(recorded[0].headers["x-api-key"], "secret-key");
    const url = new URL(recorded[0].url);
    assert.equal(url.pathname, "/api/v1/search");
    assert.equal(url.searchParams.get("keywords"), "invoice 2026");
    assert.equal(url.searchParams.get("page"), "2");
    assert.equal(url.searchParams.get("limit"), "5");
    assert.equal(url.searchParams.get("matchingStrategy"), "all");
  });

  it("maps 401 to an actionable error", async () => {
    const client = new OpenArchiverClient(
      "https://host/api/v1",
      "bad",
      stubFetch(new Response("nope", { status: 401 })),
    );

    await assert.rejects(client.search({ keywords: "x" }), (err: unknown) => {
      assert.ok(err instanceof OpenArchiverError);
      assert.equal(err.status, 401);
      assert.match(err.message, /API_KEY/);
      return true;
    });
  });
});

describe("OpenArchiverClient.getEmail", () => {
  it("encodes the id into the path and maps 404", async () => {
    const recorded: Recorded[] = [];
    const client = new OpenArchiverClient(
      "https://host/api/v1",
      "secret",
      stubFetch(new Response("missing", { status: 404 }), recorded),
    );

    await assert.rejects(client.getEmail("a/b c"), (err: unknown) => {
      assert.ok(err instanceof OpenArchiverError);
      assert.equal(err.status, 404);
      assert.match(err.message, /No archived email with this id/);
      return true;
    });
    assert.match(recorded[0].url, /\/api\/v1\/archived-emails\/a%2Fb%20c$/);
  });
});

describe("OpenArchiverClient.checkIntegrity", () => {
  it("encodes the id into the integrity path and returns the report array", async () => {
    const recorded: Recorded[] = [];
    const report = [
      { type: "email", id: "abc", isValid: true, storedHash: "aa", computedHash: "aa" },
    ];
    const client = new OpenArchiverClient(
      "https://host/api/v1",
      "secret",
      stubFetch(jsonResponse(report), recorded),
    );

    const result = await client.checkIntegrity("a/b c");
    assert.deepEqual(result, report);
    assert.match(recorded[0].url, /\/api\/v1\/integrity\/a%2Fb%20c$/);
    assert.equal(recorded[0].headers["x-api-key"], "secret");
  });

  it("maps 404 to an actionable error", async () => {
    const client = new OpenArchiverClient(
      "https://host/api/v1",
      "secret",
      stubFetch(new Response("missing", { status: 404 })),
    );
    await assert.rejects(client.checkIntegrity("nope"), (err: unknown) => {
      assert.ok(err instanceof OpenArchiverError);
      assert.equal(err.status, 404);
      return true;
    });
  });

  it("rejects a non-array payload instead of passing it on", async () => {
    const client = new OpenArchiverClient(
      "https://host/api/v1",
      "secret",
      stubFetch(jsonResponse({ message: "something else" })),
    );
    await assert.rejects(client.checkIntegrity("abc"), (err: unknown) => {
      assert.ok(err instanceof OpenArchiverError);
      assert.match(err.message, /expected a list of results/);
      return true;
    });
  });
});

describe("OpenArchiverClient.download", () => {
  it("returns bytes, content-type and the parsed filename", async () => {
    const payload = Buffer.from("PDFDATA");
    const response = new Response(payload, {
      status: 200,
      headers: {
        "content-type": "application/pdf",
        "content-disposition": 'attachment; filename="report.pdf"',
      },
    });
    const client = new OpenArchiverClient("https://host/api/v1", "secret", stubFetch(response));

    const result = await client.download("open-archiver/x/attachments/report.pdf");
    assert.equal(result.contentType, "application/pdf");
    assert.equal(result.filename, "report.pdf");
    assert.deepEqual(result.bytes, payload);
  });

  it("explains a 404 as a possible permission scope, not just a wrong path", async () => {
    const client = new OpenArchiverClient(
      "https://host/api/v1",
      "secret",
      stubFetch(new Response("nope", { status: 404 })),
    );
    await assert.rejects(client.download("open-archiver/x/attachments/y.pdf"), (err: unknown) => {
      assert.ok(err instanceof OpenArchiverError);
      assert.equal(err.status, 404);
      assert.match(err.message, /role does not cover/);
      return true;
    });
  });

  it("falls back to the last path segment when no header is present", async () => {
    const client = new OpenArchiverClient(
      "https://host/api/v1",
      "secret",
      stubFetch(new Response(Buffer.from("x"), { status: 200 })),
    );
    const result = await client.download("a/b/file.bin");
    assert.equal(result.filename, "file.bin");
  });
});

describe("OpenArchiverClient redirects", () => {
  it("never lets fetch follow a redirect", async () => {
    const recorded: Recorded[] = [];
    const client = new OpenArchiverClient("https://host/api/v1", "secret", stubFetch(jsonResponse([]), recorded));
    await client.checkIntegrity("abc");
    assert.equal(recorded[0].redirect, "manual");
  });

  it("turns a 3xx into an actionable error naming the target", async () => {
    const redirect = new Response(null, { status: 301, headers: { location: "https://elsewhere.example/api/v1/search" } });
    const client = new OpenArchiverClient("http://host/api/v1", "secret", stubFetch(redirect));
    await assert.rejects(client.search({ keywords: "x" }), (err: unknown) => {
      assert.ok(err instanceof OpenArchiverError);
      assert.equal(err.status, 301);
      assert.match(err.message, /redirect \(301\) to https:\/\/elsewhere\.example/);
      assert.match(err.message, /OPENARCHIVER_BASE_URL/);
      return true;
    });
  });
});

describe("encodeEmailId", () => {
  it("encodes a normal id as a single path segment", () => {
    assert.equal(encodeEmailId("0b6c1d2e-aaaa-4bbb-8ccc-123456789abc"), "0b6c1d2e-aaaa-4bbb-8ccc-123456789abc");
    assert.equal(encodeEmailId("a/../b"), "a%2F..%2Fb");
    assert.equal(encodeEmailId("%2e%2e"), "%252e%252e");
  });

  for (const bad of ["", "   ", ".", "..", "abc\n", "a\u0000b"]) {
    it(`rejects ${JSON.stringify(bad)}`, () => {
      assert.throws(() => encodeEmailId(bad), OpenArchiverError);
    });
  }

  it("rejects a dot-segment id before any request is sent", async () => {
    const recorded: Recorded[] = [];
    const client = new OpenArchiverClient("https://host/api/v1", "secret", stubFetch(jsonResponse({}), recorded));
    await assert.rejects(client.getEmail(".."), /Invalid email id/);
    await assert.rejects(client.checkIntegrity("."), /Invalid email id/);
    assert.equal(recorded.length, 0);
  });
});

/** A body streamed in chunks without a Content-Length header. */
function streamedResponse(chunks: number, chunkSize: number, init?: ResponseInit): Response {
  let sent = 0;
  const stream = new ReadableStream<Uint8Array>({
    pull(controller) {
      if (sent++ < chunks) controller.enqueue(new Uint8Array(chunkSize).fill(0x61));
      else controller.close();
    },
  });
  return new Response(stream, init);
}

describe("readBounded", () => {
  it("returns a body within the limit", async () => {
    const bytes = await readBounded(streamedResponse(3, 10), 30);
    assert.equal(bytes.length, 30);
  });

  it("rejects up front when Content-Length exceeds the limit", async () => {
    const res = new Response("x".repeat(100), { headers: { "content-length": "100" } });
    await assert.rejects(readBounded(res, 50), /exceeds the 50-byte limit/);
  });

  it("aborts a streamed body without Content-Length once it passes the limit", async () => {
    await assert.rejects(readBounded(streamedResponse(1000, 1024), 4096), /exceeds the 4096-byte limit/);
  });
});

describe("OpenArchiverClient response size limit", () => {
  it("applies the configured limit to JSON responses", async () => {
    const big = jsonResponse({ hits: [], filler: "x".repeat(2000) });
    const client = new OpenArchiverClient("https://host/api/v1", "secret", stubFetch(big), 30_000, 1000);
    await assert.rejects(client.search({ keywords: "x" }), (err: unknown) => {
      assert.ok(err instanceof OpenArchiverError);
      assert.match(err.message, /OPENARCHIVER_MAX_RESPONSE_BYTES/);
      return true;
    });
  });

  it("applies the configured limit to downloads", async () => {
    const res = streamedResponse(10, 1024, { headers: { "content-type": "application/pdf" } });
    const client = new OpenArchiverClient("https://host/api/v1", "secret", stubFetch(res), 30_000, 5000);
    await assert.rejects(client.download("a/b.pdf"), /exceeds the 5000-byte limit/);
  });

  it("reports invalid JSON as an OpenArchiverError", async () => {
    const res = new Response("<html>proxy error</html>", { status: 200 });
    const client = new OpenArchiverClient("https://host/api/v1", "secret", stubFetch(res));
    await assert.rejects(client.getEmail("abc"), /not valid JSON/);
  });

  it("keeps only a bounded error body for the message", async () => {
    const res = streamedResponse(10_000, 1024, { status: 500 });
    const client = new OpenArchiverClient("https://host/api/v1", "secret", stubFetch(res));
    await assert.rejects(client.search({ keywords: "x" }), (err: unknown) => {
      assert.ok(err instanceof OpenArchiverError);
      assert.equal(err.status, 500);
      // body exceeds the error-body cap, so it is dropped rather than buffered
      assert.equal(err.message, "OpenArchiver request failed (500)");
      return true;
    });
  });
});

describe("search filters", () => {
  it("serialises every filter the way the API expects", () => {
    const q = buildSearchQuery({
      keywords: "  invoice ",
      from: ["*@telekom.de", " billing@x.de "],
      notFrom: ["noreply@*"],
      to: ["me@example.com"],
      notTo: ["list@example.com"],
      cc: ["carol@example.com", "dave@example.com"],
      bcc: ["eve@example.com"],
      mailboxes: ["me@example.com"],
      dateFrom: "2025-01-01",
      dateTo: "2025-12-31",
      hasAttachments: false,
      searchIn: ["subject", "attachment_content"],
      sort: "date_asc",
    });
    assert.equal(q.get("keywords"), "invoice");
    assert.equal(q.get("from"), "*@telekom.de,billing@x.de");
    assert.equal(q.get("notFrom"), "noreply@*");
    assert.equal(q.get("to"), "me@example.com");
    assert.equal(q.get("notTo"), "list@example.com");
    assert.equal(q.get("cc"), "carol@example.com,dave@example.com");
    assert.equal(q.get("bcc"), "eve@example.com");
    assert.equal(q.get("mailboxes"), "me@example.com");
    assert.equal(q.get("dateFrom"), "2025-01-01");
    assert.equal(q.get("dateTo"), "2025-12-31");
    assert.equal(q.get("hasAttachments"), "false");
    assert.equal(q.get("searchIn"), "subject,attachment_content");
    assert.equal(q.get("sort"), "date_asc");
  });

  it("omits unset filters and empty keywords", () => {
    const q = buildSearchQuery({ keywords: "  ", from: [], hasAttachments: undefined });
    assert.equal(q.toString(), "");
  });

  it("knows which parameters count as filters", () => {
    assert.equal(hasSearchFilters({}), false);
    assert.equal(hasSearchFilters({ from: [] }), false);
    assert.equal(hasSearchFilters({ from: ["a@b.c"] }), true);
    assert.equal(hasSearchFilters({ dateTo: "2025-01-01" }), true);
    assert.equal(hasSearchFilters({ hasAttachments: false }), true);
    assert.equal(hasSearchFilters({ cc: ["a@b.c"] }), true);
    assert.equal(hasSearchFilters({ bcc: ["a@b.c"] }), true);
  });

  it("allows a filter-only search without keywords", async () => {
    const recorded: Recorded[] = [];
    const empty = { hits: [], total: 0, page: 1, limit: 10, totalPages: 0, processingTimeMs: 1 };
    const client = new OpenArchiverClient("https://host/api/v1", "k", stubFetch(jsonResponse(empty), recorded));
    await client.search({ from: ["*@example.com"] });
    const url = new URL(recorded[0].url);
    assert.equal(url.searchParams.has("keywords"), false);
    assert.equal(url.searchParams.get("from"), "*@example.com");
  });

  it("rejects a search with neither keywords nor filters before sending it", async () => {
    const recorded: Recorded[] = [];
    const client = new OpenArchiverClient("https://host/api/v1", "k", stubFetch(jsonResponse({}), recorded));
    await assert.rejects(client.search({ sort: "date_asc" }), /Provide keywords, or at least one filter/);
    assert.equal(recorded.length, 0);
  });
});

describe("cc/bcc filters", () => {
  const hit = (id: string, cc: string[] = [], bcc: string[] = []) => ({ id, cc, bcc });
  const page = (hits: ReturnType<typeof hit>[]) => ({
    hits,
    total: 40,
    page: 1,
    limit: 10,
    totalPages: 4,
    processingTimeMs: 1,
  });

  /** fetch stub that answers the cc probe with `probeStatus` and every search with `searchBody`. */
  function routedFetch(probeStatus: number, searchBody: unknown, recorded: Recorded[]): typeof fetch {
    return (async (input: string | URL | Request) => {
      const url = new URL(String(input));
      recorded.push({ url: url.toString(), headers: {} });
      if (url.searchParams.get("cc") === "*") {
        return jsonResponse({ message: "probe" }, probeStatus);
      }
      return jsonResponse(searchBody);
    }) as typeof fetch;
  }

  it("matches cc and bcc exactly, case-insensitively, each in its own field", () => {
    const h = hit("1", ["Carol@Example.com"], ["eve@example.com"]);
    assert.equal(matchesCcBcc(h, { cc: ["carol@example.com"] }), true);
    assert.equal(matchesCcBcc(h, { cc: ["eve@example.com"] }), false);
    assert.equal(matchesCcBcc(h, { cc: ["x@y.z", "carol@example.com"], bcc: ["eve@example.com"] }), true);
    assert.equal(matchesCcBcc(h, { bcc: ["carol@example.com"] }), false);
    assert.equal(matchesCcBcc({ id: "2" }, { cc: ["carol@example.com"] }), false);
    assert.equal(matchesCcBcc({ id: "2" }, {}), true);
  });

  it("sends cc/bcc to a 0.7.0+ server and probes only once", async () => {
    const recorded: Recorded[] = [];
    const body = page([hit("1", ["carol@example.com"])]);
    const client = new OpenArchiverClient("https://host/api/v1", "k", routedFetch(400, body, recorded));
    const first = await client.search({ keywords: "x", cc: ["carol@example.com"] });
    await client.search({ bcc: ["eve@example.com"] });
    assert.equal(recorded.length, 3, "one probe plus two searches");
    const search = new URL(recorded[1].url);
    assert.equal(search.searchParams.get("cc"), "carol@example.com");
    assert.equal(search.searchParams.has("to"), false);
    assert.equal(new URL(recorded[2].url).searchParams.get("bcc"), "eve@example.com");
    assert.equal(first.ccBccFallback, undefined);
    assert.equal(first.total, 40);
  });

  it("does not probe when no cc/bcc filter is set", async () => {
    const recorded: Recorded[] = [];
    const client = new OpenArchiverClient("https://host/api/v1", "k", routedFetch(400, page([]), recorded));
    await client.search({ keywords: "x", to: ["bob@example.com"] });
    assert.equal(recorded.length, 1);
  });

  it("falls back on an older server: narrows by `to`, filters the page itself", async () => {
    const recorded: Recorded[] = [];
    const body = page([hit("1", ["carol@example.com"]), hit("2", [], ["carol@example.com"]), hit("3")]);
    const client = new OpenArchiverClient("https://host/api/v1", "k", routedFetch(200, body, recorded));
    const result = await client.search({ keywords: "x", cc: ["carol@example.com"] });
    const search = new URL(recorded[1].url);
    assert.equal(search.searchParams.has("cc"), false, "cc is not sent to a server that ignores it");
    assert.equal(search.searchParams.get("to"), "carol@example.com");
    assert.deepEqual(result.hits.map((h) => h.id), ["1"]);
    assert.deepEqual(result.ccBccFallback, { pageHits: 3, kept: 1 });
  });

  it("keeps the caller's own `to` filter in the fallback", async () => {
    const recorded: Recorded[] = [];
    const client = new OpenArchiverClient("https://host/api/v1", "k", routedFetch(200, page([]), recorded));
    await client.search({ to: ["bob@example.com"], cc: ["carol@example.com"], bcc: ["eve@example.com"] });
    const search = new URL(recorded[1].url);
    assert.equal(search.searchParams.get("to"), "bob@example.com");
    assert.equal(search.searchParams.has("bcc"), false);
  });

  it("does not cache a failed probe", async () => {
    const recorded: Recorded[] = [];
    const client = new OpenArchiverClient("https://host/api/v1", "k", routedFetch(503, page([]), recorded));
    await assert.rejects(client.search({ cc: ["carol@example.com"] }), /\(503\)/);
    await assert.rejects(client.search({ cc: ["carol@example.com"] }), /\(503\)/);
    assert.equal(recorded.length, 2, "probed again after the failure");
  });
});

describe("OpenArchiverClient.suggestValues", () => {
  it("asks /search/facets for the field and the trimmed query", async () => {
    const recorded: Recorded[] = [];
    const client = new OpenArchiverClient(
      "https://host/api/v1",
      "k",
      stubFetch(jsonResponse({ values: ["alice@example.com"] }), recorded),
    );
    assert.deepEqual(await client.suggestValues("from", "  ali "), ["alice@example.com"]);
    const url = new URL(recorded[0].url);
    assert.equal(url.pathname, "/api/v1/search/facets");
    assert.equal(url.searchParams.get("field"), "from");
    assert.equal(url.searchParams.get("query"), "ali");
  });

  it("leaves out an empty query", async () => {
    const recorded: Recorded[] = [];
    const client = new OpenArchiverClient("https://host/api/v1", "k", stubFetch(jsonResponse({ values: [] }), recorded));
    await client.suggestValues("mailboxes");
    assert.equal(new URL(recorded[0].url).search, "?field=mailboxes");
  });

  it("rejects a response that is not a list of strings", async () => {
    for (const body of [{}, { values: "x" }, { values: [1] }]) {
      const client = new OpenArchiverClient("https://host/api/v1", "k", stubFetch(jsonResponse(body)));
      await assert.rejects(client.suggestValues("from", "x"), /facets endpoint/);
    }
  });

  it("explains a 404 as a missing endpoint on old versions", async () => {
    const client = new OpenArchiverClient("https://host/api/v1", "k", stubFetch(jsonResponse({}, 404)));
    await assert.rejects(client.suggestValues("from"), /needs 0\.5\.2\+/);
  });
});

describe("attachmentSha256", () => {
  it("returns a well-formed hash lower-cased, otherwise undefined", () => {
    assert.equal(attachmentSha256({ contentHashSha256: ` ${"AB".repeat(32)} ` }), "ab".repeat(32));
    assert.equal(attachmentSha256({}), undefined);
    assert.equal(attachmentSha256({ contentHashSha256: null }), undefined);
    assert.equal(attachmentSha256({ contentHashSha256: "abc" }), undefined);
  });
});

describe("retryAfterMs", () => {
  it("reads Retry-After seconds or date, else RateLimit-Reset", () => {
    assert.equal(retryAfterMs(new Headers({ "retry-after": "42" })), 42_000);
    const now = Date.parse("2026-12-13T10:00:00Z");
    assert.equal(retryAfterMs(new Headers({ "retry-after": "Sun, 13 Dec 2026 10:00:30 GMT" }), now), 30_000);
    assert.equal(retryAfterMs(new Headers({ "ratelimit-reset": "17" })), 17_000);
    assert.equal(retryAfterMs(new Headers({ "retry-after": "soon" })), undefined);
    assert.equal(retryAfterMs(new Headers()), undefined);
  });
});

describe("rate limiting (429)", () => {
  const ok = { id: "e1" };
  const limited = (headers: Record<string, string> = {}) =>
    new Response(JSON.stringify({ status: 429, message: "Too many requests" }), { status: 429, headers });

  /** A fetch that answers with the given responses in turn. */
  function sequence(responses: Response[], calls: string[] = []): typeof fetch {
    return (async (input: string | URL | Request) => {
      calls.push(String(input));
      const next = responses.shift();
      if (!next) throw new Error("unexpected extra request");
      return next;
    }) as typeof fetch;
  }

  it("waits as Retry-After says and retries", async () => {
    const waits: number[] = [];
    const calls: string[] = [];
    const client = new OpenArchiverClient(
      "https://host/api/v1",
      "k",
      sequence([limited({ "retry-after": "3" }), jsonResponse(ok)], calls),
      30_000,
      undefined,
      { sleep: async (ms) => void waits.push(ms) },
    );
    assert.deepEqual(await client.getEmail("e1"), ok);
    assert.equal(calls.length, 2);
    assert.deepEqual(waits, [3_250]);
  });

  it("backs off exponentially without a hint", async () => {
    const waits: number[] = [];
    const client = new OpenArchiverClient(
      "https://host/api/v1",
      "k",
      sequence([limited(), limited(), jsonResponse(ok)]),
      30_000,
      undefined,
      { sleep: async (ms) => void waits.push(ms) },
    );
    await client.getEmail("e1");
    assert.deepEqual(waits, [2_250, 4_250]);
  });

  it("gives up with an actionable 429 once the next wait would exceed the budget", async () => {
    const waits: number[] = [];
    const client = new OpenArchiverClient(
      "https://host/api/v1",
      "k",
      sequence([limited({ "retry-after": "30" }), limited({ "retry-after": "40" })]),
      30_000,
      undefined,
      { maxWaitMs: 60_000, sleep: async (ms) => void waits.push(ms) },
    );
    await assert.rejects(client.getEmail("e1"), (err: OpenArchiverError) => {
      assert.equal(err.status, 429);
      assert.match(err.message, /rate limit .*\(429\).*OPENARCHIVER_RATE_LIMIT_WAIT_MS/);
      return true;
    });
    assert.deepEqual(waits, [30_250]);
  });

  it("does not retry when the budget is 0", async () => {
    const calls: string[] = [];
    const client = new OpenArchiverClient("https://host/api/v1", "k", sequence([limited()], calls), 30_000, undefined, {
      maxWaitMs: 0,
      sleep: async () => assert.fail("must not wait"),
    });
    await assert.rejects(client.getEmail("e1"), { status: 429 });
    assert.equal(calls.length, 1);
  });
});
