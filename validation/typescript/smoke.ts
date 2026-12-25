// Check isolation and the one-way export without a model or a queue entry.
import { strict as assert } from "node:assert";
import { mkdirSync, mkdtempSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { data, root, run } from "../../src/host.ts";
import { inWorker, exportWorker } from "../../src/linux.ts";
import type { Task } from "../../src/policy.ts";

const [task]: [Task] = JSON.parse(
  readFileSync(join(root, "onions-topo-order.json"), "utf8"),
);
task.id = "watch-honest-onions-" + task.base.slice(0, 16);
const dest = mkdtempSync(join(data, "onions-export-"));
mkdirSync(join(dest, "packages/engines/test"), { recursive: true });
const file = task.paths[0]!;
await inWorker(task, async (id) => {
  const shell = (command: string) =>
    run("docker", ["exec", "-w", "/source", id, "sh", "-ec", command]);
  shell(`
    test "$(id -u)" = 65534
    test ! -e /var/run/docker.sock
    test ! -e research/data
    test -z "$(git remote)"
    test -z "$(git status --porcelain)"
    test -x node_modules/.bin/vitest
    test ! -e ${file}
    printf '// smoke only\\n' > ${file}
  `);
  exportWorker(task, dest, id);
  const output = join(dest, file);
  assert.equal(readFileSync(output, "utf8"), "// smoke only\n");
  shell(
    "mv packages/engines/test packages/engines/temporary && ln -s temporary packages/engines/test",
  );
  assert.throws(() =>
    run("pwsh", [
      "-NoProfile",
      "-File",
      join(root, "validation/save.ps1"),
      "-Container",
      id,
      "-Files",
      file,
    ]),
  );
  assert.equal(readFileSync(output, "utf8"), "// smoke only\n");
});
console.log(
  "Offline TypeScript worker exported a new test and rejected a linked directory.",
);
