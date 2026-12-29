// Run in a short-lived child so neither the command line nor gh receives the App JWT.
import { readFileSync } from "node:fs";
const { path, jwt, body, reader } = JSON.parse(readFileSync(0, "utf8"));
if (reader !== undefined) {
  if (
    jwt !== undefined ||
    body !== undefined ||
    !reader ||
    !/^repos\/richard-berg\/conductor\/(?:commits\/main|actions\/workflows\/\d+\/runs\?event=push&head_sha=[a-f0-9]{40}&per_page=100|actions\/runs\/\d+\/attempts\/\d+\/jobs\?per_page=100)$/.test(
      path,
    )
  )
    throw Error("Invalid release read");
} else if (!jwt || !/^app\/installations\/\d+(?:\/access_tokens)?$/.test(path))
  throw Error("Invalid App request");
const result = await fetch("https://api.github.com/" + path, {
  method: body ? "POST" : "GET",
  redirect: "error",
  signal: AbortSignal.timeout(18000),
  headers: {
    "User-Agent": "Conductor",
    Authorization: "Bearer " + (reader ?? jwt),
    "Content-Type": "application/json",
  },
  body: JSON.stringify(body),
});
if (!result.ok) throw Error("App request failed");
process.stdout.write(await result.text());
