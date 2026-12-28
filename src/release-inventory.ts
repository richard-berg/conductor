import { createHash } from "node:crypto";
import { lstatSync, readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";

export function inventory(folder: string, expectedDigest?: string) {
  if (!lstatSync(folder).isDirectory()) throw Error("Unsafe release directory");
  const paths = new Set<string>();
  function walk(dir: string) {
    for (const file of readdirSync(join(folder, dir))) {
      const name = join(dir, file);
      const stat = lstatSync(join(folder, name));
      if (stat.isDirectory()) walk(name);
      else if (!stat.isFile() || stat.nlink !== 1)
        throw Error("Unsafe release file");
      else if (name !== "inventory.json") paths.add(name);
    }
  }
  walk("");
  const bytes = readFileSync(join(folder, "inventory.json"));
  if (
    expectedDigest !== undefined &&
    createHash("sha256").update(bytes).digest("hex").toUpperCase() !==
      expectedDigest
  )
    throw Error("Inventory differs from selection");
  const files: Record<string, string> = JSON.parse(bytes.toString("utf8"));
  const verified = new Map<string, Buffer>();
  for (const [name, hash] of Object.entries(files)) {
    if (
      !paths.delete(name) ||
      name
        .split(/[\\/]/)
        .some(
          (part) =>
            !part || part === "." || part === ".." || part.includes(":"),
        )
    )
      throw Error("Invalid release path");
    const bytes = readFileSync(join(folder, name));
    if (
      createHash("sha256").update(bytes).digest("hex") !==
      String(hash).toLowerCase()
    )
      throw Error("Release checksum mismatch");
    verified.set(name, bytes);
  }
  if (paths.size) throw Error("Unlisted release file");
  return verified;
}
