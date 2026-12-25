import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { runInNewContext } from "node:vm";

const script = readFileSync(
  new URL("../src/github-links.js", import.meta.url),
  "utf8",
);
function render(text: string, repo?: string) {
  const parts: {
    href: string;
    textContent: string;
    target: string;
    rel: string;
  }[] = [];
  const document = {
    createElement(tag: string) {
      assert.equal(tag, "a");
      return {};
    },
    createDocumentFragment() {
      return {
        append(value: unknown) {
          if (typeof value !== "string")
            parts.push(value as (typeof parts)[number]);
        },
      };
    },
  };
  runInNewContext(script + "\ngithub.text(repo,text);", {
    document,
    repo,
    text,
  });
  for (const a of parts) {
    assert.equal(a.target, "_blank");
    assert.match(a.rel, /noreferrer/);
  }
  return parts.map((a) => a.href);
}
test("board intake, decision text, qualified issues and full URLs link to the right repository", () => {
  assert.deepEqual(
    render(
      "Intake #79 · Review PR #596, see other/project#52 and https://github.com/team/tool/pull/31.",
      "richard-berg/honest-onions",
    ),
    [
      "https://github.com/richard-berg/honest-onions/issues/79",
      "https://github.com/richard-berg/honest-onions/pull/596",
      "https://github.com/other/project/issues/52",
      "https://github.com/team/tool/pull/31",
    ],
  );
  assert.deepEqual(render("Pull request #17 and Issue #18", "org/repo"), [
    "https://github.com/org/repo/pull/17",
    "https://github.com/org/repo/issues/18",
  ]);
});
test("unknown projects and untrusted content never create external destinations", () => {
  assert.deepEqual(
    render("No context #14. https://github.com.evil.test/project/pull/9"),
    [],
  );
  assert.deepEqual(render("PR #17", "https://not-github.example/"), []);
  assert.deepEqual(
    render("<img src=x onerror=alert(1)> javascript:alert(1) #18", "org/repo"),
    ["https://github.com/org/repo/issues/18"],
  );
});
