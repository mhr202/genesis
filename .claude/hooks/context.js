// UserPromptSubmit: inject the authoritative date into the main session's context on every prompt.
// Model memory is not a calendar; this line is what agents should anchor to. Silent in projects that have not used
// Genesis (installed as a plugin, this hook fires everywhere); /genesis:start calls ping for the date instead.
import { inUse } from "../../mcp/paths.js";
import { today } from "../../mcp/grounding.js";
if (inUse()) process.stdout.write(`[Genesis grounding] Today is ${today()} (local calendar date from the system clock, authoritative). Treat dates, laws, prices and market figures from memory as unverified until checked against a retrieved source; call the genesis-actions ping tool for the server's date.`);
