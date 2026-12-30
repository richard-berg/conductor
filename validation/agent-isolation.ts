// Run separately on a Linux host with the actual client and Bubblewrap.
import { execFileSync } from "node:child_process";
import { mkdtempSync, readlinkSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { sandbox } from "../src/agent-turn.ts";
import { codexArgs } from "../src/host.ts";

const dir = mkdtempSync("/tmp/conductor-check-");
try {
  for (const name of ["provider", "tool", "sibling"])
    writeFileSync(join(dir, name), "");
  for (const build of [false, true]) {
    const { args } = sandbox(
      codexArgs(
        build ? "build" : "audit",
        join(dir, "answer"),
        build ? "a".repeat(64) : undefined,
        Date.now(),
      ),
      dir,
    );
    const probe = `
      import assert from "node:assert/strict";
      import { existsSync, readlinkSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
      import { networkInterfaces } from "node:os";
      assert.notEqual(process.getuid(), 0);
      assert.equal(process.env.FAKE_TOKEN, undefined);
      assert.equal(process.cwd(), "/work");
      assert.deepEqual(Object.keys(networkInterfaces()),["lo"]);
      assert.match(readFileSync("/proc/self/status","utf8"),/^CapEff:\\s+0+$/m);
      for (const ns of ["pid","mnt","net","user"])
        assert.notEqual(readlinkSync("/proc/self/ns/"+ns),JSON.parse(process.argv[1])[ns]);
      for (const path of ["/mnt","/run","/init","/usr","/opt","/etc","/home/conductor-svc",process.argv[2],"/home/agent/.codex/auth.json"])
        assert(!existsSync(path),path);
      assert.deepEqual(readdirSync("/home"),["agent"]);
      assert.deepEqual(readdirSync("/home/agent/.codex"),[]);
      assert.throws(()=>writeFileSync("/schema.json","test"));
      assert(existsSync("/provider"));
      assert.equal(existsSync("/tool"),process.argv[3]==="true");
      writeFileSync("/tmp/answer","private");
    `;
    const host = Object.fromEntries(
      ["pid", "mnt", "net", "user"].map((ns) => [
        ns,
        readlinkSync("/proc/self/ns/" + ns),
      ]),
    );
    execFileSync(
      process.argv[2] ?? "/usr/bin/bwrap",
      [
        ...args.slice(0, args.indexOf("--") + 1),
        "/bin/node",
        "--input-type=module",
        "-e",
        probe,
        JSON.stringify(host),
        dir,
        String(build),
      ],
      {
        timeout: 10000,
        env: { FAKE_TOKEN: "test" },
        stdio: ["ignore", "inherit", "inherit"],
      },
    );
  }
  console.log("Audit and builder isolation verified");
} finally {
  rmSync(dir, { recursive: true, force: true });
}
