# Security

Genesis gives AI agents tools that act in the real world: sending email, staging and publishing pages, recording
payments. Its job is to make those agents safe to use. A way around its approvals, its spend caps, or its
tamper-evident log is a security bug, and we treat it as one.

## Reporting a problem

Please report a vulnerability privately through GitHub's **Report a vulnerability** button on this repository (Security
tab, Advisories). Do not open a public issue for it.

Include what you did, what Genesis did, and why that crosses a line. Good examples:
- an agent sends, spends, deletes or publishes without the approval it should need
- an approval for one piece of content is accepted for different content
- text inside an email or web page makes an agent take an action
- a way to edit or delete history without the hash chain noticing
- the dashboard token, a `.env` secret, or private email content leaks

We aim to reply within 7 days.

## What Genesis protects, and what it does not

See [docs/SAFETY.md](docs/SAFETY.md) for the model: what always needs your approval, what the agents can never do,
where data lives, and the known limits (for example, the development dashboard runs as your own user, so it is a
convenience boundary rather than an OS-level one).
