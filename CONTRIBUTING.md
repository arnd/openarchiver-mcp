# Contributing

Thanks for your interest! Bug reports, ideas and pull requests are welcome.
For larger changes, please open an issue first so we can agree on the approach.

## Development

Node.js 26 or newer is required. Build and test commands are in the
[README](README.md#from-source). Before opening a PR, run:

```bash
npm test         # unit tests
npm run smoke    # server starts and lists its tools
```

`npm run test:integration` (needs Docker) runs against a throwaway OpenArchiver
instance. CI runs it against every version in
[`.github/oa-snapshot.json`](.github/oa-snapshot.json). If you add or change a tool
or a search parameter, add a check there that proves the server actually honours it.
That means one case that matches and one that doesn't, so a server that ignores
the parameter fails the test.

## Guidelines

- **Stay read-only.** The server only searches, reads and verifies. It never changes the archive.
- **Keep the defaults permissive.** Plain `http://` stays allowed (many instances run on a LAN), attachments stay enabled, and server error messages are passed through. Hardening goes in without breaking existing setups.
- **Never commit secrets.** Real credentials belong in the git-ignored `.env`.
- **Commit and PR titles** follow `type(scope): summary`, e.g. `fix(client): …` or `feat(search): …`. PRs are squash-merged, so the PR title becomes the commit.
- **Don't bump the version.** Releases are cut by the maintainer by pushing a tag.

## Security issues

Please don't open a public issue. See [SECURITY.md](SECURITY.md).
