import assert from "node:assert/strict";
import test from "node:test";
import { scenario } from "./scenario.ts";
import { pollMain, targetFor } from "../src/watch-main.ts";

test("trusted push history catches up after an outage without clearing red on a cancelled successor", (t) => {
  const s = scenario(t);
  const target = targetFor("honest-onions")!;
  const repo = { id: 1414638260, full_name: target.repo };
  const run = (id: number, conclusion: string) => ({
    repository: repo,
    head_repository: repo,
    head_branch: "main",
    head_sha: String(id).repeat(40),
    event: "push",
    workflow_id: 433243141,
    id,
    run_attempt: 1,
    conclusion,
    status: "completed",
  });
  let tip = run(1, "success");
  const poll = (...runs: ReturnType<typeof run>[]) => {
    s.advance(180000);
    return pollMain(
      s.q,
      target,
      (path: string): any => {
        if (path.startsWith("commits/")) return { sha: tip.head_sha };
        if (path.startsWith("actions/workflows/"))
          return { workflow_runs: runs };
        if (path.includes("annotations"))
          return [
            {
              annotation_level: "failure",
              path: "apps/api/test/draft-concurrent.test.ts",
              start_line: 68,
            },
          ];
        const r = runs.find((x) => path.includes("/" + x.id + "/attempts/"))!;
        const jobs = target.jobs.map((name, i) => ({
          name,
          run_id: r.id,
          id: i + 1,
          run_attempt: 1,
          head_sha: r.head_sha,
          conclusion: i === 0 ? r.conclusion : "success",
        }));
        return { jobs, total_count: jobs.length };
      },
      s.now,
    );
  };
  assert.equal(poll(tip).status, "green");
  const old = tip;
  tip = run(3, "cancelled");
  assert.equal(poll(tip, run(2, "failure"), old).open.length, 1);
  s.restart();
  assert.equal(
    pollMain(
      s.q,
      target,
      () => {
        throw Error("secret");
      },
      s.now + 1,
    ).status,
    "unavailable",
  );
  assert.equal(
    poll(
      { ...tip, event: "schedule" },
      { ...tip, repository: { ...repo, id: 0 } },
    ).open.length,
    1,
  );
  tip = run(4, "success");
  assert.equal(poll(tip).open.length, 0);
  assert.equal(
    s.q.db.prepare("SELECT count(*) n FROM incident_history").get()?.n,
    1,
  );
  const delayed = { ...run(5, "failure"), status: "in_progress" };
  tip = run(6, "cancelled");
  assert.equal(poll(tip, delayed).open.length, 0);
  s.restart();
  assert.equal(poll(tip, run(5, "failure")).open.length, 1);
  assert.equal(poll(tip, run(5, "failure")).open.length, 1);
});
