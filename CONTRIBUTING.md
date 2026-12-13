# Contributing to Genesis

Thanks for helping. Genesis is small and opinionated: agents may act, but only inside the safety model in
[docs/SAFETY.md](docs/SAFETY.md). Changes that weaken it are not accepted. Changes that make it clearer or stricter are
very welcome.

## Getting set up
```bash
npm install
npm test
```
`npm test` runs about 770 tests in a few minutes and needs no network or accounts. Opened in Claude Code, the
repository runs Genesis straight from the sources (`/genesis <idea>`, `/genesis-status`).

## The plugin is generated
`plugin/` is what users install, and it is built from the sources: `npm run build`. Never edit it by hand. Commit the
rebuilt `plugin/` with your change; a test fails if it is stale.

## Good first contributions
- **A tool.** A new action the agents can take, added to `mcp/actions.js` with its trust level in `gates.json`
  (start it as `gated`) and tests for its refusals.
- **A data provider.** One file in `mcp/providers/` exporting the shape described at the top of
  `mcp/providers/index.js` (copy `hackernews.js`), added to the list there. Use `requestJson` from
  `mcp/providers/http.js` for the timeout, the single retry and back-off, and pace calls to the provider's published
  limit. Record one real response, trimmed of usernames and email addresses, into `test/fixtures/providers/`, and add
  tests to `test/data-providers.test.js` for reading it, a malformed response and a timeout. No test may touch the
  network. Add a row to the table in `docs/PRIVACY.md` and the host to `network.hosts` in `scripts/build-plugin.js`.
  A paid provider also needs `secrets()` so its keys are scrubbed, and its price checked against the provider's page.
- **A playbook.** A skill under `.claude/skills/<name>/SKILL.md` that runs a repeatable job on the existing tools
  (`/genesis` is the example). Plugin skills are invoked as `/genesis:<name>`; `scripts/build-plugin.js` maps
  source skills to their plugin names.

## Rules for a pull request
- **Add or update tests** for what you change (`test/*.test.js`, Node's built-in runner).
- **Never weaken a gate.** Don't let an agent set its own risk level, approve its own action, or act on text it read.
- **No secrets, real people's addresses or private data** in code, tests or fixtures. Use `example.com` and `.test`
  domains.
- **Keep it dependency-light.** The runtime uses Node built-ins plus the MCP SDK and zod, bundled into the plugin.
- **Plain, specific wording** in user-facing text.
- **Changing how ideas are judged?** If you change the evaluator or decision prompt, or the scoring in
  `mcp/scoring.js`, say so in the pull request. `npm test` checks that the recorded judgment set still ranks the
  known successes first; the maintainer reruns the set (`npm run judgment:check`) before a release
  ([ADR-020](docs/decisions/ADR-020-evidence-coverage-scoring.md)).

## Reporting bugs
Open an issue with what happened and how to reproduce it. For a security problem, follow [SECURITY.md](SECURITY.md)
instead of opening an issue.
