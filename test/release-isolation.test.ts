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
      source: { commit, dirty: false },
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
    const before = snapshot();
    const result = spawnSync(
      "pwsh",
      [
        "-NoProfile",
        "-NonInteractive",
        "-File",
        join(import.meta.dirname, "release-isolation.ps1"),
        "-Node",
        process.execPath,
      ],
      {
        cwd: root,
        encoding: "utf8",
        timeout: 45000,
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
    if (
      process.platform === "linux" &&
      result.error &&
      "code" in result.error &&
      result.error.code === "ENOENT"
    )
      return t.skip("PowerShell unavailable in offline worker");
    assert.ifError(result.error);
    assert.equal(result.status, 0, result.stdout + result.stderr);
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
