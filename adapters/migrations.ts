// Only this existing metadata file may accompany new Tactus migrations.
const directory = "packages/db/migrations/";
export const journal = directory + "meta/_journal.json";
export const migrationFile = (path: string) =>
  path.toLowerCase().startsWith(directory);
export const migrationSQL = (path: string) =>
  migrationFile(path) && /\.sql$/i.test(path);

type Entry = {
  idx: number;
  version: string;
  when: number;
  tag: string;
  breakpoints: boolean;
};

function parseJournal(bytes: Buffer) {
  const raw = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(
    bytes,
  );
  const value = JSON.parse(raw);
  if (
    !value ||
    Object.keys(value).length !== 3 ||
    value.dialect !== "postgresql" ||
    typeof value.version !== "string" ||
    !/^[1-9]\d*$/.test(value.version) ||
    !Array.isArray(value.entries)
  )
    throw Error("Invalid Tactus migration journal");
  const entries: Entry[] = value.entries;
  for (const [index, entry] of entries.entries()) {
    if (
      !entry ||
      Object.keys(entry).length !== 5 ||
      entry.idx !== index ||
      typeof entry.version !== "string" ||
      !/^[1-9]\d*$/.test(entry.version) ||
      !Number.isSafeInteger(entry.when) ||
      entry.when <= (entries[index - 1]?.when ?? 0) ||
      typeof entry.breakpoints !== "boolean" ||
      typeof entry.tag !== "string" ||
      !entry.tag.startsWith(String(index).padStart(4, "0") + "_") ||
      !/^\d+_[a-zA-Z0-9][a-zA-Z0-9_-]*$/.test(entry.tag)
    )
      throw Error("Invalid Tactus migration journal entry " + index);
  }
  // The closed schema above has no whitespace in any string. Round-trip
  // tokens to reject duplicate (including escaped) keys and lossy numbers.
  if (JSON.stringify(value) !== raw.replace(/[ \t\r\n]/g, ""))
    throw Error("Ambiguous Tactus migration journal");
  return { version: value.version as string, entries };
}

export function checkJournalAppend(
  base: Buffer,
  proposed: Buffer,
  sql: string[],
) {
  const previous = parseJournal(base);
  const next = parseJournal(proposed);
  const count = previous.entries.length;
  if (
    previous.version !== next.version ||
    !sql.length ||
    next.entries.length !== count + sql.length ||
    JSON.stringify(previous.entries) !==
      JSON.stringify(next.entries.slice(0, count))
  )
    throw Error("Expected an append to the pinned Tactus migration journal");
  const additions = new Set(sql);
  for (const entry of next.entries.slice(count)) {
    if (
      entry.version !== previous.version ||
      !additions.delete(directory + entry.tag + ".sql")
    )
      throw Error("Tactus migration journal does not match new SQL files");
  }
}
