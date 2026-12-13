---
name: genesis-status
description: Show where a Genesis venture stands - run mode, stage, decision, published page, emails, spend against the cap, revenue, approvals waiting, and whether the log is intact. Use when the user runs /genesis:status (or /genesis-status in the Genesis repository), or asks how their venture is doing.
---

# Genesis status

Call `venture_status` (the `genesis-actions` server). If the user named a venture, pass its id as `sprint_id`; if they
named it some other way, call `list_ventures` first and pick the matching id.

Then answer in this shape, plain and short:

**<venture name or id>**, <run mode>, stage: <stage>
- **Decision:** <outcome>, or "not decided yet"
- **Score:** when `score` is not null, its `line` exactly as given ("61 out of 100, based on 8 of 14 criteria", or
  why there is no score), then its `note` on the next line
- **Research:** <n> findings; for a venture in validate mode, the validation report's path, or "report not written yet"
- **Comparables:** when `comparables` is not null: how many, and its `says` sentence (the base rate, or why there is
  none), plus its `note` when no failed comparables were found
- **Page:** published on this machine at <path> / on the internet at <url> / staged, not published / none yet
- **Emails:** <n> batches approved, <n> sends recorded
- **Money:** $<spent> of $<cap> spent, $<revenue> revenue
- **Waiting for you:** each pending approval, or "nothing"
- **Log:** intact (<n> events), or **BROKEN**, which means the record was edited outside Genesis: say so plainly.

Add a line with the other ventures in this project if there are any, and how to continue one in this chat
(`use_venture`). If this chat has no venture, say so and suggest `/genesis:start <idea>`. Do not start or change anything.
