# Security policy

## Supported versions

Only the latest release on npm receives fixes.

## Reporting a vulnerability

Please report vulnerabilities privately via
[GitHub's private vulnerability reporting](https://github.com/arnd/openarchiver-mcp/security/advisories/new)
(Security tab → "Report a vulnerability"), not in a public issue.

Include the affected version, how to reproduce it, and the impact you expect. You'll
get a reply within a week. Once a fix is released, the advisory is published with
credit to you, unless you prefer to stay anonymous.

## Scope

This project is a read-only MCP client for the OpenArchiver REST API. Things in scope
include leaking the API key, requests reaching hosts or paths other than the
configured `OPENARCHIVER_BASE_URL`, and crashes or memory exhaustion caused by
crafted emails or server responses.

Vulnerabilities in OpenArchiver itself belong
[upstream](https://github.com/LogicLabs-OU/OpenArchiver).
