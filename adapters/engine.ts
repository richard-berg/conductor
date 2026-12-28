import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { join } from "node:path";

export const fixtures = {
  postgres: "packages/test-db/src/global-setup.ts",
  garage: "packages/object-store/src/fixtures/garage.ts",
};

export function enginePins(
  read = (name: string) =>
    readFileSync(
      join(import.meta.dirname, "../validation/engine", name),
      "utf8",
    ),
) {
  function pin(name: string) {
    const value = read(name + ".sha256").replace(/\r?\n$/, "");
    if (!/^[a-f0-9]{64}$/.test(value)) throw Error("Invalid " + name + " pin");
    return value;
  }
  const postgres = pin("postgres");
  const garage = pin("garage");
  const key = createHash("sha256")
    .update(postgres + ":" + garage)
    .digest("hex");
  return {
    postgres,
    garage,
    tag: "conductor-engine:pg-garage-stream-" + key,
    postgresRef: "postgres:17-alpine@sha256:" + postgres,
    garageRef: "dxflrs/garage:v2.6.0@sha256:" + garage,
  };
}

// Consume whole strings before looking for another comment opener. A URL
// or escaped quote in an unrelated literal must not hide the rest of a line.
function imageRefs(source: string) {
  const refs: string[] = [];
  const image =
    /^(?:(?:[a-z0-9.-]+(?::\d+)?\/)?(?:library\/)?postgres|(?:[a-z0-9.-]+(?::\d+)?\/)?dxflrs\/garage)(?:[:@]|$)/i;
  // Template expressions contain code, including other quoted literals.
  const expressions: number[] = [];
  let depth = 0;
  for (let i = 0; i < source.length; ) {
    if (source.startsWith("//", i)) {
      while (i < source.length && !/[\r\n\u2028\u2029]/.test(source[i]!)) i++;
    } else if (source.startsWith("/*", i)) {
      const end = source.indexOf("*/", i + 2);
      if (end < 0) return;
      i = end + 2;
    } else {
      let quote = source[i++];
      // The fixture sources use a literal phrase test and a fixed-width
      // character class. Neither form can contain a quote, escape, nested
      // slash or comment boundary. Anything more complex needs review.
      if (quote === "/") {
        const simple = /^(?:[a-zA-Z0-9 _-]+|\^\[[a-zA-Z0-9-]+\]\{\d+\}\$)\/i?(?=\.test\(|\))/.exec(
          source.slice(i),
        );
        if (!simple) return;
        i += simple[0].length;
        continue;
      }
      if (quote === "{") depth++;
      const continuation = quote === "}" && expressions.at(-1) === depth;
      if (quote === "}") {
        if (continuation) {
          expressions.pop();
          quote = "`";
        }
        depth--;
      }
      if (quote !== "'" && quote !== '"' && quote !== "`") continue;
      const start = i;
      while (i < source.length && source[i] !== quote) {
        if (quote === "`" && source.startsWith("${", i)) break;
        if (source[i] === "\\") i++;
        i++;
      }
      if (i >= source.length) return;
      const value = source.slice(start, i);
      if (continuation && image.test(value)) return;
      if (source[i] === "$") {
        if (image.test(value)) return;
        expressions.push(++depth);
        i += 2;
      } else {
        // The database fixture overrides the executable in the pinned
        // container. Only the first literal argv entry in withCommand
        // names the executable. A bare container reference needs review.
        const executable =
          value === "postgres" &&
          !continuation &&
          /\.withCommand\(\[\s*$/.test(source.slice(0, start - 1)) &&
          /^\s*,/.test(source.slice(i + 1));
        if (!executable && image.test(value)) refs.push(value);
        i++;
      }
    }
  }
  if (!expressions.length) return refs;
}

// Review the exact quoted image literals without evaluating project code.
export function fixtureError(
  tree: string,
  read: (path: string) => string,
  pins = enginePins(),
) {
  const entries = tree.split("\0");
  for (const [name, path, ref] of [
    ["PostgreSQL", fixtures.postgres, pins.postgresRef],
    ["Garage", fixtures.garage, pins.garageRef],
  ] as const) {
    const entry = entries.find((line) => line.endsWith("\t" + path));
    if (!entry || !/^100(?:644|755) blob [a-f0-9]{40}\t/.test(entry))
      return "needs " + name + " pin review";
    const refs = imageRefs(read(path));
    if (refs?.length !== 1 || refs[0] !== ref)
      return "needs " + name + " pin review";
  }
}

// PowerShell build and launch use the same tag and references as intake.
if (import.meta.main) {
  const pins = enginePins();
  if (process.argv.length > 2) {
    const [repo, base] = process.argv.slice(2);
    if (!repo || !base || !/^[a-f0-9]{40}$/.test(base))
      throw Error("Expected a repository and reviewed commit");
    const git = (...args: string[]) =>
      execFileSync("git", ["--git-dir=" + repo, ...args], {
        encoding: "utf8",
        windowsHide: true,
      });
    const error = fixtureError(
      git("ls-tree", "-rz", base, "--", ...Object.values(fixtures)),
      (path) => git("show", base + ":" + path),
      pins,
    );
    if (error) throw Error(error);
  }
  console.log(JSON.stringify(pins));
}
