# The Genesis Ledger — design system

A live financial **broadsheet** of a company being built. Not a dashboard: a publication. Grounded in FT / Bloomberg Businessweek / Swiss editorial craft (see `docs/audits/evidence/` research briefs). The rule that makes it scale: **a small kit of parts recomposed into templates**, so every new event type, agent, or metric already has a home.

## Why editorial, for this product
Genesis's substance is *verifiable, sourced, bylined, dated* truth (Phases 2–3: provenance, evidence, approvals). A newspaper is the visual language of exactly that. Form = substance.

## Design tokens

**Paper & ink (light, committed single world)**
| token | value | use |
|---|---|---|
| `--paper` | `#FBF4EC` | background (FT-salmon, lightened for screen) |
| `--paper-2` | `#F4EADC` | sunken panels / markets rail ground |
| `--ink` | `#272320` | primary text, headlines |
| `--ink-2` | `#6A6158` | deks, secondary |
| `--ink-3` | `#9C9183` | captions, timestamps, faint |
| `--rule` | `#E4D7C6` | hairline separators (the primary device) |
| `--rule-2` | `#D6C5AF` | stronger rule (masthead, section heads) |

**Semantic colour — used only where colour *means* something (never decoration)**
| token | value | meaning |
|---|---|---|
| `--revenue` | `#1C6B4B` | revenue / positive / gain |
| `--spend` | `#99123E` | spend / alert / approval-needed (FT claret) |
| `--link` | `#0D5A8C` | links, the one interactive accent (FT blue) |

No gradients, no glow, no dark glass — those are the documented "AI-slop" tells we are avoiding.

**Type** (Google Fonts)
- **Newsreader** — serif, screen-first newspaper face, optical sizing. Headlines (weights 400–600; display at 500 with slight negative tracking), deks (italic), long body.
- **Inter** — the tuned sans. All UI chrome, eyebrows, labels, buttons. Features `cv05,ss01`. Weights 400–600 only.
- **IBM Plex Mono** — every figure: money, counts, %, timestamps, IDs. Always `font-variant-numeric: tabular-nums` so columns align like a ledger.

Type ramp (fluid where noted): masthead `clamp(30px,4.5vw,46px)` · lead headline `clamp(22px,2.4vw,30px)` · headline `19px` · dek `15px` · body `15px/1.6` · eyebrow `10.5px` small-caps tracked `.14em` · figure `14–30px` tabular.

**Spacing** 4px base. **Rules over cards** — separation is a 1px `--rule`, never a border-box with shadow. **Radius** near-0 (editorial is square); only inputs/buttons get 4px.

**Motion** (fast, physics, confirm-don't-entertain)
- durations: 140ms (micro), 220ms (insert), 420ms (rail/edition). Easing `cubic-bezier(.22,.61,.36,1)`.
- new dispatch: fade + 8px slide-down at the top of the wire; a 1px accent rule wipes left→right under it, then settles to `--rule`.
- figures tick (count toward new value), never flash.
- `prefers-reduced-motion`: drop positional movement, keep opacity.

## Kit of parts (the components)
| part | class | what it is |
|---|---|---|
| **Masthead** | `.masthead` | wordmark "The Genesis Ledger", edition line (No. · date · sprint), motto, controls, markets ticker |
| **Eyebrow / kicker** | `.eyebrow` | `SECTION · HH:MM`, small-caps mono, section in ink (money/alert take semantic colour) |
| **Story** | `.story` | eyebrow + serif headline + dek (+ body). The topmost story renders as the **lead** (larger). Any substantive event. |
| **Brief** | `.brief` | eyebrow + one serif line + time. Minor wire items. |
| **Dispatch** | `.dispatch` | an agent's authored note: byline "From our Finance desk — Ledger" + body |
| **Figure** | `.figure` | a sourced research finding: claim headline + status + caption crediting source URL + correspondent |
| **Ledger / Markets** | `.markets` | the P&L as a markets table — revenue (simulated vs verified-live, separated honestly), spend, runway sparkline, tabular mono |
| **Notice** | `.notice` | an approval, framed like an editorial sidebar: "NOTICE TO THE FOUNDER", the ask in one serif sentence, the figure, Approve / Hold |
| **Correspondents** | `.roster` | the agents as bylined correspondents with beat + status (filing / idle) |
| **Audit line** | `.audit` | chain integrity + event count — the paper's "record of record" |

## Templates (arrangements of the kit on the grid)
- **Front Page** (default): masthead band; main **article well** (`1.7fr`, newest-at-top wire, topmost = lead Story) + **margin rail** (`minmax(300px,1fr)`: Markets → Notices → Correspondents → Audit). Asymmetric Swiss grid; stacks to one column < 860px.
- **Edition**: each sprint is a dated edition (No., date, name). New sprint = new edition masthead + a lead Story "A new company is founded".
- (future) **Long-read** (a single dispatch expanded, Pudding-style) and **Section page** (filter the wire to one beat) reuse the same parts.

## Event → editorial object (mapping)
feed → **Dispatch** · action succeeded → **Brief** (notable → Story) · record_research → **Figure** (sourced) · ledger revenue → lead **Story** + Markets update · gate(gated) → **Notice** in rail + Brief in wire · gate resolved → Brief · decision → lead Story "The desk decides: PROCEED" · SubagentStart/Stop → Correspondent status + a Brief · system sprint-started → new **Edition** + lead Story.

## Honesty (non-negotiable, carried from Phase 2)
Money is labelled by mode × verification. The markets rail shows **verified-live** and **simulated** as separate figures and never sums them; a simulated charge reads "simulated — not real revenue yet". The voice desk answers the same way.
