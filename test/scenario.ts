import type { TestContext } from "node:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { execFileSync } from "node:child_process";
import { Queue } from "../src/state.ts";

// The remote and its effects deliberately outlive the supervisor connection.
export function scenario(t: TestContext) {
  const root = mkdtempSync(join(tmpdir(), "conductor-scenario-"));
  const db = join(root, "queue.sqlite");
  const replies: { at: number; channel: string; value: unknown }[] = [];
  const effects: { at: number; kind: string; value: unknown }[] = [];
  let q = new Queue(db),
    now = Date.UTC(2026, 11, 26);
  const trace: string[] = [];
  function record(label: string) {
    trace.push(now - Date.UTC(2026, 11, 26) + " " + label);
    if (trace.length > 32) trace.shift();
  }
  t.after(() => {
    t.diagnostic(trace.join(" | "));
    q.db.close();
    rmSync(root, { recursive: true, force: true, maxRetries: 3 });
  });
  return {
    get q() {
      return q;
    },
    get now() {
      return now;
    },
    root,
    effects,
    advance(ms: number) {
      if (!Number.isSafeInteger(ms) || ms < 0) throw Error("Invalid tick");
      now += ms;
    },
    restart() {
      record("restart");
      q.db.close();
      q = new Queue(db);
    },
    reply(channel: string, value: unknown, delay = 0) {
      record("+" + channel + "@" + delay);
      replies.push({ at: now + delay, channel, value: structuredClone(value) });
    },
    take<T>(channel: string): T {
      record("-" + channel);
      const i = replies.findIndex((r) => r.at <= now && r.channel === channel);
      if (i < 0) throw Error("No scripted reply for " + channel);
      const value = replies.splice(i, 1)[0]!.value;
      if (value instanceof Error) throw value;
      return value as T;
    },
    effect(kind: string, value: unknown) {
      record("!" + kind);
      effects.push({ kind, at: now, value: structuredClone(value) });
    },
    repo() {
      const cwd = mkdtempSync(join(root, "git-"));
      const git = (...args: string[]) =>
        execFileSync("git", args, {
          cwd,
          windowsHide: true,
          encoding: "utf8",
          input: "",
          env: {
            PATH: process.env.PATH,
            SystemRoot: process.env.SystemRoot,
            HOME: root,
            GIT_CONFIG_NOSYSTEM: "1",
            GIT_CONFIG_GLOBAL: join(root, "empty"),
            GIT_ALLOW_PROTOCOL: "",
            GIT_AUTHOR_NAME: "Fixture",
            GIT_AUTHOR_EMAIL: "test@example.invalid",
            GIT_COMMITTER_NAME: "Fixture",
            GIT_COMMITTER_EMAIL: "test@example.invalid",
            GIT_AUTHOR_DATE: new Date(now).toISOString(),
            GIT_COMMITTER_DATE: new Date(now).toISOString(),
          },
        }).trim();
      git("init", "-q", "-b", "main", "--template=");
      return {
        cwd,
        git,
        commit(label: string, ...parents: string[]) {
          const tree = git("mktree");
          const sha = git(
            "commit-tree",
            tree,
            ...parents.flatMap((p) => ["-p", p]),
            "-m",
            label,
          );
          git("update-ref", "refs/heads/main", sha);
          record(label + "=" + sha.slice(0, 7));
          return sha;
        },
      };
    },
  };
}
