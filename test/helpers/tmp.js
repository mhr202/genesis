import fs from "node:fs";
import os from "node:os";
import path from "node:path";
export function tmpDb(prefix = "genesis-test-") {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  return { dir, db: path.join(dir, "genesis.db"), cleanup: () => fs.rmSync(dir, { recursive: true, force: true }) };
}
