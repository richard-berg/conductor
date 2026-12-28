import test from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { DatabaseSync } from "node:sqlite";
import { proposeGuides } from "../src/guide-proposal.ts";
import { checkedGuide, guideHash } from "../src/instructions.ts";
import { spec } from "../src/registry.ts";
import type { Endpoint } from "../src/publisher.ts";

const project = "cantori-attendance",
  old = "Old\n",
  next = "New\r\n";
const base = "a".repeat(40),
  head = "b".repeat(40),
  merge = "c".repeat(40);
function fixture() {
  const config = structuredClone(spec(project));
  config.guidance[0]!.sha256 = [guideHash(old)];
  const repo = { id: 699453300, full_name: config.repository };
  const pull = {
    number: 12,
    state: "open",
    draft: false,
    merged: false,
    merge_commit_sha: merge,
    head: { repo, sha: head },
    base: { repo, sha: base, ref: "main" },
  };
  const tip = { object: { sha: base } };
  const values = new Map<string, unknown>([
    ["pulls/12", pull],
    ["git/ref/heads/main", tip],
  ]);
  const compare = { merge_base_commit: { sha: base } };
  values.set("compare/" + base + "..." + head + "?per_page=1", compare);
  const add = (revision: string, text: string) => {
    const sha = createHash("sha1")
      .update("blob " + Buffer.byteLength(text) + "\0" + text)
      .digest("hex");
    const entry = { sha, path: "AGENTS.md", mode: "100644", type: "blob" };
    const tree = { sha: revision, truncated: false, tree: [entry] };
    const blob = {
      sha,
      encoding: "base64",
      size: Buffer.byteLength(text),
      content: Buffer.from(text).toString("base64"),
    };
    const commit = {
      sha: revision,
      tree: { sha: revision },
      parents: [{ sha: base }],
    };
    values.set("git/commits/" + revision, commit);
    values.set("git/trees/" + revision + "?recursive=1", tree);
    values.set("git/blobs/" + sha, blob);
    return { entry, tree, blob, commit };
  };
  add(base, old);
  add(merge, next);
  const change = add(head, next);

  const api: Endpoint = <T>(path: string, method?: string) => {
    assert.equal(method, undefined);
    assert.ok(values.has(path), path);
    return structuredClone(values.get(path)) as T;
  };
  const propose = (db?: DatabaseSync) =>
    proposeGuides(project, 12, head, db, api, config);
  return { config, pull, tip, change, propose, add, compare };
}

test("a reviewed guide can overlap dispatch and retire only its predecessor after drain", () => {
  const { config, pull, tip, propose, add } = fixture();
  const proposal = propose();
  assert.throws(() => checkedGuide(config.guidance[0]!, next));
  const guide = proposal.registration.guidance[0]!;
  assert.equal(checkedGuide(guide, old), old);
  assert.equal(checkedGuide(guide, next), "New\n");
  assert.throws(() => checkedGuide(guide, "other"));
  assert.deepEqual(
    { ...proposal.registration, guidance: config.guidance },
    config,
  );
  config.guidance = proposal.registration.guidance;
  assert.deepEqual(propose(), proposal);
  pull.state = "closed";
  pull.merged = true;
  tip.object.sha = merge;
  const db = new DatabaseSync(":memory:");
  try {
    db.exec(`CREATE TABLE jobs(id,project,status);
      CREATE TABLE deliveries(job,project,stage);
      INSERT INTO jobs VALUES('a','cantori-attendance','queued')`);
    assert.throws(() => propose(db), /outstanding/);
    db.exec(
      "UPDATE jobs SET status='ready'; INSERT INTO deliveries VALUES ('a','cantori-attendance','held')",
    );
    assert.throws(() => propose(db), /outstanding/);
    db.exec("UPDATE deliveries SET stage='merged'");
    const retired = propose(db).registration.guidance[0]!;
    assert.throws(() => checkedGuide(retired, old));
    assert.equal(checkedGuide(retired, next), "New\n");
    add(merge, "other");
    assert.throws(() => propose(db));
  } finally {
    db.close();
  }
});
test("stale review, unknown bases, forks, links and changed bytes never supply a pin", () => {
  for (const mutate of [
    (f: ReturnType<typeof fixture>) => {
      f.pull.head.sha = base;
    },
    (f: ReturnType<typeof fixture>) => {
      f.pull.draft = true;
    },
    (f: ReturnType<typeof fixture>) => {
      f.pull.head.repo = { ...f.pull.head.repo, id: 1 };
    },
    (f: ReturnType<typeof fixture>) => {
      f.add(base, "unregistered");
    },
    (f: ReturnType<typeof fixture>) => {
      f.change.entry.mode = "120000";
    },
    (f: ReturnType<typeof fixture>) => {
      f.change.tree.truncated = true;
    },
    (f: ReturnType<typeof fixture>) => {
      f.change.tree.tree.push({ ...f.change.entry, path: "agents.md" });
    },
    (f: ReturnType<typeof fixture>) => {
      f.change.blob.content = Buffer.from("Bad\r\n").toString("base64");
    },
  ]) {
    const f = fixture();
    mutate(f);
    assert.throws(() => f.propose());
  }
});
test("require the reviewed head to include the current base and the same guides to land", () => {
  const f = fixture();
  f.compare.merge_base_commit.sha = merge;
  assert.throws(() => f.propose(), /combined tree/);
  f.compare.merge_base_commit.sha = base;
  f.config.guidance = f.propose().registration.guidance;
  f.pull.state = "closed";
  f.pull.merged = true;
  f.tip.object.sha = "d".repeat(40);
  f.add(f.tip.object.sha, next);
  f.add(merge, "different");
  const db = new DatabaseSync(":memory:");
  try {
    assert.throws(() => f.propose(db), /Upstream guidance moved/);
    f.add(merge, next).commit.parents.push({ sha: head });
    assert.throws(() => f.propose(db), /squash merge/);
    f.add(merge, next);
    db.exec(
      "CREATE TABLE jobs(id,project,status);CREATE TABLE deliveries(job,project,stage);INSERT INTO jobs VALUES('a','cantori-attendance',NULL)",
    );
    assert.throws(() => f.propose(db), /outstanding/);
  } finally {
    db.close();
  }
});
