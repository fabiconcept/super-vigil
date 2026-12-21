import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { BUGS } from "./manifest.mjs";

const HERE = path.dirname(fileURLToPath(import.meta.url));

/** Copy the template into `dest` and seed the bug for `bugId` (e.g. "code-01"). */
export function materialize(bugId, dest) {
  const bug = BUGS.find((b) => b.id === bugId);
  if (!bug) throw new Error(`unknown bug ${bugId}`);
  fs.rmSync(dest, { recursive: true, force: true });
  fs.cpSync(path.join(HERE, "template"), dest, {
    recursive: true,
    filter: (src) => !src.includes(`${path.sep}node_modules`),
  });
  const target = path.join(dest, bug.file);
  fs.mkdirSync(path.dirname(target), { recursive: true });
  fs.writeFileSync(target, bug.buggy);
  return bug;
}

export { BUGS };
