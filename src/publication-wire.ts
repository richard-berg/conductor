// Bounded, single-line messages on a private local socket.
import type { Readable } from "node:stream";
export async function* messages(input: Readable) {
  input.setEncoding("utf8");
  let line = "";
  for await (const chunk of input) {
    line += chunk;
    if (line.length > 4100000) throw Error("Oversize publisher message");
    let i;
    while ((i = line.indexOf("\n")) !== -1) {
      yield line.slice(0, i);
      line = line.slice(i + 1);
    }
  }
}
