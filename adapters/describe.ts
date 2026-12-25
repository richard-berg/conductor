import { spec, isolatedEngine } from "../src/registry.ts";
import { suite } from "./execution.ts";
const project = process.argv[2] ?? "";
const p = spec(project);
console.log(
  JSON.stringify({
    adapter: p.adapter,
    branch: p.branch,
    engine: isolatedEngine(project),
    command: suite(p),
  }),
);
