import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
  cpSync,
  existsSync,
  linkSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join, dirname } from "node:path";
import test, { type TestContext } from "node:test";
import { exportRelease } from "../src/release-archive.ts";
import {
  checkRelease,
  guestArguments,
  inventory,
  releaseApproval,
  releaseDrained,
} from "../src/release-check.ts";
import { entry, reconcileEntry, type Entry } from "../src/integration.ts";
import { operator } from "../src/identity.ts";
import { Queue } from "../src/state.ts";

function fixture(t: TestContext) {
  const parent =
    process.platform === "linux" && tmpdir().split("/").includes("node_modules")
      ? "/tmp"
      : tmpdir();
  const root = mkdtempSync(join(parent, "release isolation-"));
  t.after(() => rmSync(root, { recursive: true, force: true, maxRetries: 3 }));
  return root;
}
const commit = "c".repeat(40);
const image = "sha256:" + "d".repeat(64);

test("raw release export excludes candidate hooks and rejects changed validation inputs and unsafe entries", (t) => {
  const root = fixture(t);
  const inputs = [
    ".node-version",
    "package.json",
    "pnpm-lock.yaml",
    "tsconfig.json",
    ".github/workflows/check.yml",
  ];
  const source = "src/supervisor.ts";
  const id = "a".repeat(40);
  function archive(path = source, mode = "100644", changed = "") {
    const folder = mkdtempSync(join(root, "stage-"));
    const names = [...inputs, path];
    exportRelease(
      folder,
      commit,
      (args, input) => {
        if (args[0] === "ls-tree") {
          assert.deepEqual(args.slice(0, 4), ["ls-tree", "-rz", commit, "--"]);
          for (const unexpected of [
            "deploy.ps1",
            "launch.pyw",
            "data",
            "node_modules",
            "instructions",
          ])
            assert.ok(!args.includes(unexpected));
          return Buffer.from(
            names
              .map(
                (n) =>
                  (n === path ? mode : "100644") +
                  " blob " +
                  id +
                  "\t" +
                  n +
                  "\0",
              )
              .join(""),
          );
        }
        assert.deepEqual(args, ["cat-file", "--batch"]);
        assert.equal(input, (id + "\n").repeat(names.length));
        return Buffer.from(
          names.map((n) => id + " blob " + n.length + "\n" + n + "\n").join(""),
        );
      },
      (name) => Buffer.from(name === changed ? "different" : name),
    );
    return folder;
  }
  const folder = archive();
  assert.equal(readFileSync(join(folder, source), "utf8"), source);
  assert.ok(!existsSync(join(folder, ".github")));
  for (const name of inputs)
    assert.throws(
      () => archive(source, undefined, name),
      /changed verification/,
    );
  for (const path of [
    "src/../other",
    "src/.git/config",
    "test/NODE_MODULES/fixture.ts",
    "src/AUX.txt",
    "src/abc:extra",
    "src/abc.",
    "src//file",
    "deploy.ps1",
    "PACKAGE.JSON",
  ])
    assert.throws(() => archive(path), /Unsafe|ambiguous/);
  for (const mode of ["120000", "160000"])
    assert.throws(() => archive(source, mode), /Unsafe/);
});

test("isolated validation supplies only disposable inputs to the pinned offline guest", (t) => {
  const root = fixture(t);
  const folder = join(root, "stage");
  const data = join(root, "private");
  mkdirSync(data);
  new Queue(join(data, "conductor.sqlite")).db.close();
  const version = "20261227-010101-12345678";
  const files: Record<string, string> = {};
  function add(name: string, body: string) {
    const path = join(folder, name);
    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(path, body);
    files[name] = createHash("sha256").update(body).digest("hex");
  }
  add(
    "release.json",
    JSON.stringify({
      version,
      data,
      selection: "isolated",
      privateHostField: data,
      source: { commit, dirty: false, privateHostField: data },
    }),
  );
  add(join("test", "probe.test.ts"), "throw Error('must never run on host')");
  add(join("instructions", "private.md"), "private");
  writeFileSync(join(folder, "inventory.json"), JSON.stringify(files));
  assert.throws(
    () => checkRelease(folder, version, data),
    /requires a pinned guest/,
  );
  let guest = "";
  checkRelease(folder, version, data, image, (cwd, id) => {
    guest = cwd;
    assert.equal(id, image);
    assert.notEqual(cwd, folder);
    assert.equal(
      JSON.parse(readFileSync(join(cwd, "release.json"), "utf8")).data,
      "/tmp/data",
    );
    assert.deepEqual(
      JSON.parse(readFileSync(join(cwd, "release.json"), "utf8")),
      {
        version,
        data: "/tmp/data",
        selection: "isolated",
        source: { commit, dirty: false },
      },
    );
    assert.ok(!existsSync(join(cwd, "instructions")));
    assert.ok(existsSync(join(cwd, "test", "probe.test.ts")));
    writeFileSync(join(cwd, "scratch"), "ok");
  });
  assert.ok(guest && !existsSync(guest));
  assert.ok(!existsSync(join(folder, "scratch")));
  assert.throws(
    () =>
      checkRelease(folder, version, data, image, () => {
        throw Error("guest refused");
      }),
    /guest refused/,
  );
  const args = guestArguments(image);
  for (const flag of [
    image,
    "--network=none",
    "--pull=never",
    "--read-only",
    "--user=nobody",
    "--cap-drop=ALL",
    "--security-opt=no-new-privileges",
    "--env=HTTP_PROXY=",
    "--env=https_proxy=",
    "--env=ALL_PROXY=",
  ])
    assert.ok(args.includes(flag));
  assert.doesNotMatch(
    args.join(" "),
    /--mount|--volume|--privileged|docker.sock/,
  );
  assert.match(args.join(" "), /tsc --noEmit[\s\S]*node --test[\s\S]*snapshot/);
  for (const tag of ["latest", "", "sha256:" + "a".repeat(63)])
    assert.throws(() => guestArguments(tag), /immutable/);
  const extra = join(folder, "extra");
  writeFileSync(extra, "unexpected");
  assert.throws(() => inventory(folder), /Unlisted/);
  rmSync(extra);
  linkSync(join(folder, "release.json"), join(root, "alias"));
  assert.throws(() => inventory(folder), /Unsafe/);
});

test("the release guest extracts dot metadata inside its own directory", {
  skip: process.platform !== "linux",
}, (t) => {
  const root = fixture(t);
  const script = guestArguments("sha256:" + "c".repeat(64)).find((arg) =>
    arg.includes("tar -xf -"),
  )!;
  const unpack = script.slice(script.indexOf("mkdir -m"), script.indexOf("cmp package.json"));
  assert.match(unpack, /^mkdir -m 700 \.\/candidate\s+cd \.\/candidate\s+tar -xf - --no-same-owner/);
  const input = join(root, "input");
  const mount = join(root, "mount");
  mkdirSync(input, { mode: 0o700 });
  mkdirSync(mount);
  writeFileSync(join(input, "payload"), "private", { mode: 0o600 });
  const archive = spawnSync("tar", ["-cf", "-", "-C", input, "."]);
  assert.equal(archive.status, 0, String(archive.stderr));
  const result = spawnSync("sh", ["-ec", unpack], { cwd: mount, input: archive.stdout });
  assert.equal(result.status, 0, String(result.stderr));
  assert.equal(readFileSync(join(mount, "candidate", "payload"), "utf8"), "private");
  assert.ok(!existsSync(join(mount, "payload")));
});

test("isolated selection rechecks evidence, holds the lock through dashboard confirmation and preserves state across rollback", (t) => {
  const root = fixture(t);
  writeFileSync(join(root, "disposable"), "");
  mkdirSync(join(root, "data"));
  const file = join(root, "data", "conductor.sqlite");
  const q = new Queue(file);
  try {
    q.db.exec(`INSERT INTO jobs(id,project,task,priority,status) VALUES
      ('wait','fixture','{}',1,'queued'), ('busy','fixture','{}',1,'running'),
      ('verify','fixture','{}',1,'verifying'), ('done','fixture','{}',1,'complete');
      INSERT INTO integrations VALUES ('done','previous','digest','manual');`);
    const untrusted: Entry = {
      project: "conductor",
      repository: 1511736007,
      branch: "main",
      mode: "managed",
      job: "done",
      root: "done",
      pr: 22,
      head: commit,
      base: "a".repeat(40),
      tree: "b".repeat(40),
      digest: "digest",
      at: 123,
    };
    const handoff = {
      topic: "topic",
      publisher: "publisher[bot]",
      receipt: "operator-squash-receipt",
      evidence: createHash("sha256")
        .update("fixture operator squash offer")
        .digest("hex"),
    };
    const reservation: Entry = { ...untrusted, handoff };
    entry(q, reservation.project);
    const insert = q.db.prepare(
      "INSERT INTO merge_entries(project,job,payload) VALUES(?,?,?)",
    );
    q.db
      .prepare(
        "INSERT INTO deliveries(root,job,project,branch,pr,head,tree,digest,stage,updated) VALUES('done','done','conductor','topic',22,?,?,'digest','merging',123)",
      )
      .run(commit, reservation.tree);
    const snapshot = () =>
      ["jobs", "integrations", "merge_entries", "deliveries"].map((table) =>
        q.db.prepare("SELECT * FROM " + table + " ORDER BY 1").all(),
      );
    q.db.exec("SAVEPOINT untrusted");
    try {
      insert.run(untrusted.project, untrusted.job, JSON.stringify(untrusted));
      const rejected = snapshot();
      assert.throws(
        () =>
          reconcileEntry(q, untrusted.project, () => {
            assert.fail(
              "Missing handoff must be rejected before any remote read",
            );
          }),
        /Missing protected integration evidence/,
      );
      assert.deepEqual(snapshot(), rejected);
      assert.equal(
        q.db.prepare("SELECT count(*) AS n FROM notices WHERE job='done'").get()
          ?.n,
        0,
      );
      assert.equal(
        q.db
          .prepare("SELECT 1 FROM controls WHERE name='protected-result:done'")
          .get(),
        undefined,
      );
    } finally {
      q.db.exec("ROLLBACK TO untrusted; RELEASE untrusted");
    }
    insert.run(
      reservation.project,
      reservation.job,
      JSON.stringify(reservation),
    );
    const active = snapshot();
    const runSelection = (trial: string) =>
      spawnSync(
        "pwsh",
        [
          "-NoProfile",
          "-NonInteractive",
          "-File",
          join(import.meta.dirname, "release-isolation.ps1"),
          "-Trial",
          trial,
          "-Node",
          process.execPath,
        ],
        {
          cwd: root,
          encoding: "utf8",
          timeout: 120000,
          windowsHide: true,
          env: {
            PATH: process.env.PATH,
            PATHEXT: process.env.PATHEXT,
            ComSpec: process.env.ComSpec,
            WINDIR: process.env.WINDIR,
            SystemRoot: process.env.SystemRoot,
            HOME: root,
            USERPROFILE: root,
            TMP: root,
            TEMP: root,
            TMPDIR: root,
            LOCALAPPDATA: root,
            APPDATA: root,
            POWERSHELL_TELEMETRY_OPTOUT: "1",
            POWERSHELL_UPDATECHECK: "Off",
          },
        },
      );
    const data = join(root, "data");
    assert.throws(() => releaseDrained(data));
    writeFileSync(join(data, "STOP"), "");
    assert.throws(() => releaseDrained(data), /Active jobs/);
    const result = runSelection("blocked");
    if (
      process.platform === "linux" &&
      result.error &&
      "code" in result.error &&
      result.error.code === "ENOENT"
    )
      return t.skip("PowerShell unavailable in offline worker");
    assert.ifError(result.error);
    assert.equal(result.status, 0, result.stdout + result.stderr);
    assert.deepEqual(snapshot(), active);
    assert.ok(!existsSync(join(data, "supervisor-home.txt")));
    // Only the fixture's job owners finish work. The selector cannot do so.
    q.db.exec("UPDATE jobs SET status='complete' WHERE id='busy'");
    assert.throws(() => releaseDrained(data), /Active jobs/);
    q.db.exec("UPDATE jobs SET status='complete' WHERE id='verify'");
    releaseDrained(data);
    const before = snapshot();
    const selected = runSelection("suite");
    assert.ifError(selected.error);
    assert.equal(selected.status, 0, selected.stdout + selected.stderr);
    assert.deepEqual(snapshot(), before);
    // Recover a consistent private snapshot with the real reconciliation path.
    // The simulated squash already landed before the launcher was interrupted.
    const copy = join(root, "recovery.sqlite");
    q.db.prepare("VACUUM INTO ?").run(copy);
    const landed = "e".repeat(40);
    const repo = {
      id: reservation.repository,
      full_name: "richard-berg/conductor",
    };
    const replies = new Map<string, unknown>([
      [
        "pulls/22",
        {
          number: 22,
          merged: true,
          state: "closed",
          merge_commit_sha: landed,
          draft: false,
          user: { type: "Bot", login: handoff.publisher },
          merged_by: { id: operator, login: "richard-berg", type: "User" },
          head: { repo, sha: commit, ref: handoff.topic },
          base: { repo, ref: "main" },
        },
      ],
      [
        "git/commits/" + landed,
        {
          tree: { sha: reservation.tree },
          parents: [{ sha: reservation.base }],
        },
      ],
      ["compare/" + landed + "...main", { merge_base_commit: { sha: landed } }],
    ]);
    // Lose a real process during the remote reads. No merge call is permitted.
    const interruptedRead = spawnSync(
      process.execPath,
      [
        "--input-type=module",
        "-e",
        `
      import { Queue } from ${JSON.stringify(new URL("../src/state.ts", import.meta.url).href)};
      import { reconcileEntry } from ${JSON.stringify(new URL("../src/integration.ts", import.meta.url).href)};
      const q = new Queue(${JSON.stringify(copy)});
      let read = false;
      reconcileEntry(q, "conductor", (key, method) => {
        if (method && method !== "GET") throw Error("Unexpected write");
        if (!read && key === "pulls/22") {
          read = true;
          return ${JSON.stringify(replies.get("pulls/22"))};
        }
        if (read && key === ${JSON.stringify("git/commits/" + landed)}) process.exit(79);
        throw Error("Unexpected recovery read");
      });
    `,
      ],
      {
        cwd: root,
        encoding: "utf8",
        windowsHide: true,
        timeout: 15000,
        env: {
          SystemRoot: process.env.SystemRoot,
          HOME: root,
          USERPROFILE: root,
          LOCALAPPDATA: root,
          APPDATA: root,
          TMP: root,
          TEMP: root,
          TMPDIR: root,
        },
      },
    );
    assert.ifError(interruptedRead.error);
    assert.equal(interruptedRead.status, 79, interruptedRead.stderr);
    const retained = new Queue(copy);
    try {
      assert.deepEqual(entry(retained, reservation.project), reservation);
      assert.equal(
        retained.db.prepare("SELECT stage FROM deliveries").get()?.stage,
        "merging",
      );
      assert.equal(
        retained.db
          .prepare("SELECT count(*) AS n FROM notices WHERE job='done'")
          .get()?.n,
        0,
      );
      assert.equal(
        retained.db
          .prepare("SELECT 1 FROM controls WHERE name='protected-result:done'")
          .get(),
        undefined,
      );
    } finally {
      retained.db.close();
    }
    for (const expected of [landed, undefined]) {
      const restarted = new Queue(copy);
      try {
        assert.equal(
          reconcileEntry(
            restarted,
            "conductor",
            <T>(key: string, method?: string) => {
              assert.ok(!method || method === "GET");
              assert.ok(replies.has(key));
              const result = replies.get(key);
              replies.delete(key);
              return result as T;
            },
          ),
          expected,
        );
        assert.equal(entry(restarted, reservation.project), undefined);
        assert.deepEqual(
          JSON.parse(
            String(
              restarted.db
                .prepare(
                  "SELECT value FROM controls WHERE name='protected-result:done'",
                )
                .get()?.value,
            ),
          ),
          { entry: reservation, sha: landed },
        );
        assert.equal(
          restarted.db.prepare("SELECT stage FROM deliveries").get()?.stage,
          "merged",
        );
        assert.equal(
          restarted.db
            .prepare("SELECT count(*) AS n FROM notices WHERE job='done'")
            .get()?.n,
          1,
        );
        assert.deepEqual(
          restarted.db.prepare("SELECT * FROM jobs ORDER BY 1").all(),
          before[0],
        );
      } finally {
        restarted.db.close();
      }
    }
    assert.equal(replies.size, 0);
    const base = join(root, "selection");
    const current = () =>
      readFileSync(join(base, "current.txt"), "utf8").trim();
    const prior = current();
    const crash = runSelection("crash");
    assert.ifError(crash.error);
    assert.notEqual(crash.status, 0);
    const interrupted = current();
    assert.notEqual(interrupted, prior);
    assert.ok(existsSync(join(base, `pending-${interrupted}.json`)));
    assert.ok(!existsSync(join(base, `selected-${interrupted}.json`)));
    assert.deepEqual(snapshot(), before);
    // A new pending job must survive reselecting the interrupted version and
    // returning to the first release. Never restore an earlier queue backup.
    q.db.exec(
      "INSERT INTO jobs(id,project,task,priority,status) VALUES('later','fixture','{}',1,'queued')",
    );
    const continued = snapshot();
    const recovery = runSelection("resume");
    assert.ifError(recovery.error);
    assert.equal(recovery.status, 0, recovery.stdout + recovery.stderr);
    assert.ok(existsSync(join(base, `selected-${interrupted}.json`)));
    assert.ok(!existsSync(join(base, `pending-${interrupted}.json`)));
    assert.equal(
      current(),
      readFileSync(join(root, "first-version"), "utf8").trim(),
    );
    assert.deepEqual(snapshot(), continued);
    assert.throws(() => new Queue(file), /Use the selected Conductor release/);
    const reopened = new Queue(file, undefined, { readOnly: true });
    try {
      assert.deepEqual(
        reopened.db.prepare("SELECT * FROM jobs ORDER BY 1").all(),
        continued[0],
      );
      assert.deepEqual(entry(reopened, reservation.project), reservation);
      assert.deepEqual(
        reopened.db.prepare("SELECT * FROM integrations ORDER BY 1").all(),
        continued[1],
      );
    } finally {
      reopened.db.close();
    }
    assert.ok(existsSync(join(data, "STOP")));
  } finally {
    q.db.close();
  }
});

test("dashboard keeps the running revision even if the manifest changes on disk", (t) => {
  const root = fixture(t);
  for (const path of [
    "src",
    "adapters",
    "projects",
    "package.json",
    "result.schema.json",
  ])
    cpSync(join(import.meta.dirname, "..", path), join(root, path), {
      recursive: true,
    });
  const data = join(root, "data");
  mkdirSync(data);
  const version = "20261227-123456-12345678";
  writeFileSync(
    join(root, "release.json"),
    JSON.stringify({ version, data, source: { commit, dirty: false } }),
  );
  const result = spawnSync(
    process.execPath,
    [
      "--input-type=module",
      "-e",
      `
    import { snapshot } from "./src/dashboard.ts";
    import { Queue } from "./src/state.ts";
    import { writeFileSync } from "node:fs";
    const q = new Queue(":memory:");
    writeFileSync("release.json", JSON.stringify({version:"changed", source:{commit:"e".repeat(40),dirty:false}}));
    const {version, commit} = snapshot(q);
    console.log(JSON.stringify({version,commit}));
    q.db.close();
  `,
    ],
    {
      cwd: root,
      encoding: "utf8",
      windowsHide: true,
      timeout: 15000,
      env: {
        SystemRoot: process.env.SystemRoot,
        HOME: root,
        LOCALAPPDATA: root,
        USERPROFILE: root,
        TMP: root,
        TEMP: root,
      },
    },
  );
  assert.ifError(result.error);
  assert.equal(result.status, 0, result.stderr);
  assert.deepEqual(JSON.parse(result.stdout), { version, commit });
});

test("independent release approval binds the tools, main, image, attempt and action", (t) => {
  const root = fixture(t);
  const tools = "a".repeat(40);
  const file = join(root, "release-approval.txt");
  const line = `activate 1511736007 main ${tools} ${commit} ${image} 51/3`;
  const check = (action = "activate") =>
    releaseApproval(root, tools, commit, image, "51/3", action);
  assert.throws(() => check());
  for (const invalid of [
    line.replace("1511736007", "1511736008"),
    line.replace("main", "topic"),
    line.replace(tools, "b".repeat(40)),
    line.replace(commit, "e".repeat(40)),
    line.replace(image, "sha256:" + "f".repeat(64)),
    line.replace("51/3", "51/4"),
    line + "\n" + line,
    line + " extra",
    line.replace("activate", "stage"),
  ]) {
    writeFileSync(file, invalid);
    assert.throws(() => check(), /approval/);
  }
  check("stage");
  writeFileSync(file, line + "\r\n");
  check();
  check("stage");
  assert.throws(() => check("rollback"));
  assert.throws(() =>
    releaseApproval(root, commit, commit, image, "51/3", "activate"),
  );
  linkSync(file, join(root, "alias"));
  assert.throws(() => check());
});
