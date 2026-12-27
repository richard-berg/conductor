// Pin the Actions workflow and repository independently of PR check contexts.
export const identities: Record<string, [number, number]> = {
  "beancount-household": [1510616676, 467316706],
  "cantori-attendance": [699453300, 466621676],
  conductor: [1511736007, 469590479],
  "honest-onions": [1414638260, 433243141],
  "monday-to-azure": [681437098, 466621631],
  tactus: [1413816771, 381683338],
};

// Account IDs and names are pinned independently of local App settings.
// A project has exactly one active slug, selected by its reviewed registration.
export const owner = "richard-berg";
const destinations = new Map<string, { login: string; id: number }>([
  ["honest-onions", { login: "honest-onions", id: 374111023 }],
  ["tactus", { login: "tactus-project", id: 374112408 }],
]);
export function accountFor(project: string, repository: string) {
  if (repository === owner + "/" + project)
    return { login: owner, id: 23229242 };
  const org = destinations.get(project);
  if (org && repository === org.login + "/" + project) return org;
}
