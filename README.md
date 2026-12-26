# openarchiver-mcp

[![npm version](https://img.shields.io/npm/v/openarchiver-mcp)](https://www.npmjs.com/package/openarchiver-mcp)
[![CI](https://github.com/arnd/openarchiver-mcp/actions/workflows/ci.yml/badge.svg)](https://github.com/arnd/openarchiver-mcp/actions/workflows/ci.yml)
[![MCP Badge](https://lobehub.com/badge/mcp/arnd-openarchiver-mcp)](https://lobehub.com/mcp/arnd-openarchiver-mcp)

An [MCP](https://modelcontextprotocol.io) server that lets an AI assistant (Claude Code, Claude
Desktop, …) search and read your [OpenArchiver](https://openarchiver.com) email archive.

> ⚠️ **Unofficial.** Independent, community-maintained project — not affiliated with, endorsed by,
> or supported by OpenArchiver / LogicLabs. The "OpenArchiver" name is used only to describe
> compatibility. Please report issues [here](https://github.com/arnd/openarchiver-mcp/issues), not
> to the OpenArchiver project.

It is a thin, typed wrapper around the OpenArchiver REST API and exposes six tools:

| Tool | What it does |
|------|--------------|
| `search_archive` | Full-text search across archived emails (subject, body, **and extracted attachment text**), optionally narrowed by **filters**: sender / recipient / mailbox (exact or `*@domain`, `name@*`, also as exclusions), **Cc / Bcc only** (exact addresses), date range, with/without attachments, which parts to search in, and sort order (newest, oldest, relevance). Keywords are optional when a filter is set. Returns compact hits, each with an `id`. Filters need OpenArchiver 0.5.2+; older versions silently ignore them. Cc/Bcc are filtered by the server from 0.7.0; against 0.5.2–0.6.x the MCP applies them to each returned page itself and says so in the output. |
| `suggest_archive_values` | Look up the exact sender addresses (`from`) or archived mailbox accounts (`mailboxes`) that match part of a name or address — up to 10, most frequent first, within what the API key may search. Feeds the `from` / `mailboxes` filters of `search_archive`. Needs OpenArchiver 0.5.2+. |
| `get_email` | Fetch one email by id: metadata (incl. sent and archived time), full body, an attachment list (each with its size — readable and exact bytes — a `storagePath`, and its SHA-256 once OpenArchiver sends it; up to at least 0.7.0 it does not), and for replies/conversations a compact **thread overview** — one line per message (date, sender, id; subject only where it differs from `Re:`/`AW:`), the open one marked, at most 20 around it. References only; open another message with its id. To, Cc and Bcc are shown on separate lines (taken from the message headers; the API's own recipient list does not tell them apart). With `includeHeaders: true` it also returns the original header block (Received chain, Authentication-Results, DKIM/ARC, List-*, …), capped at 20 000 characters: delivery, authentication, addressing, threading and `List-*` headers stay complete, signature headers keep every tag but lose their base64 payload, and any other header over 500 characters is cut to its first 200 — `fullHeaders: true` turns the shortening off. With `includeAttachmentText: true` it also returns the **text OpenArchiver extracted from each attachment** (PDF, Office, text files), each under its own heading, at most 10 000 characters per attachment and 40 000 in all; a cut text names the `attachmentIndex` and `attachmentTextOffset` to read on with, and attachments without text (images, scans without OCR) are named as such. `attachmentIndex` (optionally with `attachmentTextOffset`) returns only that attachment's text, up to 40 000 characters, without the rest of the email. See [Attachment text](#attachment-text) for where the text comes from. |
| `list_attachments` | List attachments by **MIME type prefix** (`image/`, `application/pdf`), **file extension** and **minimum size**, across the emails a search finds — same keywords and filters as `search_archive`. One line per attachment: date, sender, email id, filename, type, size, SHA-256 (when the API sends it), optionally the `storagePath`. The API cannot filter by attachment type, so each call searches one page of emails with attachments (up to 25) and opens them one by one; an extension-only filter skips emails whose attachment names rule them out without opening them. Meant for targeted questions ("which PDFs did example.com send in 2022?"), **not** for reconciling the whole archive: the search index serves at most 1000 hits per query, and every email costs one request against the server's rate limit. |
| `check_integrity` | Re-compute the SHA-256 hashes of an archived email and its attachments and compare them against the hashes stored at archival time — proof that a message has not been altered or corrupted in storage. Hashes are printed for failed items; `showHashes: true` prints the stored hash of every item (each call re-reads and re-hashes the stored files, so it is slow for big emails). |
| `get_attachment` | Download an attachment by its `storagePath`. Default returns it inline (text → text, images → image content, other binaries → base64). With `mode: "file"` it saves the bytes to a server-managed temp file and returns only the path — handy for large binaries to keep base64 out of the context (path only usable when the server runs locally; the server picks the path, callers can't). |

All operations are **read-only**.

## Requirements

- **Node.js ≥ 26**
- An OpenArchiver instance and an **API key** with the permissions `search:archive` and `read:archive`
  (create one in OpenArchiver under *Settings → API keys*, or via `POST /api/v1/api-keys`).

> **OpenArchiver compatibility:** developed and tested against **OpenArchiver 0.6.x and 0.7.x** (REST API `v1`).
> CI tests the two newest OSS releases plus the current upstream `main` snapshot (exact versions in
> [`.github/oa-snapshot.json`](.github/oa-snapshot.json)). OpenArchiver has no stable public OpenAPI
> spec yet, so other versions may differ; earlier releases of this package were also tested against 0.5.2.

## Install

The published package runs directly with `npx` — no checkout or build needed:

```bash
npx -y openarchiver-mcp
```

(It's normally launched by your MCP client, not by hand — see below.)

Two flags work without an MCP client, which is handy when you need to tell someone which build you
are actually running:

```bash
npx -y openarchiver-mcp --version   # prints e.g. 1.3.0
npx -y openarchiver-mcp --help      # usage, environment variables, tool list
```

The same version is reported to the client in the MCP `initialize` handshake (`serverInfo`), so it
also shows up in e.g. Claude Code's `/mcp` view and the MCP Inspector.

### From source

```bash
npm install
npm run build             # compiles TypeScript to dist/
npm test                  # builds and runs the unit tests
npm run smoke             # launches the built server and verifies it speaks MCP (tools/list)
npm run test:integration  # full end-to-end test against a real OpenArchiver (needs Docker)
```

> `npm run smoke` needs no OpenArchiver instance: it uses dummy credentials and only lists tools,
> which never calls the API.

### Integration test

`npm run test:integration` (`scripts/integration.mjs`) is a full end-to-end check. It spins up a
**throwaway OpenArchiver stack** via `docker compose` (`test/integration/`), auto-creates an admin and
API key, imports a small fixture mbox through the local-file (mbox) connector, then drives the built
MCP server over stdio against that live instance and asserts `search_archive`, `get_email`,
`list_attachments`, `check_integrity` and `get_attachment` all work. The stack is torn down (`docker compose down -v`) afterwards, so no state
persists and no real secrets are involved.

> Requires **Docker** and **`docker compose` v2**. It pulls the OpenArchiver stack images
> and waits for the asynchronous import/indexing, so a run takes a few minutes. It is not part of
> the fast unit CI — it runs nightly / on demand via the `Integration` workflow.

By default it tests against the newest release listed in
[`.github/oa-snapshot.json`](.github/oa-snapshot.json). To test another version, set `OA_IMAGE_TAG`
(or pass it as an argument):

```bash
OA_IMAGE_TAG=v0.5.2 npm run test:integration
npm run test:integration -- v0.5.2          # equivalent

# test every release the CI matrix covers, in sequence:
for v in $(jq -r '.releases[]' .github/oa-snapshot.json); do OA_IMAGE_TAG=$v npm run test:integration || break; done
```

> Only OSS semver tags (`v0.1.1` … `v0.6.x`) are freely pullable. The `v1.x` releases are published
> only as `-enterprise` images (e.g. `OA_IMAGE_TAG=v1.4.2-enterprise`), which require a license and
> may bootstrap differently. The CI `Integration` workflow runs a matrix over the two newest OSS releases and
> one pre-release snapshot of upstream `main` (non-blocking: it reports but cannot fail the
> workflow). The versions live in [`.github/oa-snapshot.json`](.github/oa-snapshot.json); the weekly
> `Snapshot check` workflow re-pins the snapshot and the releases by PR when upstream publishes
> newer ones.
> Each run uses host port 3000, so local runs must be sequential (the loop above), not parallel.

## Configuration

The server reads two environment variables:

| Variable | Required | Example |
|----------|----------|---------|
| `OPENARCHIVER_BASE_URL` | yes | `https://openarchiver.example.com` (the `/api/v1` suffix is added automatically) |
| `OPENARCHIVER_API_KEY` | yes | your API key |
| `OPENARCHIVER_TIMEOUT_MS` | no | request timeout, default `30000` |
| `OPENARCHIVER_MAX_RESPONSE_BYTES` | no | max size of one API response in bytes, default `268435456` (256 MiB); larger responses — including attachments — are aborted with an error |
| `OPENARCHIVER_RATE_LIMIT_WAIT_MS` | no | how long one request may wait while OpenArchiver answers `429 Too Many Requests`, default `60000`; `0` turns retries off |

For local runs you can keep these in a `.env` file (see `.env.example`) and start the server with
Node's built-in env-file support — no extra dependency required:

```bash
cp .env.example .env   # then fill in your values
node --env-file=.env dist/index.js
```

> The `.env` file is git-ignored. Never commit your API key.

## Use with Claude Code

```bash
claude mcp add openarchiver \
  --env OPENARCHIVER_BASE_URL=https://openarchiver.example.com \
  --env OPENARCHIVER_API_KEY=your-api-key \
  -- npx -y openarchiver-mcp
```

## Use with Kiro CLI

```bash
kiro-cli mcp add \
  --name openarchiver \
  --command npx \
  --args "-y openarchiver-mcp" \
  --env OPENARCHIVER_BASE_URL=https://openarchiver.example.com \
  --env OPENARCHIVER_API_KEY=your-api-key
```

## Use with Claude Desktop

Add to `claude_desktop_config.json`:

```json
{
  "mcpServers": {
    "openarchiver": {
      "command": "npx",
      "args": ["-y", "openarchiver-mcp"],
      "env": {
        "OPENARCHIVER_BASE_URL": "https://openarchiver.example.com",
        "OPENARCHIVER_API_KEY": "your-api-key"
      }
    }
  }
}
```

> Running from a local checkout instead? Replace the command with
> `node /absolute/path/to/openarchiver-mcp/dist/index.js`.

## Inspect / debug

Run the official MCP Inspector against the built server:

```bash
npx @modelcontextprotocol/inspector node --env-file=.env dist/index.js
```

## How it works

- `src/config.ts` — reads and validates env vars; normalizes the base URL to `…/api/v1`.
- `src/client.ts` — `OpenArchiverClient` (`search`, `getEmail`, `checkIntegrity`, `download`); `fetch` is injectable for
  testing; maps HTTP errors (401/403/404/…) to actionable messages and waits out `429` (see below).
- `src/attachmentText.ts` — attachment text for `get_email`: finds the email's search-index document,
  pairs its texts with the attachment list and cuts them to size.
- `src/attachments.ts` — `list_attachments`: one search page, the emails opened four at a time, the
  attachments filtered by type, extension and size.
- `src/format.ts` — pure functions that render API responses into compact text for the model.
- `src/index.ts` — registers the six MCP tools and serves them over stdio. `get_email` parses the
  raw RFC822 message (returned by the API) with [`mailparser`](https://nodemailer.com/extras/mailparser/)
  to produce a readable body.

Tests live next to the code (`*.test.ts`) and run on Node's built-in test runner (`node:test`) — no
network access required (the HTTP layer is mocked).

## Notes & limitations

- OpenArchiver does not publish an official client SDK or a hosted OpenAPI spec, so this server talks to
  the REST endpoints directly.
- The storage download endpoint returns `application/octet-stream` for attachments, so `get_attachment`
  returns most binaries (e.g. PDFs) as base64. For **reading** PDF/Office content, prefer
  `get_email` with `includeAttachmentText`, which returns the server-side extracted text.
- <a id="attachment-text"></a>**Attachment text.** OpenArchiver keeps the text it extracts from attachments
  only in its search index; the email detail endpoint does not return it (up to at least 0.7.0), and
  `/search` cannot filter by email id. `get_email` therefore searches for the email's sender on the UTC
  day it was sent (plus `hasAttachments`) and picks the hit with the email's id. The index copies
  sender and sent time from the same record, so this search always includes the email if it is
  indexed; at most 50 hits are scanned, which only a sender with more emails with attachments on one
  day can exceed. If the email is not found (not indexed yet, more hits than that, search error),
  `get_email` answers as usual and says in one line why the texts are missing. The index names each
  text only by filename and leaves out attachments whose extraction failed, so texts are paired with
  the attachment list by name (same-named attachments get the k-th text of that name in order; OpenArchiver does not guarantee that order, so ones with different texts are flagged),
  and the index cuts every text to `INDEXING_MAX_TEXT_BYTES` (default 1 MB) without marking it.
- Meilisearch caps `total` at 1000 by default, and OpenArchiver leaves it there: pages beyond the
  first 1000 hits come back empty. Narrow by date or sender to reach older emails.
- OpenArchiver limits requests per client IP (default 100 per minute, `RATE_LIMIT_MAX_REQUESTS` /
  `RATE_LIMIT_WINDOW_MS` on the server) and answers `429`. The client then waits as the server's
  `Retry-After` header says (else 2 s, 4 s, 8 s, …) and retries, up to `OPENARCHIVER_RATE_LIMIT_WAIT_MS`
  in total per request. `list_attachments` stops opening emails at a 429 that does not clear and lists
  the ones it did not check, so the same page can be run again.
- The API does not return attachment hashes (`content_hash_sha256` is only in OpenArchiver's database)
  and cannot filter by attachment type or size. `get_email` and `list_attachments` show the hash as soon
  as a version sends `contentHashSha256`; until then `check_integrity` with `showHashes` gives it per email.
- Since OpenArchiver **0.6.0**, permissions are enforced per record: the download endpoint checks that
  the requested path belongs to an email the API key's role actually covers, and answers `404` (not
  `403`) when it does not, so a path cannot be probed. With a scoped key, `get_attachment` can
  therefore report "not found" for a path that exists. A key with unrestricted `read:archive` is
  unaffected.

## Contributing

See [CONTRIBUTING.md](CONTRIBUTING.md). Please report security issues privately as described in [SECURITY.md](SECURITY.md).
