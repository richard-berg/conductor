// A project control client has no queue or GitHub access. The release that
// serves the preview also validates and applies the selected transition.
import { createInterface } from "node:readline/promises";

export async function chooseProjectControl(
  project: string,
  confirm: (prompt: string) => Promise<boolean>,
  send: typeof fetch = fetch,
) {
  if (!/^[a-z][a-z0-9-]*$/.test(project))
    throw Error("Expected a registered project");
  const origin = "http://127.0.0.1:43127";
  const read = async (path: string) => {
    const response = await send(origin + path, {
      redirect: "error",
      signal: AbortSignal.timeout(1500),
    });
    if (!response.ok) throw Error("Preview unavailable");
    return response;
  };
  let preview, token;
  try {
    const [page, state] = await Promise.all([
      read("/projects"),
      read("/project-control/" + project),
    ]);
    token = (await page.text()).match(/nonce="([a-f0-9]{48})"/)?.[1];
    preview = await state.json();
    if (
      !token ||
      preview.protocol !== 1 ||
      preview.project !== project ||
      !["pause", "resume"].includes(preview.action) ||
      !/^[0-9a-f]{64}$/.test(preview.id) ||
      !/^[0-9]{8}-[0-9]{6}-[0-9a-f]{8}$/.test(preview.release)
    )
      throw Error();
  } catch {
    throw Error(
      "No request sent. Check the selected release and project on the dashboard.",
    );
  }
  const { action, id, release } = preview;
  const url = origin + "/receipts/" + id;
  const effect =
    action === "pause"
      ? "Active turns may finish. Suspend new dispatch and delivery."
      : "Lift only this project's pause. Other restrictions remain.";
  if (
    !(await confirm(
      project +
        " · " +
        release +
        " · " +
        effect +
        "\n" +
        action +
        " this project? [y/N] ",
    ))
  )
    return "No request sent.";
  let response;
  try {
    response = await send(origin + "/" + action + "/" + project, {
      method: "POST",
      redirect: "error",
      signal: AbortSignal.timeout(1500),
      headers: { origin, "x-control": token, "x-request": id },
    });
    if (response.status === 403 || response.status === 409)
      return "Request refused. Refresh project status before acting.";
    if (!response.ok) throw Error();
    const result = await response.json();
    if (
      result.id !== id ||
      result.action !== action ||
      result.project !== project ||
      result.release !== release ||
      result.protocol !== 1
    )
      throw Error();
    return project + " · " + action + " recorded by " + release + " · " + url;
  } catch {
    throw Error(
      "Outcome unknown. Check the project and receipt before retrying. " + url,
    );
  }
}

if (import.meta.main) {
  if (!process.stdin.isTTY || process.argv.length !== 3)
    throw Error("Use an interactive terminal and one project name");
  const cli = createInterface({ input: process.stdin, output: process.stdout });
  try {
    console.log(
      await chooseProjectControl(process.argv[2]!, async (prompt) =>
        /^y(es)?$/i.test((await cli.question(prompt)).trim()),
      ),
    );
  } catch (error) {
    console.error(
      error instanceof Error ? error.message : "Project request failed",
    );
    process.exitCode = 1;
  } finally {
    cli.close();
  }
}
