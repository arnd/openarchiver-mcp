# Changelog

All notable changes to this project are documented here. Releases before 1.5.0 are described
in the [GitHub Releases](https://github.com/arnd/openarchiver-mcp/releases).

## 1.8.2

### Changed
- Dependency update: `mailparser` 3.15.5 → 3.15.12.

## 1.8.1

### Changed
- `get_email` with `includeAttachmentText` warns about same-named attachments only when they have
  different, non-empty texts, where a mix-up would matter. Same-named signature images without text
  no longer get the warning. Its wording now says why: same-named texts are paired in order, which
  OpenArchiver does not guarantee, though it holds in practice.

## 1.8.0

### Added
- `get_email` option `includeAttachmentText`: the text OpenArchiver extracted from each attachment
  (PDF, Office, text files), each under its own heading, cut to 10 000 characters per attachment and
  40 000 in all, with the place to continue named. Attachments without text (images, scans without OCR)
  are named as such. `attachmentIndex` and `attachmentTextOffset` return the rest of one long attachment.
  The text comes from the search index (the detail endpoint has none), found by sender and sent day
  and matched by email id; when that fails, `get_email` answers as usual with one line saying why.

## 1.7.2

### Changed
- Dependency updates: `@modelcontextprotocol/sdk` 1.32.2 → 1.32.3, `mailparser` 3.15.4 → 3.15.5,
  `hono` 4.13.19 → 4.13.28.

## 1.7.1

### Changed
- Dependency update: `mailparser` 3.15.2 → 3.15.4.

## 1.7.0

### Added
- **`list_attachments` tool**: attachments by MIME type prefix, file extension and minimum size across
  the emails a search finds, one line each (date, sender, email id, filename, type, size, SHA-256 when
  available, optionally `storagePath`). Takes the `search_archive` filters, scans one page of up to 25
  emails with attachments per call, and reports emails it skipped, could not read or did not reach
  because of the rate limit. For targeted questions, not for whole-archive reconciliation.
- `check_integrity` option `showHashes`: the stored SHA-256 of every item, not only of failed ones.
- `get_email` shows each attachment's exact size in bytes next to the readable one, and its SHA-256
  when the API sends `contentHashSha256` (OpenArchiver up to 0.7.0 does not).
- HTTP 429 is retried as the server's `Retry-After` says, up to `OPENARCHIVER_RATE_LIMIT_WAIT_MS`
  (default 60 s) per request; `0` turns it off.

## 1.6.1

### Fixed
- **`get_email` mixed To and Cc.** OpenArchiver's API returns To, Cc and Bcc as one untyped
  `recipients` list, which the "To:" line showed as is. To, Cc and Bcc are now taken from the
  message headers and shown on separate lines, as in `search_archive`. A recipient that only the
  API knows can only be a Bcc and is listed there. Without a raw message, the combined list is
  labelled `Recipients (To/Cc/Bcc):`.
- **`includeHeaders` printed long opaque headers in full.** Headers stay complete and in their
  original order, but:
  - delivery, authentication, addressing, threading and mailing-list headers (`Received`,
    `Authentication-Results`, `ARC-Authentication-Results`, `Received-SPF`, `Return-Path`,
    `Delivered-To`, `X-Original-To`, `From`/`To`/`Cc`/…, `Message-ID`, `In-Reply-To`,
    `References`, `List-*`) are never shortened;
  - signature headers (`DKIM-Signature`, `DKIM2-Signature`, `ARC-Seal`, `ARC-Message-Signature`)
    keep every tag, and only their base64 payloads are cut to 16 characters;
  - any other header longer than 500 characters keeps its first 200.

  Each cut is marked `… [N chars truncated]`, and a closing line counts them.

### Added
- `get_email` option `fullHeaders` turns the shortening off. The block is then capped at
  100 000 characters instead of 20 000.

## 1.6.0

### Added
- `suggest_archive_values` tool: up to 10 sender addresses or mailbox accounts matching part of a
  name or address. (#70)
- `get_email` option `includeHeaders` returns the original header block. (#71)

## 1.5.0

### Added
- `cc` / `bcc` filters in `search_archive`, with a client-side fallback for OpenArchiver before
  0.7.0. (#69)
- Archive time in `get_email`. (#69)

### Changed
- mailparser 3.15.0 → 3.15.2. (#67)
