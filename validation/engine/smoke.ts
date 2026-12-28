// Real Testcontainers run, without a model session or production queue entry.
import { strict as assert } from "node:assert";
import { join } from "node:path";
import { enginePins } from "../../adapters/engine.ts";
import { data, root, run } from "../../src/host.ts";
import { checkSavedImage } from "../../src/intake.ts";
import { inWorker } from "../../src/linux.ts";
import { imageApprovals } from "../../src/reverify-host.ts";
import { Queue } from "../../src/state.ts";
import { boundState, installed } from "../../src/writer.ts";
import type { Task } from "../../src/policy.ts";

const project = "tactus";
assert(!installed && !boundState(data), "Use a private trial workspace");
const id = process.argv[2] ?? "";
assert(
  new RegExp("^watch-" + project + "-[a-f0-9]{16}$").test(id),
  "Pass an existing audit worktree ID",
);
const base = run("git", ["-C", join(data, "work", id), "rev-parse", "HEAD"]);
assert(id.endsWith(base.slice(0, 16)));
const task: Task = {
  id,
  project,
  base,
  kind: "build",
  objective: "Test offline worker isolation",
  priority: 1,
  paths: [],
  work: "goal",
};
// Read approvals from the trial workspace. Never create an approval, repair
// a tag or give an audit worktree a special path around KVM admission.
function approvedImages() {
  const queue = new Queue(join(data, "conductor.sqlite"), undefined, {
    readOnly: true,
  });
  try {
    return checkSavedImage(task, new Map(imageApprovals(queue, task)));
  } finally {
    queue.db.close();
  }
}
const images = approvedImages();
const docker = (...args: string[]) => run("docker", args, root, 210000);
const findVM = (id: string) =>
  docker("ps", "--no-trunc", "-q", "--filter", "label=conductor.engine=" + id);
async function exercise(id: string) {
  const vm = findVM(id);
  assert.match(vm, /^[0-9a-f]{64}$/);
  const [agent, launcher] = JSON.parse(docker("inspect", id, vm));
  assert.equal(agent.Image, images.id);
  assert.equal(launcher.Image, images.engine);
  for (const session of [agent, launcher]) {
    assert.equal(session.HostConfig.Privileged, false);
    assert(session.HostConfig.ReadonlyRootfs);
    assert(session.HostConfig.CapDrop.includes("ALL"));
    assert.equal(session.Config.User, "nobody");
    assert(!session.Mounts.some((m: { Type: string }) => m.Type !== "tmpfs"));
    assert.equal(Object.keys(session.HostConfig.PortBindings ?? {}).length, 0);
  }
  assert.equal(agent.HostConfig.NetworkMode, "none");
  assert(!agent.HostConfig.Devices?.length);
  assert.equal(launcher.HostConfig.NetworkMode, "container:" + id);
  assert.deepEqual(
    launcher.HostConfig.Devices.map(
      (d: { PathOnHost: string }) => d.PathOnHost,
    ),
    ["/dev/kvm"],
  );
  const inside = (...args: string[]) =>
    docker("exec", "-w", "/source", id, ...args);
  inside(
    "sh",
    "-ec",
    'test ! -e /dev/kvm && test ! -e /var/run/docker.sock && test -z "$(git remote)"',
  );
  assert.notEqual(
    inside("docker", "info", "--format", "{{.ID}}"),
    docker("info", "--format", "{{.ID}}"),
  );
  assert.equal(inside("docker", "ps", "-aq"), "");
  const { garageRef, postgresRef } = enginePins();
  // A closed stdin must not cut off delayed output from a successful exec.
  const probe = inside(
    "docker", "run", "--rm", "--pull=never", "--network=none", "--read-only",
    "--user=nobody", "--cap-drop=ALL", "--security-opt=no-new-privileges",
    "--entrypoint=sleep", "-d", postgresRef, "60",
  );
  assert.match(probe, /^[0-9a-f]{64}$/);
  try {
    const bytes = inside(
      "docker", "exec", probe, "sh", "-ec",
      "sleep 2; head -c 131072 /dev/zero",
    );
    assert.equal(bytes.length, 131072, "Truncated delayed Docker exec output");
    assert(bytes === "\0".repeat(131072));
  } finally {
    inside("docker", "stop", "--timeout", "1", probe);
  }
  console.log("Delayed Docker exec output verified");
  const version = inside(
    "docker",
    "run",
    "--rm",
    "--pull=never",
    "--network=none",
    garageRef,
    "/garage",
    "--version",
  );
  assert.match(version, /\bgarage v?2\.6\.0\b/i);
  console.log("Offline Garage executable verified", garageRef);
  const result = inside(
    "timeout",
    "180",
    "env",
    "NO_COLOR=1",
    "pnpm",
    "--filter",
    "@tactus/test-db",
    "exec",
    "vitest",
    "run",
    "src/roles.test.ts",
    "--reporter=dot",
  );
  const evidence = result.match(/^\s*Tests\s+([1-9]\d*) passed/m);
  assert(evidence, "Expected real role tests to run");
  console.log(
    evidence[1],
    "PostgreSQL role tests passed inside a private engine",
  );
  return id;
}
const worker = await inWorker(task, exercise, [], images);
assert.equal(findVM(worker), "");
assert.equal(docker("ps", "-q", "--filter", "id=" + worker), "");
console.log("Worker and test VM stopped");
