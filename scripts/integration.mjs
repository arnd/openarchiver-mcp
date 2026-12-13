#!/usr/bin/env node
// End-to-end integration test: bring up a throwaway OpenArchiver stack with docker
// compose, bootstrap it (auto-create admin -> login -> API key -> mbox ingestion
// source), wait for the import + search index to populate, then drive the *built*
// MCP server (dist/index.js) over stdio against that instance and assert that
// search_archive, suggest_archive_values, get_email, list_attachments, check_integrity and get_attachment all work against
// the real REST API.
//
// Requires Docker + `docker compose` v2. Creates and (in `finally`) destroys the
// stack with `down -v`, so each run starts from zero users — which lets
// ADMIN_EMAIL/ADMIN_PASSWORD auto-create the admin via GET /api/v1/auth/status.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";

const repoRoot = join(dirname(fileURLToPath(import.meta.url)), "..");
const COMPOSE_FILE = join(repoRoot, "test/integration/docker-compose.test.yml");

// Which OpenArchiver image to test against. Default: the newest release in
// .github/oa-snapshot.json (the same list the CI matrix uses); override via the
// OA_IMAGE_TAG env var or the first CLI arg, e.g.
//   OA_IMAGE_TAG=v0.5.2 npm run test:integration
//   npm run test:integration -- v0.5.2
// Only OSS semver tags (v0.1.1 … v0.6.x) are freely pullable; v1.x exist only as
// `-enterprise` images (license required), e.g. OA_IMAGE_TAG=v1.4.2-enterprise.
const OA_IMAGE_TAG =
  process.env.OA_IMAGE_TAG ||
  process.argv[2] ||
  JSON.parse(readFileSync(join(repoRoot, ".github/oa-snapshot.json"), "utf8")).releases[0];
// Per-tag compose project keeps containers/volumes isolated between versions.
const PROJECT = `oa-int-${OA_IMAGE_TAG.replace(/[^a-z0-9]+/gi, "-").toLowerCase()}`;
const COMPOSE = ["compose", "-p", PROJECT, "-f", COMPOSE_FILE];

const BASE_URL = "http://localhost:3000";
const API = `${BASE_URL}/api/v1`;
// Must match test/integration/test.env (ADMIN_EMAIL / ADMIN_PASSWORD).
const ADMIN_EMAIL = "admin@example.com";
const ADMIN_PASSWORD = "integration-test-password";
const NEEDLE = "MCPINTEGRATIONNEEDLE";
// Emails in test/integration/fixtures/test.mbox carrying NEEDLE (incl. the reply's subject).
const FIXTURE_NEEDLE_EMAILS = 3;
const MBOX_PATH = "/fixtures/test.mbox"; // path inside the open-archiver container
const READY_TIMEOUT_MS = 180_000;
const INDEX_TIMEOUT_MS = 180_000;

function dc(args, opts = {}) {
  // OA_IMAGE_TAG is read by docker compose for ${OA_IMAGE_TAG} interpolation in the compose file.
  const env = { ...process.env, OA_IMAGE_TAG, ...opts.env };
  const res = spawnSync("docker", [...COMPOSE, ...args], { stdio: "inherit", ...opts, env });
  if (res.error) throw res.error;
  return res.status ?? 0;
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function pollUntil(label, timeoutMs, fn) {
  const deadline = Date.now() + timeoutMs;
  let lastErr;
  while (Date.now() < deadline) {
    try {
      const result = await fn();
      if (result !== undefined) return result;
    } catch (err) {
      lastErr = err;
    }
    await sleep(2000);
  }
  throw new Error(`Timed out waiting for ${label} after ${timeoutMs} ms` + (lastErr ? `: ${lastErr.message}` : ""));
}

async function bootstrap() {
  // GET /auth/status reports setup state; polling it is also our readiness check.
  // Up to v0.5.2 it *additionally* auto-created the admin from ADMIN_EMAIL/ADMIN_PASSWORD
  // as a side effect. Upstream removed that in the v0.5.3 dev line ("this endpoint is a
  // read-only probe and must never provision an account as a side effect"), so provision
  // explicitly via POST /auth/setup, which exists in every version we test and returns a
  // login result. Falls back to /auth/login when the admin already exists.
  const needsSetup = await pollUntil("OpenArchiver to become ready", READY_TIMEOUT_MS, async () => {
    const res = await fetch(`${API}/auth/status`);
    if (!res.ok) return undefined;
    const body = await res.json();
    return Boolean(body.needsSetup);
  });

  let accessToken;
  if (needsSetup) {
    const setupRes = await fetch(`${API}/auth/setup`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        email: ADMIN_EMAIL,
        password: ADMIN_PASSWORD,
        first_name: "Admin",
        last_name: "User",
      }),
    });
    if (!setupRes.ok) throw new Error(`admin setup failed (${setupRes.status}): ${await setupRes.text()}`);
    ({ accessToken } = await setupRes.json());
  } else {
    const loginRes = await fetch(`${API}/auth/login`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ email: ADMIN_EMAIL, password: ADMIN_PASSWORD }),
    });
    if (!loginRes.ok) throw new Error(`login failed (${loginRes.status}): ${await loginRes.text()}`);
    ({ accessToken } = await loginRes.json());
  }
  assert.ok(accessToken, "auth response had no accessToken");
  const bearer = { authorization: `Bearer ${accessToken}`, "content-type": "application/json" };

  const keyRes = await fetch(`${API}/api-keys`, {
    method: "POST",
    headers: bearer,
    body: JSON.stringify({ name: "integration-test", expiresInDays: 1 }),
  });
  if (!keyRes.ok) throw new Error(`api-key creation failed (${keyRes.status}): ${await keyRes.text()}`);
  const { key } = await keyRes.json();
  assert.ok(key, "api-key response had no key");

  const sourceRes = await fetch(`${API}/ingestion-sources`, {
    method: "POST",
    headers: bearer,
    body: JSON.stringify({
      name: "integration-mbox",
      provider: "mbox_import",
      providerConfig: { type: "mbox_import", localFilePath: MBOX_PATH },
    }),
  });
  if (!sourceRes.ok) {
    throw new Error(`ingestion source creation failed (${sourceRes.status}): ${await sourceRes.text()}`);
  }
  // Creation runs testConnection() and, on success, flips status to auth_success,
  // which auto-triggers the initial mbox import (no explicit /import call needed).

  // Wait until the imported emails are searchable (import + Meili/Tika indexing is async).
  await pollUntil("emails to be indexed", INDEX_TIMEOUT_MS, async () => {
    const res = await fetch(`${API}/search?keywords=${NEEDLE}&limit=10`, {
      headers: { "X-API-KEY": key },
    });
    if (!res.ok) return undefined;
    const data = await res.json();
    // Wait for the whole fixture, not just the first hit, so no assertion races the indexer.
    if ((data.total ?? 0) >= FIXTURE_NEEDLE_EMAILS) return true;
    return undefined;
  });

  return key;
}

function toolText(result) {
  assert.ok(!result.isError, `tool returned an error: ${JSON.stringify(result.content)}`);
  return (result.content ?? [])
    .filter((c) => c.type === "text")
    .map((c) => c.text)
    .join("\n");
}

async function runMcpAssertions(apiKey) {
  const transport = new StdioClientTransport({
    command: process.execPath,
    args: [join(repoRoot, "dist/index.js")],
    env: {
      ...process.env,
      OPENARCHIVER_BASE_URL: BASE_URL,
      OPENARCHIVER_API_KEY: apiKey,
    },
  });
  const client = new Client({ name: "integration-test", version: "0.0.0" });
  await client.connect(transport);
  try {
    // 1. search_archive finds our needle emails.
    const search = toolText(await client.callTool({ name: "search_archive", arguments: { keywords: NEEDLE } }));
    assert.match(search, new RegExp(NEEDLE), "search_archive output did not contain the needle subject");
    const id = search.match(/^\s*id:\s*(\S+)/m)?.[1];
    assert.ok(id, `could not extract an email id from search_archive output:\n${search}`);
    console.log(`  search_archive ok (found id ${id})`);

    // 1b. Structured filters (OpenArchiver 0.5.2+). The fixture holds two needle mails from
    //     alice@example.com to bob@example.com on 2026-06-01 (only the second has an attachment)
    //     and Bob's reply from bob@example.net, which has NEEDLE only in its "Re:" subject.
    //     Each filter is checked in a narrowing and an excluding direction, so a server that
    //     silently ignored the parameter would fail the check.
    const hitCount = (out) => [...out.matchAll(/^\s*id:\s*\S+/gm)].length;
    const searchWith = async (args) =>
      toolText(await client.callTool({ name: "search_archive", arguments: args }));

    const bySender = await searchWith({ from: ["*@example.com"], sort: "date_asc" });
    assert.equal(hitCount(bySender), 2, `filter-only search by sender domain:\n${bySender}`);
    assert.match(bySender, /^Filters: from \*@example\.com; sorted date_asc/m);
    assert.ok(
      bySender.indexOf("first archived message") < bySender.indexOf("message with attachment"),
      `sort date_asc did not put the older mail first:\n${bySender}`,
    );
    const otherSender = await searchWith({ keywords: NEEDLE, from: ["nobody@nowhere.invalid"] });
    assert.equal(hitCount(otherSender), 0, `from filter was not applied:\n${otherSender}`);

    const withAttachment = await searchWith({ keywords: NEEDLE, hasAttachments: true });
    assert.equal(hitCount(withAttachment), 1, `hasAttachments=true:\n${withAttachment}`);
    assert.match(withAttachment, /message with attachment/);

    const inRange = await searchWith({ keywords: NEEDLE, dateFrom: "2026-06-01", dateTo: "2026-06-01" });
    assert.equal(hitCount(inRange), FIXTURE_NEEDLE_EMAILS, `date range covering the fixture:\n${inRange}`);
    const afterRange = await searchWith({ keywords: NEEDLE, dateFrom: "2026-06-02" });
    assert.equal(hitCount(afterRange), 0, `dateFrom after the fixture:\n${afterRange}`);

    const toBob = await searchWith({ keywords: NEEDLE, to: ["bob@*"], notFrom: ["alice@example.com"] });
    assert.equal(hitCount(toBob), 0, `notFrom did not exclude the sender:\n${toBob}`);
    console.log("  search_archive filters ok (from, notFrom, to, dates, hasAttachments, sort)");

    // 1b'. cc/bcc check only their own field: Carol is Cc of the first mail, Dave Bcc of the
    //      second, Bob is in To of both. OpenArchiver 0.7.0+ filters server-side; older versions
    //      get the client fallback (`to` on the server, exact cc/bcc check on the page), which
    //      must give the same hits and say so in the output.
    const ccCarol = await searchWith({ keywords: NEEDLE, cc: ["carol@example.com"] });
    assert.equal(hitCount(ccCarol), 1, `cc filter:\n${ccCarol}`);
    assert.match(ccCarol, /first archived message/);
    assert.match(ccCarol, /^ {3}cc: carol@example\.com$/m, `hit did not list its cc:\n${ccCarol}`);
    const ccBob = await searchWith({ keywords: NEEDLE, cc: ["bob@example.com"] });
    assert.equal(hitCount(ccBob), 0, `cc must not match a To recipient:\n${ccBob}`);
    const bccDave = await searchWith({ keywords: NEEDLE, bcc: ["dave@example.com"] });
    assert.equal(hitCount(bccDave), 1, `bcc filter:\n${bccDave}`);
    assert.match(bccDave, /message with attachment/);
    // get_email keeps To, Cc and Bcc apart (the API's `recipients` mixes them).
    const ccMail = toolText(
      await client.callTool({ name: "get_email", arguments: { id: ccCarol.match(/^\s*id:\s*(\S+)/m)[1] } }),
    );
    assert.match(ccMail, /^To: Bob Example <bob@example\.com>\nCc: Carol Example <carol@example\.com>\nDate: /m, `get_email To/Cc:\n${ccMail}`);
    const bccMail = toolText(
      await client.callTool({ name: "get_email", arguments: { id: bccDave.match(/^\s*id:\s*(\S+)/m)[1] } }),
    );
    assert.match(bccMail, /^To: Bob Example <bob@example\.com>\nBcc: Dave Example <dave@example\.com>\nDate: /m, `get_email To/Bcc:\n${bccMail}`);
    const fallback = /cannot filter by cc\/bcc itself/.test(ccCarol);
    console.log(`  search_archive cc/bcc ok (${fallback ? "client-side fallback, OpenArchiver < 0.7.0" : "server-side"}; get_email splits To/Cc/Bcc)`);

    // 1b''. suggest_archive_values finds the exact sender address from part of the name.
    const suggested = toolText(
      await client.callTool({ name: "suggest_archive_values", arguments: { field: "from", query: "alice" } }),
    );
    assert.match(suggested, /^- alice@example\.com$/m, `suggest_archive_values(from, alice):\n${suggested}`);
    assert.doesNotMatch(suggested, /bob@example\.net/, `suggestions not narrowed by the query:\n${suggested}`);
    const common = toolText(
      await client.callTool({ name: "suggest_archive_values", arguments: { field: "from" } }),
    );
    assert.match(common, /^- bob@example\.net$/m, `most common senders:\n${common}`);
    console.log("  suggest_archive_values ok (query narrows, empty query lists the common senders)");

    // 1c. get_email lists the thread: Bob's reply (In-Reply-To the first mail) shares its thread.
    //     References only, the open email marked, and the subject elided where it is just "Re:".
    const replySearch = await searchWith({ keywords: "THREADREPLYNEEDLE" });
    const replyId = replySearch.match(/^\s*id:\s*(\S+)/m)?.[1];
    assert.ok(replyId, `could not find the reply email:\n${replySearch}`);
    const reply = toolText(await client.callTool({ name: "get_email", arguments: { id: replyId } }));
    assert.match(reply, /^Thread \(2 messages/m, `get_email did not list the thread:\n${reply}`);
    assert.match(reply, /^\s+1\. 2026-06-01 09:00 {2}Alice Example {2}id: \S+$/m, `first thread member:\n${reply}`);
    assert.match(reply, new RegExp(`^→ 2\\. 2026-06-01 11:15 {2}Bob Example {2}id: ${replyId} {2}\\(this email\\)$`, "m"));
    const withAttachmentId = withAttachment.match(/^\s*id:\s*(\S+)/m)?.[1];
    const single = toolText(await client.callTool({ name: "get_email", arguments: { id: withAttachmentId } }));
    assert.doesNotMatch(single, /^Thread \(/m, `single-message thread should show no block:\n${single}`);
    console.log("  get_email thread ok (2-message thread listed, single message without block)");

    // 2. get_email returns metadata + body for that id.
    const email = toolText(await client.callTool({ name: "get_email", arguments: { id } }));
    assert.match(email, new RegExp(NEEDLE), "get_email output did not contain the needle");
    assert.doesNotMatch(email, /--- Headers ---/, "get_email showed headers without includeHeaders");
    const withHeaders = toolText(
      await client.callTool({ name: "get_email", arguments: { id, includeHeaders: true } }),
    );
    assert.match(
      withHeaders,
      /--- Headers ---\n[\s\S]*^Message-ID: <needle-000\d@example\.(com|net)>$[\s\S]*--- Body ---/m,
      `get_email(includeHeaders) did not show the original headers:\n${withHeaders}`,
    );
    console.log("  get_email includeHeaders ok (original header block before the body)");
    assert.match(email, /^Archived: \d{4}-\d{2}-\d{2}T/m, `get_email did not show the archive time:\n${email}`);

    // 3. check_integrity re-hashes that email in storage and must report a clean bill.
    const integrity = toolText(await client.callTool({ name: "check_integrity", arguments: { id } }));
    assert.match(
      integrity,
      /PASSED/,
      `check_integrity did not pass for a freshly ingested email:\n${integrity}`,
    );
    console.log("  check_integrity ok (hashes verified)");
    const withHashes = toolText(await client.callTool({ name: "check_integrity", arguments: { id, showHashes: true } }));
    assert.match(withHashes, /^ {6}sha256: {3}[0-9a-f]{64}$/m, `check_integrity(showHashes) printed no hash:\n${withHashes}`);
    console.log("  check_integrity showHashes ok");

    // 4. get_email on the attachment message, then get_attachment on note.txt.
    //    Find a hit that actually carries the note.txt attachment.
    let storagePath;
    for (const hitId of [...search.matchAll(/^\s*id:\s*(\S+)/gm)].map((m) => m[1])) {
      const detail = toolText(await client.callTool({ name: "get_email", arguments: { id: hitId } }));
      const path = detail.match(/storagePath:\s*(\S+)/)?.[1];
      if (path && path !== "?") {
        storagePath = path;
        break;
      }
    }
    assert.ok(storagePath, "no attachment storagePath found across the needle emails");
    console.log(`  get_email ok (attachment storagePath ${storagePath})`);

    const attachment = toolText(await client.callTool({ name: "get_attachment", arguments: { path: storagePath } }));
    // OpenArchiver's /storage/download always serves application/octet-stream, so the
    // MCP classifies even note.txt as a binary "blob" and returns base64. Accept either
    // the raw text (if a future version sets a text content-type) or the decoded base64.
    const b64 = attachment.split("Base64-encoded content:")[1]?.trim() ?? "";
    const decoded = b64 ? Buffer.from(b64, "base64").toString("utf8") : "";
    assert.ok(
      /ATTACHMENT-NEEDLE-CONTENT/.test(attachment) || /ATTACHMENT-NEEDLE-CONTENT/.test(decoded),
      `get_attachment did not return the note.txt content:\n${attachment.slice(0, 300)}`,
    );
    console.log("  get_attachment ok (note.txt content returned)");

    // 4b. list_attachments finds note.txt by extension and by type, and nothing for images.
    const listCall = async (args) =>
      toolText(await client.callTool({ name: "list_attachments", arguments: { from: ["alice@example.com"], ...args } }));
    const byExt = await listCall({ extensions: ["txt"], showStoragePath: true });
    assert.match(
      byExt,
      new RegExp(`^2026-06-01 \\| alice@example\\.com \\| \\S+ \\| note\\.txt \\| [^|]+ \\| [^|]+ \\| [-0-9a-f]+ \\| ${storagePath.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}$`, "m"),
      `list_attachments(extensions txt):\n${byExt}`,
    );
    const byType = await listCall({ mimeTypes: ["text/"] });
    assert.match(byType, /\| note\.txt \|/, `list_attachments(mimeTypes text/):\n${byType}`);
    const images = await listCall({ mimeTypes: ["image/"] });
    assert.match(images, /^0 attachment\(s\) matching type image\//m, `list_attachments(mimeTypes image/):\n${images}`);
    console.log("  list_attachments ok (by extension, by type, none for images)");

    // 5. Robustness: an unknown id surfaces a clean error, not a crash.
    const missing = await client.callTool({ name: "get_email", arguments: { id: "does-not-exist" } });
    assert.ok(missing.isError, "get_email with an unknown id should return isError");
    console.log("  get_email(unknown id) ok (clean error)");
  } finally {
    await client.close();
  }
}

async function main() {
  // Start from a clean slate in case a previous run left containers/volumes around.
  dc(["down", "-v", "--remove-orphans"]);
  let failed = false;
  try {
    console.log(`Testing against OpenArchiver image tag: ${OA_IMAGE_TAG}`);
    console.log("Starting OpenArchiver test stack…");
    const up = dc(["up", "-d"]);
    assert.equal(up, 0, "docker compose up failed");

    console.log("Bootstrapping (admin → API key → mbox import → index)…");
    const apiKey = await bootstrap();

    console.log("Running MCP assertions against the live instance…");
    await runMcpAssertions(apiKey);

    console.log("\nintegration ok: MCP works end-to-end against OpenArchiver");
  } catch (err) {
    failed = true;
    console.error(`\nintegration FAILED: ${err instanceof Error ? err.stack : err}`);
    console.error("\n--- open-archiver logs ---");
    dc(["logs", "--no-color", "--tail", "200", "open-archiver"]);
  } finally {
    console.log("\nTearing down test stack…");
    dc(["down", "-v", "--remove-orphans"]);
  }
  process.exit(failed ? 1 : 0);
}

main();
