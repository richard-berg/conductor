// Run in a short-lived child so neither the command line nor gh receives the App JWT.
import { readFileSync } from "node:fs";
const { path, jwt, body } = JSON.parse(readFileSync(0, "utf8"));
if (!/^app\/installations\/\d+(?:\/access_tokens)?$/.test(path))
  throw Error("Invalid App request");
const result = await fetch("https://api.github.com/" + path, {
  method: body ? "POST" : "GET",
  redirect: "error",
  signal: AbortSignal.timeout(18000),
  headers: {
    "User-Agent": "Conductor",
    Authorization: "Bearer " + jwt,
    "Content-Type": "application/json",
  },
  body: JSON.stringify(body),
});
if (!result.ok) throw Error("App request failed");
process.stdout.write(await result.text());
