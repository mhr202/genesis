// Loads the project's .env into process.env before anything else reads it (no dependency). A value already set in
// the environment wins. Import this first: `import "./env.js";`
// The file is the project's (the folder the user runs Claude Code in), never the plugin's.
import fs from "node:fs";
import { ENV_FILE } from "./paths.js";

try {
  for (const line of fs.readFileSync(ENV_FILE, "utf8").split("\n")) {
    const m = line.match(/^\s*([A-Z0-9_]+)\s*=\s*(.*?)\s*$/);
    if (m && m[2] !== "" && !process.env[m[1]]) process.env[m[1]] = m[2].replace(/^["']|["']$/g, "");
  }
} catch { /* no .env */ }
