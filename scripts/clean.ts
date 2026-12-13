import { rmSync } from "node:fs";

for (const dir of ["dist", "docs", "tests/.tmp"]) {
  rmSync(dir, { recursive: true, force: true });
}
