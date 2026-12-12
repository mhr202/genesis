# ADR-016: The verdict card

**Status:** accepted, 2026-12-12

## Context
A validation ends in a report: long, precise and hard to share. Founders want one image that says what was found and
how solid it is, to post or send. That image must not overstate the evidence, and it must not leak anything off the
founder's machine.

## Decision
- **`render_verdict_card`** (Atlas only, auto) runs at the end of `/genesis:validate`. It draws a 1200x630 card
  **from recorded data alone, with no model call** (`mcp/verdict-card.js`):
  - the idea, on one line, shortened at a word boundary if it is long;
  - the verdict, with its own colour;
  - the evaluation's aggregate score, on a ring;
  - the number of findings, how many cite a source, and how many are unsupported (status unsupported or unknown);
  - the date, and the repository address in small text.
- **Optional lines**, each shown only when the data exists:
  - the substitution result and its protection;
  - for an idea from `/genesis:discover`, the founder fit and screen score, and goal math (how many customers at its
    price reach the founder's monthly income goal).
- **Self-contained SVG** written to `<venture>/verdict-card.svg`: system font stacks, no external fonts, images,
  links or scripts. A test checks that the only URL in it is the SVG namespace.
- **PNG only when `rsvg-convert` is already installed.** It runs as a separate program with fixed arguments and no
  shell, so Genesis adds no runtime dependency. Node cannot rasterize SVG text without a font engine. Without
  `rsvg-convert`, the tool returns the SVG and the options: install librsvg, screenshot the SVG in a browser, or share
  the SVG. `GENESIS_PNG=off` turns PNG output off.
- **Nothing is uploaded.** The card stays in the venture folder. `scripts/verdict-card.js` draws it for any venture
  outside a chat.

## Consequences
- The card can only say what the log says. A missing verdict reads "No verdict yet", and a missing score reads "Not
  scored".
- Text width is estimated, since there are no font metrics. The estimate errs wide, so long ideas are shortened rather
  than overflowing.
