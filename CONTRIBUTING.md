# Contributing to Genesis

Thanks for helping. Genesis is small and opinionated: agents may act, but only inside the safety model in
[docs/SAFETY.md](docs/SAFETY.md). Changes that weaken it are not accepted. Changes that make it clearer or stricter are
very welcome.

## Getting set up
```bash
npm install
npm run setup
npm test
```
`npm test` runs about 970 tests in a few minutes and needs no network or accounts.

## Good first contributions
- **A connector or watcher.** A new source the Morning Desk can propose from (a calendar, an RSS feed, a GitHub repo).
  It goes through `desk_propose` and never acts directly.
- **A playbook.** A skill under `.claude/skills/<name>/SKILL.md` that runs a repeatable job on the existing tools
  (`/genesis` and `/desk` are examples).
- **The board.** `dashboard/desk.html` (the approval inbox) and `dashboard/toon.html` (the office). Plain HTML, CSS and
  JS, no build step. Escape every stored string with `esc()`; a test checks this.

## Rules for a pull request
- **Add or update tests** for what you change (`test/*.test.js`, Node's built-in runner).
- **Never weaken a gate.** Don't let an agent set its own risk level, approve its own action, or act on text it read.
- **No secrets, real people's addresses or private data** in code, tests or fixtures. Use `example.com` and `.test`
  domains.
- **Keep it dependency-light.** The runtime uses Node built-ins plus the MCP SDK and zod.
- **Plain, specific wording** in user-facing text.

## Reporting bugs
Open an issue with what happened and how to reproduce it. For a security problem, follow [SECURITY.md](SECURITY.md)
instead of opening an issue.
