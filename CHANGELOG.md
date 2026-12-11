# Changelog

All notable changes to this project are documented here. Releases before 1.5.0 are described
in the [GitHub Releases](https://github.com/arnd/openarchiver-mcp/releases).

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
