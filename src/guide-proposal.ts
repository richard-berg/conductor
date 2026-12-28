import { createHash } from "node:crypto";
import { DatabaseSync } from "node:sqlite";
import { checkedGuide, guideHash } from "./instructions.ts";
import { github, type Endpoint } from "./publisher.ts";
import { identities } from "./repository-identity.ts";
import { spec, validateConfig, type Entry } from "./registry.ts";

function oid(value: string) {
  if (!/^[a-f0-9]{40}$/.test(value)) throw Error("Expected exact Git revision");
  return value;
}

type TreeEntry = { path: string; mode: string; type: string; sha: string };
function readGuides(api: Endpoint, config: Entry, revision: string) {
  const commit = api<{ sha: string; tree: { sha: string } }>(
    "git/commits/" + oid(revision),
  );
  if (commit.sha !== revision) throw Error("Wrong guide revision");
  const tree = api<{ sha: string; truncated: boolean; tree: TreeEntry[] }>(
    "git/trees/" + oid(commit.tree.sha) + "?recursive=1",
  );
  if (tree.truncated !== false || tree.sha !== commit.tree.sha)
    throw Error("Incomplete guide tree");
  return config.guidance.map(({ path }) => {
    const parts = path.split("/");
    let file: TreeEntry | undefined;
    for (let i = 1; i <= parts.length; i++) {
      const name = parts.slice(0, i).join("/");
      const entries = tree.tree.filter(
        (e) => e.path.toLowerCase() === name.toLowerCase(),
      );
      file = entries[0];
      if (
        entries.length !== 1 ||
        file?.path !== name ||
        (i < parts.length
          ? file.mode !== "040000" || file.type !== "tree"
          : file.mode !== "100644" || file.type !== "blob")
      )
        throw Error("Missing, ambiguous or nonregular guide: " + path);
    }
    const sha = oid(file!.sha);
    const blob = api<{
      sha: string;
      size: number;
      encoding: string;
      content: string;
    }>("git/blobs/" + sha);
    const bytes = Buffer.from(blob.content, "base64");
    if (
      blob.sha !== sha ||
      blob.encoding !== "base64" ||
      bytes.length !== blob.size ||
      !bytes.length ||
      bytes.length > 240000 ||
      bytes.includes(0) ||
      /\r(?!\n)/.test(bytes.toString()) ||
      !Buffer.from(bytes.toString()).equals(bytes) ||
      createHash("sha1")
        .update("blob " + bytes.length + "\0")
        .update(bytes)
        .digest("hex") !== sha
    )
      throw Error("Invalid guide blob: " + path);
    return { path, sha, text: bytes.toString() };
  });
}

// An offline snapshot can rule out retirement. It can never authorize dispatch.
// Retain pins if any unfinished assignment could still need the older guide.
export function requireDrained(db: DatabaseSync, project: string) {
  if (
    db
      .prepare(
        `SELECT 1 FROM deliveries WHERE project=?
      AND (stage IS NULL OR stage NOT IN ('merged','closed','superseded'))
      UNION ALL SELECT 1 FROM jobs j WHERE j.project=?
      AND (j.status IS NULL OR j.status NOT IN ('complete','cancelled'))
      AND NOT (coalesce(j.status,'') IN ('ready','held') AND EXISTS (
        SELECT 1 FROM deliveries d WHERE d.project=j.project
        AND d.stage IN ('merged','closed','superseded')
        AND (d.job=j.id OR d.job||'-review'=j.id))) LIMIT 1`,
      )
      .get(project, project)
  )
    throw Error("Retain guide pins for outstanding work");
}

type Side = {
  ref: string;
  sha: string;
  repo: { id: number; full_name: string };
};
type Pull = {
  number: number;
  state: string;
  merged: boolean;
  draft: boolean;
  head: Side;
  base: Side;
  merge_commit_sha: string;
};

// Generate a proposal only. An explicit reviewed head binds the input.
// Acceptance still requires independent review of the registration PR.
export function proposeGuides(
  project: string,
  number: number,
  reviewed: string,
  db?: DatabaseSync,
  api = github(project, () => true),
  config = spec(project),
) {
  oid(reviewed);
  const id = identities[project]?.[0];
  if (
    !id ||
    project === "conductor" ||
    !Number.isSafeInteger(number) ||
    number < 1 ||
    !config.guidance.length
  )
    throw Error("Expected a registered product PR");
  const getPull = () => api<Pull>("pulls/" + number);
  const pull = getPull();
  if (
    pull.number !== number ||
    pull.head.sha !== reviewed ||
    pull.base.ref !== config.branch ||
    ![pull.base, pull.head].every(
      (side) =>
        side.repo.id === id && side.repo.full_name === config.repository,
    ) ||
    (db
      ? pull.merged !== true
      : pull.state !== "open" || pull.draft !== false || pull.merged !== false)
  )
    throw Error("Expected the reviewed upstream PR");
  const tip = () =>
    oid(
      api<{ object: { sha: string } }>("git/ref/heads/" + config.branch).object
        .sha,
    );
  const current = tip();
  if (!db && pull.base.sha !== current)
    throw Error("Review against the current base");
  let base = current;
  if (db) {
    const merged = api<{ sha: string; parents: { sha: string }[] }>(
      "git/commits/" + oid(pull.merge_commit_sha),
    );
    if (merged.sha !== pull.merge_commit_sha || merged.parents.length !== 1)
      throw Error("Expected a squash merge");
    base = oid(merged.parents[0]!.sha);
  } else {
    const compare = api<{ merge_base_commit: { sha: string } }>(
      "compare/" + current + "..." + reviewed + "?per_page=1",
    );
    if (compare.merge_base_commit.sha !== current)
      throw Error("Refresh and review the combined tree");
  }
  const before = readGuides(api, config, base);
  const after = readGuides(api, config, reviewed);
  const live = db ? readGuides(api, config, current) : before;
  const landed =
    db && current !== pull.merge_commit_sha
      ? readGuides(api, config, pull.merge_commit_sha)
      : live;
  const proposal = structuredClone(config);
  const evidence = proposal.guidance.map((guide, i) => {
    const old = before[i]!,
      next = after[i]!;
    const prior = guideHash(checkedGuide(guide, old.text));
    const hash = guideHash(next.text);
    if (db) {
      checkedGuide(guide, live[i]!.text);
      if (live[i]!.sha !== next.sha || landed[i]!.sha !== next.sha)
        throw Error("Upstream guidance moved");
      if (prior !== hash)
        guide.sha256 = guide.sha256.filter((h) => h !== prior);
    } else if (!guide.sha256.includes(hash)) guide.sha256.push(hash);
    checkedGuide(guide, next.text);
    return { path: guide.path, before: old.sha, after: next.sha, hash };
  });
  if (db) requireDrained(db, project);
  const latest = getPull();
  if (
    tip() !== current ||
    latest.number !== number ||
    (db && latest.merge_commit_sha !== pull.merge_commit_sha) ||
    ![latest.head, latest.base].every(
      (side) =>
        side.repo.id === id && side.repo.full_name === config.repository,
    ) ||
    latest.head.sha !== reviewed ||
    latest.base.sha !== pull.base.sha ||
    latest.base.ref !== config.branch ||
    latest.merged !== pull.merged ||
    latest.state !== pull.state ||
    latest.draft !== pull.draft
  )
    throw Error("Upstream changed during inspection");
  return {
    registration: validateConfig(project, proposal),
    evidence: { project, number, base, reviewed, current, guides: evidence },
  };
}

if (import.meta.main) {
  const [project, pr, head, flag, path, ...extra] = process.argv.slice(2);
  if (
    !project ||
    !pr ||
    !/^[1-9]\d*$/.test(pr) ||
    !head ||
    extra.length ||
    (flag !== undefined && (flag !== "--retire" || !path))
  )
    throw Error(
      "Usage: node src/guide-proposal.ts PROJECT PR REVIEWED_HEAD [--retire QUEUE_SNAPSHOT]",
    );
  const db = path ? new DatabaseSync(path, { readOnly: true }) : undefined;
  try {
    const { registration, evidence } = proposeGuides(
      project,
      Number(pr),
      head,
      db,
    );
    console.error(JSON.stringify(evidence));
    console.log(JSON.stringify(registration, null, 2));
  } finally {
    db?.close();
  }
}
