import type { Check, Pull } from "../src/publisher.ts";
import { spec, type Project } from "../src/registry.ts";
// Tactus uploads the PR image under "image". The scheduled rescan has a
// different category and never runs on PRs. Only accept that exact warning.
export function rescanWarning(p: Pull, runs: Check[]) {
  const scans = runs.filter((r) => r.name === "grype");
  const images = runs.filter((r) => r.name === "image");
  const scan = scans[0],
    image = images[0],
    out = scan?.output;
  return (
    scans.length === 1 &&
    images.length === 1 &&
    image?.app.id === 15368 &&
    image.status === "completed" &&
    image.conclusion === "success" &&
    scan?.app.id === 57789 &&
    scan.status === "completed" &&
    scan.conclusion === "neutral" &&
    out?.title === "1 configuration not found" &&
    out.annotations_count === 0 &&
    out.text === null &&
    out.summary ===
      "**Warning**: Code scanning cannot determine the alerts introduced by this pull request, because 1 configuration present on `refs/heads/main` was not found:\n\n### Actions workflow (`image-rescan.yml`)\n\n* :question:&nbsp;&nbsp;`image-rescan`\n\n\n[View all branch alerts](/" +
        spec("tactus").repository +
        "/security/code-scanning?query=pr%3A" +
        p.number +
        "+tool%3Agrype+is%3Aopen)."
  );
}
export function ciExceptions(project: Project, p: Pull, runs: Check[]) {
  const advisory = project === "tactus" && rescanWarning(p, runs);
  const red = runs.filter(
    (r) =>
      r.conclusion !== "success" &&
      !(advisory && r.name === "grype") &&
      !(
        project === "tactus" &&
        r.name === "semgrep" &&
        r.conclusion === "skipped" &&
        r.app.id === 15368
      ),
  );
  return { advisory, red };
}
export function productSensitive(
  project: Project,
  p: string,
  created: boolean,
) {
  return (
    ((project === "cantori-attendance" || project === "monday-to-azure") &&
      serviceFile(p)) ||
    (project === "tactus" &&
      /^(?:packages\/(?:audience|db)\/|apps\/api\/src\/|packages\/commands\/src\/people\/go-live-gates\.ts|docs\/(?:technical-design\.md|product-requirements\.md|decisions\/))/i.test(
        p,
      )) ||
    (project === "honest-onions" &&
      (/^(?:fixtures\/|docs\/|packages\/reference-data\/|packages\/recipe-schema\/src\/(?:canonical|schema)\.ts|(?:.*\/)?(?:LICENSE|THIRD_PARTY\.md)$)/i.test(
        p,
      ) ||
        (!created && /^(?:apps|packages)\/[^/]+\/test\//i.test(p))))
  );
}

export function elevatedPaths(paths: string[]) {
  return paths.some(
    (p) =>
      /^(?:infra\/|apps\/api\/src|compose\.ya?ml)/.test(p) ||
      p.startsWith("packages/audience/") ||
      serviceFile(p),
  );
}
function serviceFile(p: string) {
  return /^(?:msgraph_fns|function_app|monday_fns|fake_cloud|setup_webhooks)\.py$/i.test(
    p,
  );
}
