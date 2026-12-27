import { lstatSync } from "node:fs";

// Release validation must check the same file as the writer without loading
// host configuration or requiring the staged version to be selected.
export function validQueueFile(path: string, { allowMissing = false } = {}) {
  const entry = lstatSync(path, { throwIfNoEntry: false });
  return entry ? entry.isFile() && entry.nlink === 1 : allowMissing;
}
