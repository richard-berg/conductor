import {
  createHmac,
  randomBytes,
  randomUUID,
  timingSafeEqual,
} from "node:crypto";
import { existsSync, lstatSync, readFileSync, realpathSync } from "node:fs";
import type { IncomingHttpHeaders } from "node:http";
import { basename, dirname, join, resolve } from "node:path";
import {
  Worker,
  isMainThread,
  parentPort,
  workerData,
} from "node:worker_threads";
import { snapshots } from "./candidates.ts";
import { enabled } from "./delivery.ts";
import { root, data, stopFile } from "./host.ts";
import { operator, publisherApp } from "./identity.ts";
import { detail, openPulls, trustedTip } from "./intake.ts";
import { cutoff } from "./policy.ts";
import { digest, github, guards, type Endpoint } from "./publisher.ts";
import { spec } from "./registry.ts";
import { Queue } from "./state.ts";
import { targetFor } from "./watch-main.ts";
import { admitWriter, installed, selectedRelease } from "./writer.ts";
import {
  advanceProtected,
  gates,
  protectedOffer,
  protectedReceipt,
  type Cutover,
  type ManualHost,
  type Permission,
} from "./protected-integration.ts";

const project = "conductor";
const target = targetFor(project)!;
const hex = /^[a-f0-9]{64}$/;
const uuid = /^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/;
const actions = ["ready", "confirm-ready", "operator-squash", "confirm-squash"];
const prefix = "/api/v1/protected/";
const fail = () => {
  throw Error("Protected control unavailable");
};
function exact(value: unknown, fields: readonly string[]) {
  if (
    !value ||
    typeof value !== "object" ||
    Array.isArray(value) ||
    Object.keys(value).length !== fields.length ||
    fields.some((k) => !Object.hasOwn(value, k))
  )
    fail();
}
function parse(raw: string) {
  const value = JSON.parse(raw);
  // Canonical single-line JSON also rejects duplicate member names.
  if (raw.trim() !== JSON.stringify(value)) fail();
  return value;
}
export function qualification(
  raw: string,
  version: string,
  commit: string,
  evidence: (gate: string) => string,
  now = Date.now(),
) {
  const value = parse(raw);
  exact(value, ["protocol", "purpose", "version", "operatorKey", "policy"]);
  const p = value.policy as Cutover;
  exact(p, [
    "operator",
    "repository",
    "branch",
    "release",
    "mode",
    "automaticApproval",
    "expires",
    "evidence",
  ]);
  exact(p.evidence, gates);
  if (
    value.protocol !== 1 ||
    value.purpose !== "manual-protected-handoffs" ||
    !version ||
    value.version !== version ||
    typeof value.operatorKey !== "string" ||
    !hex.test(value.operatorKey) ||
    /^0+$/.test(value.operatorKey) ||
    !/^[a-f0-9]{40}$/.test(commit) ||
    p.release !== commit ||
    p.operator !== operator ||
    p.repository !== target.repositoryId ||
    p.branch !== target.branch ||
    p.mode !== "managed" ||
    p.automaticApproval !== false ||
    !Number.isSafeInteger(p.expires) ||
    p.expires <= now
  )
    fail();
  for (const gate of gates) {
    const key = p.evidence[gate];
    if (typeof key !== "string" || !hex.test(key)) fail();
    const bytes = evidence(gate);
    if (digest(bytes) !== key) fail();
    const proof = parse(bytes);
    exact(proof, [
      "gate",
      "operator",
      "repository",
      "release",
      "passed",
      "record",
    ]);
    if (
      proof.gate !== gate ||
      proof.operator !== operator ||
      proof.repository !== p.repository ||
      proof.release !== commit ||
      proof.passed !== true ||
      typeof proof.record !== "string" ||
      !proof.record.trim() ||
      proof.record.length > 32768
    )
      fail();
  }
  return { policy: p, key: String(value.operatorKey), version };
}

type Identity = { version: string; commit: string };
function installedQualification(identity: Identity) {
  if (
    !installed ||
    selectedRelease() !== identity.version ||
    !identity.version ||
    basename(dirname(root)) !== "releases" ||
    basename(root) !== identity.version
  )
    return fail();
  const manifest = JSON.parse(readFileSync(join(root, "release.json"), "utf8"));
  if (
    manifest.version !== identity.version ||
    manifest.source?.dirty !== false ||
    manifest.source.commit !== identity.commit
  )
    return fail();
  const home = dirname(dirname(root));
  const folder = join(home, "protected-operator");
  if (
    !lstatSync(folder).isDirectory() ||
    realpathSync(folder) !== join(realpathSync(home), "protected-operator") ||
    resolve(realpathSync(root)) !==
      join(realpathSync(home), "releases", identity.version)
  )
    return fail();
  const read = (name: string) => {
    const path = join(folder, name);
    const file = lstatSync(path);
    if (
      !file.isFile() ||
      file.nlink !== 1 ||
      file.size > 65536 ||
      realpathSync(path) !== join(realpathSync(folder), name)
    )
      return fail();
    const bytes = readFileSync(path);
    if (!Buffer.from(bytes.toString()).equals(bytes)) return fail();
    return bytes.toString();
  };
  return qualification(
    read("qualification.json"),
    identity.version,
    identity.commit,
    (gate) => read(gate + ".json"),
  );
}

const mac = (key: string, text: string) =>
  createHmac("sha256", Buffer.from(key, "hex")).update(text).digest("hex");
function equal(a: string, b: string) {
  return (
    hex.test(a) &&
    hex.test(b) &&
    timingSafeEqual(Buffer.from(a, "hex"), Buffer.from(b, "hex"))
  );
}
export type ProtectedInput = {
  method: string;
  path: string;
  nonce: string;
  source: "dashboard" | "cli";
  selection: string;
  proof: string;
};
export function authenticate(input: ProtectedInput, key: string) {
  const { method, path, nonce, source, selection, proof } = input;
  if (
    !hex.test(key) ||
    !/^[a-f0-9]{48}$/.test(nonce) ||
    !["cli", "dashboard"].includes(source) ||
    !["GET", "POST"].includes(method) ||
    (method === "GET" && selection !== "") ||
    (method === "POST" && !selection) ||
    !equal(proof, mac(key, [nonce, method, path, source, selection].join("\n")))
  )
    fail();
}
const receiptView = (
  value: NonNullable<ReturnType<typeof protectedReceipt>>,
) => {
  const { ticket: _ticket, ...receipt } = value;
  return { protocol: 1, receipt, historical: true, releaseAuthorized: false };
};

// One worker per scheduler. Bit 0 reserves the decision transaction and
// bit 1 closes admission. A drain waits only for an already admitted commit.
export function protectedFence(
  state = new Int32Array(new SharedArrayBuffer(4)),
) {
  // Only the parent calls leave(), after the worker has exited. Wake its
  // handoff even if the scheduler's dispatch interval has already stopped.
  const drained = Promise.withResolvers<void>();
  return {
    state,
    drained: drained.promise,
    stop() {
      Atomics.or(state, 0, 2);
      if (this.draining) drained.resolve();
    },
    get stopping() {
      return (Atomics.load(state, 0) & 2) !== 0;
    },
    get draining() {
      return Atomics.load(state, 0) === 2;
    },
    enter() {
      if (Atomics.compareExchange(state, 0, 0, 1) !== 0) fail();
    },
    leave() {
      Atomics.and(state, 0, ~1);
      if (this.draining) drained.resolve();
    },
  };
}

// The request contains a selection only. All policy, actor, candidate and CI
// data come from the installed supervisor. The seal is process-private.
export function protectedRequest(
  q: Queue,
  host: ManualHost,
  input: ProtectedInput,
  session: {
    key: string;
    seal: string;
    version: string;
    fence?: ReturnType<typeof protectedFence>;
  },
) {
  authenticate(input, session.key);
  const { path, source, method, selection } = input;
  const policy = host.cutover();
  if (
    !policy ||
    session.fence?.stopping ||
    !hex.test(session.seal) ||
    !path.startsWith(prefix)
  )
    return fail();
  const selector = path.slice(prefix.length);
  if (selector.startsWith("receipt/")) {
    const id = selector.slice(8);
    if (method !== "GET" || !uuid.test(id)) return fail();
    const receipt = protectedReceipt(q, id);
    if (!receipt) return fail();
    return receiptView(receipt);
  }
  const match = /^([a-z0-9-]+\/conductor)\/pull\/([1-9]\d{0,8})$/.exec(
    selector,
  );
  if (!match || match[1] !== spec(project).repository) return fail();
  const pr = Number(match[2]);
  const rows = q.db
    .prepare("SELECT job FROM deliveries WHERE project=? AND pr=?")
    .all(project, pr);
  if (rows.length !== 1) return fail();
  const job = String(rows[0]!.job);
  const sign = (payload: string) =>
    mac(
      session.seal,
      JSON.stringify([session.version, path, source, job, payload]),
    );
  if (method === "GET") {
    const offer = protectedOffer(q, job, host);
    if (offer.pr !== pr || offer.job !== job) return fail();
    const id = randomUUID();
    const expires = Math.min(policy.expires, Date.now() + 300000);
    if (expires <= Date.now()) return fail();
    const payload = [id, offer.action, offer.version, expires].join(".");
    return {
      protocol: 1,
      release: session.version,
      commit: policy.release,
      id,
      expires,
      offer,
      selection: payload + "." + sign(payload),
      releaseAuthorized: false,
    };
  }
  const [id, action, version, expiry, signature, ...extra] =
    selection.split(".");
  if (
    !id ||
    !uuid.test(id) ||
    !action ||
    !actions.includes(action) ||
    !version ||
    !hex.test(version) ||
    !expiry ||
    !/^\d{13}$/.test(expiry) ||
    !signature ||
    !hex.test(signature) ||
    extra.length
  )
    return fail();
  const ticket = digest(selection);
  const previous = protectedReceipt(q, id);
  if (previous) {
    if (
      previous.ticket !== ticket ||
      previous.source !== source ||
      previous.pr !== pr ||
      previous.job !== job ||
      previous.version !== version ||
      previous.action !== action
    )
      return fail();
    return receiptView(previous);
  }
  const expires = Number(expiry);
  if (
    !equal(signature, sign([id, action, version, expiry].join("."))) ||
    expires <= Date.now() ||
    expires > policy.expires ||
    expires > Date.now() + 300000
  )
    return fail();
  const decision: Permission = {
    id,
    actor: operator,
    source,
    action: action as Permission["action"],
    version,
    expires,
    ticket,
  };
  const result = advanceProtected(q, job, {
    ...host,
    current: (targetJob, operation) => {
      if (
        targetJob !== job ||
        operation !== action ||
        expires <= Date.now() ||
        session.fence?.stopping ||
        !host.cutover()
      )
        return;
      // The second lookup runs in the same SQLite transaction as the
      // receipt and transition. The parent releases this fence on worker exit.
      if (q.db.isTransaction) session.fence?.enter();
      return decision;
    },
  });
  const saved = protectedReceipt(q, id);
  if (!saved) return fail();
  return { ...receiptView(saved), historical: false, result };
}

type Work = {
  kind: "protected-operator-v1";
  identity: Identity;
  input: ProtectedInput;
  seal: string;
  deadline: number;
  fence: Int32Array<SharedArrayBuffer>;
};
function execute(work: Work) {
  const fence = protectedFence(work.fence);
  if (fence.stopping) return fail();
  const qualified = installedQualification(work.identity);
  authenticate(work.input, qualified.key);
  const queue = new Queue(admitWriter(join(data, "conductor.sqlite")));
  try {
    const current = () => {
      if (
        fence.stopping ||
        Date.now() >= work.deadline ||
        Date.now() >= cutoff ||
        existsSync(stopFile) ||
        !enabled() ||
        queue.paused(project)
      )
        return;
      const live = installedQualification(work.identity);
      if (
        live.key === qualified.key &&
        JSON.stringify(live.policy) === JSON.stringify(qualified.policy)
      )
        return live.policy;
    };
    const transport = github(project, () => !!current());
    const api: Endpoint = <T>(
      path: string,
      method = "GET",
      body?: unknown,
    ): T => {
      if (
        method !== "GET" ||
        body !== undefined ||
        path === "graphql" ||
        path.startsWith("/") ||
        (path.includes("..") && !path.startsWith("compare/"))
      )
        return fail();
      return transport<T>(path, "GET");
    };
    api.prepareWrite = () => {
      if (!transport.prepareWrite) return fail();
      transport.prepareWrite();
    };
    const host: ManualHost = {
      api,
      cutover: current,
      current: () => undefined,
      readiness: "operator",
      publisherApp,
      guards,
      detail,
      openPulls,
      trustedTip,
      inspect: (t) =>
        snapshots(t, false, join(data, "repos", project + ".git")).inspect(),
    };
    return protectedRequest(queue, host, work.input, {
      ...qualified,
      seal: work.seal,
      fence,
    });
  } finally {
    queue.db.close();
  }
}
if (!isMainThread && workerData?.kind === "protected-operator-v1") {
  try {
    parentPort!.postMessage(execute(workerData as Work));
  } catch {
    parentPort!.postMessage(null);
  }
}

export type ProtectedHandler = (
  method: string,
  path: string,
  headers: IncomingHttpHeaders,
  nonce: string,
) => Promise<unknown>;
// Keep synchronous GitHub reads off the scheduler and dashboard event loop.
// Only one bounded, operator-initiated request can be in flight per process.
export function installedControl(
  active: () => string | undefined,
  fence = protectedFence(),
): ProtectedHandler {
  const seal = randomBytes(32).toString("hex");
  const manifest = JSON.parse(readFileSync(join(root, "release.json"), "utf8"));
  const identity = {
    version: String(manifest.version),
    commit: String(manifest.source?.commit),
  };
  let busy = false;
  return async (method, path, headers, nonce) => {
    const source = headers["x-source"],
      proof = headers["x-operator-proof"],
      selection = headers["x-selection"] ?? "";
    if (
      busy ||
      fence.stopping ||
      active() !== identity.version ||
      headers["x-protocol"] !== "1" ||
      (source !== "dashboard" && source !== "cli") ||
      typeof proof !== "string" ||
      typeof selection !== "string" ||
      selection.length > 256 ||
      path.length > 180
    )
      return fail();
    const input = {
      method,
      path,
      nonce,
      source,
      proof,
      selection,
    } satisfies ProtectedInput;
    authenticate(input, installedQualification(identity).key);
    const work: Work = {
      kind: "protected-operator-v1",
      identity,
      input,
      seal,
      deadline: Date.now() + 120000,
      fence: fence.state,
    };
    busy = true;
    try {
      const result = await new Promise<unknown>((resolve, reject) => {
        const worker = new Worker(
          new URL("./protected-control.ts", import.meta.url),
          { workerData: work },
        );
        const timer = setTimeout(() => {
          void worker.terminate();
        }, 125000);
        let answer: unknown;
        worker.once("message", (value) => {
          answer = value;
        });
        worker.once("error", () => {
          answer = undefined;
        });
        worker.once("exit", (code) => {
          clearTimeout(timer);
          if (code === 0 && answer) resolve(answer);
          else reject(Error("Protected observation unavailable"));
        });
      });
      if (active() !== identity.version) return fail();
      return result;
    } finally {
      fence.leave();
      busy = false;
    }
  };
}
