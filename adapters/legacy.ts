// Existing image approvals and historical fixed-path jobs are not templates
// for new projects. Do not let new registrations inherit their exceptions.
export function legacyProfile(
  project: string,
  profile: string,
  verification: string,
) {
  switch (project) {
    case "honest-onions":
      return profile === "engines" && verification === "workspace-all";
    case "tactus":
      return profile === "synthetic" && verification === "workspace-changed";
    case "cantori-attendance":
    case "monday-to-azure":
      return profile === "python" && verification === "unittest";
    default:
      return false;
  }
}
export function historicalSource(profile: string | undefined, path: string) {
  switch (profile) {
    case "engines":
      return /^packages\/engines\/src\/(?:(core|render|scale|schedule)\/[a-z][a-z-]*|lint\/index)\.ts$|^apps\/api\/src\/routes\/cooks\.ts$/.test(
        path,
      );
    case "synthetic":
      return /^packages\/synthetic\/src\/(random|validate|generate|shape|calendar|stages\/rsvps)\.ts$/.test(
        path,
      );
    case "python":
      return /^\w+\.py$/.test(path);
    default:
      return false;
  }
}
