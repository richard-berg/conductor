import assert from "node:assert/strict";
import { inventory } from "../src/commissioning.ts";
import { spec, projectNames } from "../src/registry.ts";
import { identities, accountFor } from "../src/repository-identity.ts";
import { configuredRoute } from "../src/native-queue.ts";

export const older = "2026-08-01T00:00:00Z";
export function preview(change = "") {
  let current = projectNames[0]!;
  const seen = new Set<string>();
  return inventory(
    (args) => {
      assert.equal(args[0], "api");
      assert.ok(!args.includes("--method"));
      const path = args[1]!;
      if (path !== "graphql")
        current = projectNames.find((p) =>
          path.startsWith("repos/" + spec(p).repository),
        )!;
      const cfg = spec(current),
        [id, wf] = identities[current]!;
      const name = cfg.repository;
      if (path === "repos/" + name)
        return JSON.stringify({
          id,
          full_name: name,
          owner: {
            id: change === "transfer" ? 4 : accountFor(current, name)!.id,
          },
          default_branch: cfg.branch,
          archived: false,
          disabled: false,
        });
      if (path.includes("/workflows/"))
        return JSON.stringify({
          id: wf,
          state: change === "disabled" ? "disabled" : "active",
        });
      if (path.includes("/commits/")) {
        const moved = seen.has(current) && change === "move";
        seen.add(current);
        return JSON.stringify({
          sha: (moved ? "1" : "a").repeat(40),
          commit: { verification: { verified: true } },
        });
      }
      if (path.includes("/rules/branches/"))
        return JSON.stringify(
          configuredRoute(current)?.mode === "native"
            ? [{ type: "merge_queue", ruleset_id: 1 }]
            : [],
        );
      const field = args.at(-1)!;
      const i = { number: 3, createdAt: older, updatedAt: older };
      const pr = {
        ...i,
        number: 5,
        headRefOid: "a".repeat(40),
        baseRefName: "main",
        isDraft: true,
      };
      const page = (nodes: unknown[]) => ({
        nodes,
        pageInfo: { hasNextPage: false, endCursor: null },
        totalCount: nodes.length,
      });
      const value = field.includes("mergeQueue")
        ? {
            mergeQueue: {
              entries: page(
                change === "queued"
                  ? [{ state: "AWAITING_CHECKS", pullRequest: pr }]
                  : [],
              ),
            },
          }
        : field.includes("pullRequests")
          ? { pullRequests: page([pr]) }
          : { issues: page([i]) };
      return JSON.stringify({
        data: { repository: { databaseId: id, nameWithOwner: name, ...value } },
      });
    },
    () =>
      change === "missing" ? [] : [{ Issue: 3, Outside: "", BlockedBy: "" }],
  );
}
