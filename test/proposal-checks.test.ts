import assert from "node:assert/strict";
import test from "node:test";
import { runInNewContext } from "node:vm";
import { proposalChecks } from "../adapters/workspaces.ts";

const lock = "pnpm-lock.yaml";
const splitLock = `---
lockfileVersion: '9.0'
importers:
  .: {}
---
lockfileVersion: '9.0'
settings:
  autoInstallPeers: true
`;
const importers = { lockfileVersion: "9.0", importers: { ".": {} } };
const settings = {
  lockfileVersion: "9.0",
  settings: { autoInstallPeers: true },
};

// Exercise the actual node -e command. The pinned YAML module lives in the
// verification image, so supply its parse results at the require boundary.
function check(files: Record<string, string>, yaml: object) {
  const paths = Object.keys(files);
  const [command] = proposalChecks(paths);
  assert.ok(command);
  const [node, flag, script, ...args] = command;
  assert.deepEqual([node, flag, ...args], ["node", "-e", ...paths]);
  assert.ok(script);
  const log: string[] = [];
  runInNewContext(script, {
    process: { argv: [node, ...args] },
    console: { log: (message: string) => log.push(message) },
    require(id: string) {
      if (id === "node:fs")
        return {
          readFileSync(path: string, encoding: string) {
            assert.equal(encoding, "utf8");
            return files[path];
          },
        };
      assert.equal(id, "/deps/node_modules/.pnpm/yaml@2.9.1/node_modules/yaml");
      assert.ok(
        paths.some((p) => /\.ya?ml$/.test(p)),
        "JSON checks must not require YAML",
      );
      return yaml;
    },
  });
  assert.deepEqual(
    log,
    paths.map((file) => file + " parsed"),
  );
}

function doc(value: unknown, errors: Error[] = []) {
  return { errors, toJS: () => value };
}
function lockParser(docs: ReturnType<typeof doc>[], raw = splitLock) {
  return {
    parse() {
      throw Error("Source contains multiple documents");
    },
    parseAllDocuments(source: string) {
      assert.equal(source, raw);
      return docs;
    },
  };
}
function checkLock(docs: ReturnType<typeof doc>[], raw = splitLock) {
  check({ [lock]: raw }, lockParser(docs, raw));
}

test("proposal checks accept the split pnpm lock and legacy single documents", () => {
  checkLock([doc(importers), doc(settings)]);
  checkLock([doc({ lockfileVersion: 5.4 })], "lockfileVersion: 5.4\n");
});

test("migration metadata still receives JSON proposal checks without a YAML dependency", () => {
  const dir = "packages/db/migrations/meta/";
  const files = {
    [dir + "_journal.json"]: '{"entries":[]}',
    [dir + "0068_snapshot.json"]: "{}",
  };
  check(files, {});
  for (const path of Object.keys(files))
    assert.throws(() => check({ ...files, [path]: "{" }, {}), {
      name: "SyntaxError",
    });
});

test("pnpm checks reject empty streams and invalid documents anywhere", () => {
  assert.throws(() => checkLock([], "# empty\n"), /empty stream/);
  for (const value of [
    null,
    false,
    "text",
    [],
    {},
    { lockfileVersion: "" },
    { lockfileVersion: " " },
    { lockfileVersion: true },
    { lockfileVersion: {} },
  ]) {
    assert.throws(() => checkLock([doc(value), doc(settings)]), /document 1/);
    assert.throws(() => checkLock([doc(importers), doc(value)]), /document 2/);
  }
});

test("pnpm checks propagate YAML errors even with usable parsed values", () => {
  const bad = doc(settings, [Error("Map keys must be unique")]);
  for (const docs of [
    [bad, doc(settings)],
    [doc(importers), bad],
    [doc(importers), doc(settings), bad],
  ])
    assert.throws(() => checkLock(docs), /Map keys must be unique/);
  assert.throws(
    () =>
      checkLock([
        doc(importers),
        {
          errors: [],
          toJS() {
            throw Error("Unresolved alias");
          },
        },
      ]),
    /Unresolved alias/,
  );
});

test("only the root pnpm lock in a batch may contain multiple documents", () => {
  const yaml = lockParser([doc(importers), doc(settings)]);
  for (const file of [
    "pnpm-workspace.yaml",
    "sub/pnpm-lock.yaml",
    "pnpm-lock.yml",
    "deploy/compose/app.yaml",
  ])
    assert.throws(
      () => check({ [lock]: splitLock, [file]: splitLock }, yaml),
      /multiple documents/,
    );
});

test("Compose, YAML and JSON checks still validate configuration values", () => {
  assert.throws(
    () => check({ "deploy/compose/app.yaml": "{}" }, { parse: () => ({}) }),
    /Invalid configuration/,
  );
  assert.throws(
    () => check({ "app.yml": "true" }, { parse: () => true }),
    /Invalid configuration/,
  );
  assert.throws(
    () => check({ "package.json": "null" }, {}),
    /Invalid configuration/,
  );
  assert.throws(() => check({ "package.json": "{" }, {}), {
    name: "SyntaxError",
  });
  check({ "package.json": "{}", "app.yml": "{}" }, { parse: () => ({}) });
});
