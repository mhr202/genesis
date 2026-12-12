# ADR-018: Data providers, and the founder's consent for paid lookups

**Status:** accepted, 2026-12-12

## Context
Research rested on web pages only. Some questions have a measured answer that a page can only approximate: how many
people search for something, whether advertisers pay to reach them, whether developers ask for it, and whether a free
or open alternative exists. Data providers answer these with numbers, but they send text off the machine, and one of
the most useful (DataForSEO) costs money per call. Genesis had no way to let an agent spend money without a gate, and
a gate on every lookup would make research unusable.

## Decision
1. **Providers are one file each** in `mcp/providers/`, with the same shape (name, the `.env` names they need, the
   questions they answer, the cost per call, and a `lookup` that returns values with the source address). The
   registry (`index.js`) says which are usable. Shared HTTP (`http.js`) gives each a timeout, at most one retry, pacing
   to the provider's published limit, and errors that name the provider. Node's built-in fetch, no new package.
2. **Off by default.** With nothing set in `.env`, no provider is usable and Genesis behaves as before.
   `GENESIS_DATA_PROVIDERS=free` turns on the free ones (Hacker News, GitHub, npm, Stack Exchange); DataForSEO is
   usable when its login and password are present; `GENESIS_DATA_PROVIDERS=off` turns all of them off.
3. **One tool, research only.** `data_lookup` is `auto` and allowed only to the research agent (`allowed_agents`). It
   validates the query, calls the provider, records the call as an event, and returns the result. A failure is
   recorded and returned as an error; research carries on, and the report lists the failure.
4. **Only keywords leave the machine.** `providers/query-guard.js` refuses, before any request: the idea sentence or a
   restatement of it, the founder profile's answers, sentences, addresses, ids, terms over 6 words or 80 characters,
   and more than 20 terms.
5. **Consent once per venture, as an allowance.** If a paid provider is usable, Atlas asks at setup, in the same
   question card: allow paid lookups for this venture, up to nothing, $1, $3 or $5. The answer is recorded with
   `configure_venture` (`paid_data_allowance_usd`), which stays **gated**: the founder's approval of that call is the
   recorded consent. Only that gated tool can set the allowance. After it, lookups within the allowance run without
   further prompts.
6. **Counted in code.** Before a paid call, the server refuses it if the allowance used plus the estimate (the listed
   price, or the most this provider has actually charged in the venture, whichever is higher) would pass the
   allowance, or if the venture's spend plus the estimate would pass its cap. After the call it records the cost the
   provider reports as a spend ledger row, so it counts against the cap like any other spending. A paid call that times
   out or loses its connection is never retried and is counted at the listed price, because the charge is unknown.
7. **The allowance raises the cap in the same approval.** Validate and discovery ventures run with a $0 cap. Approving
   an allowance raises the cap to at least what the allowance still needs, so one approval covers both.
8. **Discovery: the signal hunt may pay, screening may not.** In a discovery venture the consent question is asked
   with the profile, and paid lookups may run during the signal hunt. Once the ideas are recorded
   (`record_candidates`), the server refuses paid lookups in that venture, so screening, including the incumbent
   check, stays free. Each finalist's validation is its own venture and has no allowance unless the founder gives one.
9. **Measured data is evidence, ranked first.** A finding cites lookups with `measured: [<event id>]`; the server
   builds a source with tier `measured` from the recorded lookup, so the numbers cannot be retyped. Measured ranks above
   primary sources and allows high confidence on its own. Goal math uses a measured search volume for reachable buyers
   when one exists and says "assumed" otherwise. The report's "Measured data" section is produced by
   `list_data_lookups`.
10. **Keys are never recorded.** Every error and result is scrubbed of the provider's keys (raw, and as the Basic-auth
   token) before it is recorded or returned. A test sets fake keys, makes a provider echo them back, and fails if any
   appears in the log, its anchor, a file under `company/`, or a reply.

## Alternatives considered
- **Gate every paid lookup.** Safest per call, but research makes many lookups, and a prompt per lookup trains the
  founder to approve without reading. A small allowance approved once is a clearer decision.
- **Free providers on by default.** More useful out of the box, but it would send keywords off the machine for people
  who never asked for it. Off by default keeps the old behaviour exact.
- **Paid lookups refused in all of discovery.** Simpler, but measured demand is most useful when deciding which ideas
  to keep. The founder chose to allow it in the hunt, with screening kept free.
- **Let the agent record the numbers itself.** The numbers would be one retyping away from being wrong. The server
  copies them from the lookup instead.

## Consequences
- A founder with no keys and nothing set sees no change.
- A paid lookup can cost at most the allowance per venture. The worst case is a timed-out call that was not in fact
  charged and is still counted, which errs on the side of spending less.
- Providers' prices and limits change. They are written in each provider file with the date checked
  (2026-12-12), and `docs/PRIVACY.md` repeats them for the founder.
- Rate limits are tracked per action-server process. Two chats running lookups at once can together exceed a
  provider's limit; the provider's refusal is then handled as a back-off.
