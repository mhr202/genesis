# ADR-004: Judgment Layer Architecture

**Date:** 2026-11-01  
**Status:** Active (Phase 3B in progress)

---

## Context

Phase 3B adds commercial decision-making to Genisis: after research, the system must evaluate the opportunity, challenge its own reasoning, reach a decision, and verify the factual accuracy of its deliverables. This requires resolving several architectural tensions:

1. How to prevent evaluation agents from agreeing with each other (echo-chamber bias)
2. How to enforce decision outcomes in code rather than relying on prompt instructions alone
3. Where evaluations and critiques live in the existing store schema
4. Whether content verification needs new schema or can reuse existing `verification` kind
5. How to restrict judgment tools to the correct agents

---

## Decisions

### D1: Separate agents for evaluation, critique, and decision to prevent agreement bias

**Decision:** Three separate agent types (`evaluator`, `critic`, `decision`) each with a restricted tool surface. The critic is invoked *before* receiving the evaluator's output — its system prompt explicitly excludes `list_evaluations` from its available tools. The decision agent receives both outputs but is a distinct agent type, not the evaluator.

**Why:** If the same agent evaluates and then critiques, the critique will likely confirm the evaluation. Independent agent invocations with no shared context window break this feedback loop. The critic cannot read evaluations (tool restriction) so it must form its own view.

**Consequence:** Atlas must invoke agents in the correct order and resist passing evaluation output to the critic's prompt.

---

### D2: Evaluations and critiques are `action` events; decisions use the `decision` kind

**Decision:** `record_evaluation` and `record_critique` → `kind='action'`; `record_decision` → `kind='decision'`. Content verification → `kind='verification'`. All reuse the existing schema without alteration.

**Why:** The store schema already includes `decision` and `verification` kinds, signaling they were reserved for this purpose. Using `action` for evaluation/critique keeps them idempotent, fenced by idempotency keys, and eligible for projection queries. Using `decision` for the outcome makes it directly queryable as a distinct event class.

---

### D3: Fatal risks override aggregate scores in code, not in prompt

**Decision:** `evaluateCriteria()` in `grounding.js` enforces: if any `fatal_risks` entry is `true`, the `recommendation` must be `REJECT`. Any other recommendation returns a validation error that halts the `record_evaluation` call.

**Why:** A fatal risk (e.g., `legally_prohibited`) must not be overridden by a high aggregate score or prompt reasoning. Code enforcement is tested independently of any model.

---

### D4: Evidence refs are validated against the active sprint's research findings

**Decision:** The `execute()` function in `record_evaluation` requires an active sprint and validates each `evidence_refs` entry against `record_research` events in that sprint. An evaluation without an active sprint is rejected. Cross-sprint refs are impossible by construction.

**Why:** Without this check, an evaluator could supply invented event IDs or IDs from a previous (possibly cherry-picked) sprint, corrupting the chain of evidence.

---

### D5: Gate enforcement is the security perimeter; application-layer agent checks are additive

**Decision:** The `allowed_agents` restriction in `gates.json` is enforced by `gate.js` on PreToolUse. The MCP server's `execute()` functions do not independently re-validate the caller's agent type — they trust that the gate has already rejected unauthorized callers.

**Known limitation:** A direct MCP stdio client (not Claude Code) bypasses gate.js entirely. This is the same limitation acknowledged in ADR-003 for `record_research`. Mitigation: the `claimed_agent` field in every event records what the caller claimed; discrepancies are auditable. A future phase could add a server-side token or shared-secret check, but that is out of scope here.

---

### D6: Decision outcome enforcement via sprint skill, with REJECT blocking gated actions

**Decision:** The sprint skill mandates that Atlas read the decision event via `list_decisions` before proceeding to any gated business action (deploy_site, send_email, charge_customer). Phase 3B.3 will add a gate.js guard that blocks gated actions if the most recent decision for the current sprint is `REJECT`.

**Why:** REJECT must halt the sprint. Enforcing this at the gate layer (not only in Atlas's prompt) means even a buggy or adversarial Atlas cannot proceed past a REJECT decision.
