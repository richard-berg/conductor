// Trusted Linux bootstrap helper. Only SQLite's private copy may recover,
// rebuild the WAL index or checkpoint. Never supply a source SHM to SQLite.
import {
  closeSync,
  constants,
  copyFileSync,
  lstatSync,
  openSync,
  readSync,
} from "node:fs";
import { DatabaseSync } from "node:sqlite";
import { isDeepStrictEqual } from "node:util";

function stamp(path: string, required = false) {
  const stat = required
    ? lstatSync(path, { bigint: true })
    : lstatSync(path, { bigint: true, throwIfNoEntry: false });
  if (!stat) return;
  if (!stat.isFile() || stat.nlink !== 1n) throw Error("Unsafe queue file");
  const { dev, ino, size, ctimeNs, mtimeNs } = stat;
  return { dev, ino, size, ctimeNs, mtimeNs };
}

// Metadata only. The caller may itself hold SQLite locks.
export function queueFiles(file: string) {
  const main = stamp(file, true);
  if (!main || main.size < 512n)
    throw Error("Empty or truncated installation queue");
  const wal = stamp(file + "-wal");
  const shm = stamp(file + "-shm");
  if (stamp(file + "-journal") || (!wal && shm))
    throw Error("Ambiguous queue journal or WAL");
  return { main, wal, shm };
}

function read(fd: number, offset: number, size: number) {
  const bytes = Buffer.alloc(size);
  if (readSync(fd, bytes, 0, size, offset) !== size)
    throw Error("Incomplete WAL data");
  return bytes;
}

// SQLite walformat.html §2.1. Compare the committed state in the two
// 48-byte index headers (page size, frame count, database size, checksum
// and salts), excluding the change counter and its dependent checksum.
function indexState(path: string) {
  const fd = openSync(path, "r");
  try {
    const headers = read(fd, 0, 96);
    if (
      !headers.subarray(0, 48).equals(headers.subarray(48)) ||
      headers[12] !== 1
    )
      throw Error("Ambiguous WAL index");
    // A truncating checkpoint resets mxFrame but retains prior metadata.
    return headers.readUInt32LE(16) === 0
      ? headers.subarray(16, 20)
      : headers.subarray(12, 40);
  } finally {
    closeSync(fd);
  }
}

function capture(file: string, copy: string) {
  const before = queueFiles(file);
  const index = before.shm && indexState(file + "-shm");
  copyFileSync(file, copy, constants.COPYFILE_EXCL);
  if (before.wal)
    copyFileSync(file + "-wal", copy + "-wal", constants.COPYFILE_EXCL);
  if (
    !isDeepStrictEqual(before, queueFiles(file)) ||
    (index && !index.equals(indexState(file + "-shm")))
  )
    throw Error("Queue changed during capture");
  return { wal: before.wal, index };
}

// SQLite fileformat2.html §4.2 excludes salts from frame checksums.
// If the first old frame continues the current checksum chain, a damaged
// salt could have hidden a commit even if it matches the previous salt.
function continues(previous: Buffer, frame: Buffer, little: boolean) {
  let a = previous.readUInt32BE(16);
  let b = previous.readUInt32BE(20);
  const word = (i: number) =>
    little ? frame.readUInt32LE(i) : frame.readUInt32BE(i);
  for (let i = 0; i < frame.length; i += 8) {
    if (i === 8 || i === 16) continue;
    a = (a + word(i) + b) >>> 0;
    b = (b + word(i + 4) + a) >>> 0;
  }
  return a === frame.readUInt32BE(16) && b === frame.readUInt32BE(20);
}

function expectedFrames(path: string, size: number) {
  if (!size) return 0;
  const fd = openSync(path, "r");
  try {
    const header = read(fd, 0, 32);
    const page = header.readUInt32BE(8);
    const stride = 24 + page;
    if (
      page < 512 ||
      page > 65536 ||
      (page & (page - 1)) ||
      size <= 32 ||
      (size - 32) % stride
    )
      throw Error("Invalid WAL length");
    const sequence = header.readUInt32BE(12);
    const salt = header.readUInt32BE(16);
    let random = header.readUInt32BE(20);
    let age = 0;
    let current = 0;
    let previous;
    for (let i = 32; i < size; i += stride) {
      const frame = read(fd, i, 24);
      // On restart SQLite increments salt-1 and replaces salt-2. Reuse
      // can leave several successively older runs beyond the current tip.
      const distance = (salt - frame.readUInt32BE(8)) >>> 0;
      const nonce = frame.readUInt32BE(12);
      if (distance !== age) {
        if (
          !previous?.readUInt32BE(4) ||
          distance < age ||
          distance > sequence ||
          nonce === random ||
          nonce === header.readUInt32BE(20) ||
          (!age && continues(previous, read(fd, i, stride), header[3] === 0x82))
        )
          throw Error("Ambiguous WAL generation");
        age = distance;
        random = nonce;
      } else if (nonce !== random) throw Error("Damaged WAL salt");
      if (!age) current++;
      previous = frame;
    }
    if (!previous?.readUInt32BE(4)) throw Error("Incomplete WAL transaction");
    return current;
  } finally {
    closeSync(fd);
  }
}

function recover(file: string, copy: string) {
  const { wal, index } = capture(file, copy);
  if (!wal) return;
  const expected = expectedFrames(copy + "-wal", Number(wal.size));
  const db = new DatabaseSync(copy);
  try {
    db.exec("PRAGMA trusted_schema=OFF; PRAGMA query_only=ON");
    // Recovery stops silently at the first bad frame, even if a later
    // frame commits. Require the entire current generation to be applied.
    const result = db.prepare("PRAGMA wal_checkpoint(PASSIVE)").get();
    if (
      result?.busy !== 0 ||
      result.log !== expected ||
      result.checkpointed !== expected ||
      (index && !index.equals(indexState(copy + "-shm")))
    )
      throw Error("Incomplete WAL recovery");
  } finally {
    db.close();
  }
}

if (import.meta.main) recover(process.argv[2]!, process.argv[3]!);
