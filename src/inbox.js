"use strict";
const token = document.currentScript.nonce;
const $ = (id) => document.getElementById(id);
const categories = [
  "Current",
  "Needs my decision",
  "Agents working",
  "Engineering blocked",
  "Investigate",
  "History",
  "All",
];
let snapshot,
  category = "Current",
  page = 0,
  historyPage = 0,
  evidencePage = 0;

function node(tag, text = "", cls = "") {
  const el = document.createElement(tag);
  el.textContent = text;
  el.className = cls;
  return el;
}
function button(label, fn) {
  const el = node("button", label);
  el.onclick = fn;
  return el;
}
function paginate(rows, index, controls, move) {
  const size = 15;
  const current = Math.max(
    0,
    Math.min(index, Math.ceil(rows.length / size) - 1),
  );
  const start = current * size;
  const back = button("Previous", () => move(current - 1)),
    forward = button("Next", () => move(current + 1));
  back.disabled = !current;
  forward.disabled = start + size >= rows.length;
  controls.replaceChildren(
    node(
      "span",
      rows.length
        ? `${start + 1}–${Math.min(start + size, rows.length)} of ${rows.length}`
        : "No results",
    ),
    back,
    forward,
  );
  return { current, items: rows.slice(start, start + size) };
}
function time(at) {
  if (!at) return "Time unknown";
  const minutes = Math.floor((snapshot.now - at) / 60000);
  const age =
    minutes >= 1440
      ? Math.floor(minutes / 1440) + "d"
      : minutes >= 60
        ? Math.floor(minutes / 60) + "h"
        : Math.max(0, minutes) + "m";
  return age + " ago · " + new Date(at).toLocaleString();
}
async function mark(mode, id) {
  if (!Number.isSafeInteger(id) || id <= 0) return;
  if (
    mode === "ack-through" &&
    !window.confirm(
      "Mark every notice through " +
        id +
        " read across ALL projects, including hidden results? This cannot be undone. Work stays unchanged.",
    )
  )
    return;
  $("receipt").textContent = "Recording read status…";
  try {
    const res = await fetch("/api/v1/inbox/" + mode + "/" + id, {
      method: "POST",
      headers: { "x-control": token, "x-protocol": "1" },
      signal: AbortSignal.timeout(3000),
    });
    if (!res.ok) throw Error();
    const result = await res.json();
    if (
      result.protocol !== 1 ||
      result.mode !== mode ||
      result.id !== id ||
      !Number.isSafeInteger(result.marked)
    )
      throw Error();
    $("receipt").textContent =
      result.marked +
      " marked read · " +
      (mode === "ack" ? "Notice " + id : "All projects through " + id) +
      " · " +
      result.release;
    await refresh();
  } catch {
    $("receipt").textContent =
      "Read status unconfirmed. Refresh before retrying.";
  }
}
function historyEntry(h, r, li) {
  if (
    Number.isSafeInteger(h.pr) &&
    h.pr > 0 &&
    Object.hasOwn(snapshot.repositories, r.project)
  ) {
    const repo = snapshot.repositories[r.project];
    li.append(" · ", github.link(repo, "PR #" + h.pr, "pull", h.pr));
    if (typeof h.head === "string" && /^[a-f0-9]{40}$/.test(h.head))
      li.append(
        " · ",
        github.link(repo, h.head.slice(0, 10), "commit", h.head),
      );
  }
  if (h.finding)
    li.append(
      " ",
      github.finding(
        snapshot.repositories[r.project],
        h.pr,
        h.finding.kind,
        h.finding.id,
      ),
    );
  if (
    h.job &&
    snapshot.reports?.includes(h.job) &&
    /^[-a-z0-9]{1,80}$/.test(h.job)
  ) {
    const link = node("a", "Private run report");
    link.href = "/run-report/" + h.job;
    li.append(" ", link);
  }
  if (h.notice) {
    const link = node("a", "Notice " + h.notice);
    link.href = "#notice=" + h.notice;
    li.append(" · ", link);
    if (h.delivery) li.append(" · " + h.delivery);
    if (h.unread)
      li.append(
        " ",
        button("Mark " + h.notice + " read", () => mark("ack", h.notice)),
      );
    else li.append(" · Read or retired");
    li.append(
      " ",
      button("Mark all through " + h.notice + " read", () =>
        mark("ack-through", h.notice),
      ),
    );
  }
  return li;
}
function commandLine(command) {
  const line = node("p"),
    code = node("code", command);
  const copy = button("Copy command", async () => {
    try {
      await navigator.clipboard.writeText(command);
      copy.textContent = "Copied";
    } catch {
      copy.textContent = "Select the command to copy it";
    }
  });
  line.append(code, " ", copy);
  return line;
}

function commandPanel(r) {
  const panel = node("details");
  panel.append(node("summary", "CLI commands and action limits"));
  const repo =
    Object.hasOwn(snapshot.repositories, r.project) &&
    snapshot.repositories[r.project];
  const qualified =
    typeof repo === "string" &&
    /^[a-z0-9-]{1,39}\/[a-z][a-z0-9-]{0,35}$/.test(repo) &&
    repo.split("/")[1] === r.project;
  let linked = false;
  if (qualified) {
    for (const [kind, number] of [
      ["pull", r.pr],
      ["issues", r.issue],
    ]) {
      if (!Number.isSafeInteger(number) || number < 1 || number > 999999999)
        continue;
      const url = `https://github.com/${repo}/${kind}/${number}`;
      linked = true;
      panel.append(
        commandLine(
          `node src/main.ts inbox ${r.category === "History" ? "history" : "current"} --search ${url}`,
        ),
      );
      if (
        r.assignment &&
        !r.assignment.inspectOnly &&
        r.category !== "History" &&
        (kind === "pull" || r.assignment.issue === number)
      )
        panel.append(commandLine(`node src/main.ts assignment ${url}`));
    }
  }
  if (!linked)
    panel.append(
      node(
        "p",
        "URL commands unavailable. No supported registered issue or PR link is recorded.",
      ),
    );
  if (!r.assignment) {
    panel.append(
      node(
        "p",
        "Assignment actions unavailable. This source has no confirmed assignment. Inspect its evidence and next step.",
      ),
    );
  } else if (r.category === "History" || r.assignment.inspectOnly) {
    panel.append(
      node(
        "p",
        "Inspection only. Check the recorded outcome, reconciliation or diagnostic restriction before requesting further work.",
      ),
    );
  } else {
    if (linked && !r.pr && r.assignment.issue !== r.issue)
      panel.append(
        node(
          "p",
          "The displayed issue is a reference only. Open assignment controls for the recorded assignment.",
        ),
      );
    panel.append(
      node(
        "p",
        "Assignment opens a live preview. Check the assignment and revision before selecting an effect. Press Enter to leave without a request.",
      ),
    );
  }
  const labels = {
    edit: "Editing",
    verify: "Verification",
    review: "Independent review",
    extendBudget: "Extra repair allowance",
    publishIssue: "Issue publication",
    publishDraft: "Draft publication",
    ci: "CI",
    ready: "Readiness",
    merge: "Merge",
    external: "External changes",
    release: "Release",
    assessRecovery: "Recovery assessment",
  };
  for (const limit of r.assignment?.limits ?? []) {
    const line = node("p");
    line.append(
      node(
        "strong",
        (labels[limit.operation] ?? limit.operation) + " blocked · ",
      ),
      limit.reasons.join(" "),
    );
    panel.append(line);
  }
  return panel;
}

// Use the same authenticated, read-only preview as the assignment client.
// The queue never constructs an offer or submits an assignment request.
async function showOffers(r, box) {
  const release = snapshot.release;
  const unavailable =
    "Action preview unavailable or changed. Refresh the item and inspect assignment controls before acting.";
  box.textContent = "Checking assignment actions…";
  try {
    if (!/^[-a-z0-9]{1,80}$/.test(r.id) || !release) throw Error();
    const response = await fetch("/api/v1/assignments/" + r.id, {
      headers: { "x-control": token, "x-protocol": "1" },
      redirect: "error",
      signal: AbortSignal.timeout(3000),
    });
    if (!response.ok) throw Error();
    const view = await response.json();
    if (
      view.protocol !== 1 ||
      view.release !== release ||
      view.selector !== r.id ||
      !Array.isArray(view.choices) ||
      view.choices.length !== 1
    )
      throw Error();
    const choice = view.choices[0];
    if (
      choice.root !== r.id ||
      choice.decision?.revision !== r.assignment.revision ||
      !Array.isArray(choice.options)
    )
      throw Error();
    const requirements = {
      pause:
        "Pause requires an unfinished assignment outside diagnostic mode without an assignment pause.",
      resume:
        "Resume requires an assignment pause and a reconciled external state.",
      unfreeze:
        "Release GitHub hold requires a recorded operator pause for this PR head and no uncertain write. Independent holds remain.",
      cancel:
        "Cancel requires an unfinished assignment outside diagnostic mode.",
      changes:
        "Request changes requires edit permission, ordinary repair budget and an eligible build or complete candidate.",
      extra:
        "An extra repair requires an eligible held candidate below the ceiling with exhausted ordinary repairs and qualifying PR findings or a confirmed budget limit on an eligible private Conductor brief.",
      approve:
        "Readiness approval requires the owned draft, a passed review on this revision and no other readiness blockers. Approval can also release Stop for my review on these bytes.",
      retry:
        "PR recovery requires an eligible owned, held PR with no unresolved findings or inspection stop.",
      inspect:
        "Release of the inspection stop requires that stop on a complete reviewed candidate with no outstanding findings.",
    };
    const offered = new Set();
    for (const option of choice.options) {
      if (
        !Object.hasOwn(requirements, option.action) ||
        typeof option.effect !== "string" ||
        offered.has(option.action)
      )
        throw Error();
      offered.add(option.action);
    }
    box.replaceChildren(
      node(
        "strong",
        offered.size
          ? "Available in assignment controls"
          : "No assignment action offered on this revision.",
      ),
    );
    for (const option of choice.options) box.append(node("p", option.effect));
    const missing = Object.entries(requirements).filter(
      ([action]) => !offered.has(action),
    );
    if (missing.length) {
      const details = node("details");
      details.append(node("summary", "Unavailable actions and prerequisites"));
      for (const [, reason] of missing) details.append(node("p", reason));
      details.append(
        node(
          "p",
          "The recorded action limits also apply. The supervisor rechecks the current revision and permissions on submission.",
        ),
      );
      box.append(details);
    }
  } catch {
    box.textContent = unavailable;
  }
}

function card(r, expanded) {
  const box = node("article"),
    meta = node("div", "", "meta"),
    repo = snapshot.repositories[r.project];
  meta.append(
    node("span", r.category, "tag"),
    node("strong", r.project),
    r.source,
  );
  if (r.issue)
    meta.append(github.link(repo, "Issue #" + r.issue, "issues", r.issue));
  if (r.pr) meta.append(github.link(repo, "PR #" + r.pr, "pull", r.pr));
  if (r.head)
    meta.append(github.link(repo, r.head.slice(0, 10), "commit", r.head));
  else if (r.saved) meta.append("Saved commit " + r.saved.slice(0, 12));
  else if (r.patch) meta.append("Patch " + r.patch.slice(0, 12));
  if (r.citation)
    meta.append(github.source(repo, r.citation, r.base, r.citation, r.line));
  const title = node("h2"),
    link = node("a", r.title);
  link.href = "#" + encodeURIComponent(r.id);
  title.append(expanded ? r.title : link);
  const next = node("p");
  next.append(node("strong", r.next.owner + " · "), r.next.action);
  box.append(meta, title, next);
  if (r.category !== "History")
    for (const question of r.evidence.filter((s) =>
      s.startsWith("Question · "),
    ))
      box.append(node("p", question));
  box.append(
    node("p", r.stage + " · " + r.schedule),
    node(
      "small",
      [
        r.since
          ? (r.source === "Board dependency"
              ? "First observed waiting "
              : "Recorded ") + time(r.since)
          : "Age unknown",
        r.impact == null
          ? "Impact unknown"
          : r.impact +
            " downstream" +
            (r.immediate == null ? "" : " · " + r.immediate + " immediate") +
            (r.staleImpact ? " · stale observations" : ""),
        r.unread + " unread",
        r.id,
      ].join(" · "),
    ),
  );
  if (r.summary) box.append(node("p", r.summary.slice(0, 300)));
  if (r.category !== "History" && r.blockers?.length) {
    const others = [...new Set(r.blockers)].filter(
      (b) => b !== r.next.owner + " · " + r.next.action,
    );
    if (others.length) box.append(node("p", others.join(" · ")));
  }
  if (r.observation) box.append(node("p", r.observation));
  if (r.receipt) box.append(node("p", r.receipt));
  if (snapshot.reverifyProtocol === 1) {
    const receipt = r.reverifyReceipt;
    if (receipt && /^[a-f0-9]{64}$/.test(receipt.id)) {
      const result = node("a", "View Reverify receipt");
      result.href = "/reverify#" + receipt.id;
      box.append(result, node("br"));
    }
    if (
      r.assignment?.inspectVerification &&
      !r.assignment.inspectOnly &&
      r.category !== "History" &&
      r.stage === "held" &&
      !r.pr &&
      !["recorded", "running", "reconciling"].includes(receipt?.state) &&
      /^[a-z][a-z0-9-]{0,35}$/.test(r.project) &&
      Number.isSafeInteger(r.issue) &&
      r.issue > 0 &&
      r.issue <= 999999999 &&
      r.assignment.issue === r.issue &&
      r.id === "board-" + r.project + "-" + r.issue &&
      /^[a-f0-9]{64}$/.test(r.assignment.revision)
    ) {
      const inspect = node("a", "Inspect saved commit for Reverify");
      inspect.href =
        "/reverify#" +
        r.project +
        "/issues/" +
        r.issue +
        "@" +
        r.assignment.revision;
      box.append(inspect);
    }
  }
  box.append(commandPanel(r));
  const pending = r.history.find((h) => h.alert && h.unread);
  if (pending) {
    const link = node(
      "a",
      "Notice " + pending.notice + " · " + pending.delivery,
    );
    link.href = "#notice=" + pending.notice;
    box.append(link);
  }
  if (r.history.length) {
    const latest = r.history.find((h) => !h.alert && !h.notice) ?? r.history[0];
    box.append(
      node(
        "p",
        "History · " + latest.text.slice(0, 260) + " · " + time(latest.at),
      ),
    );
  }
  return box;
}
function detail(r) {
  const box = card(r, true);
  if (r.project === "conductor" && Number.isSafeInteger(r.pr) && r.pr > 0) {
    const handoff = node("a", "Protected operator handoffs");
    handoff.href = "/protected#" + r.pr;
    box.append(handoff, node("br"));
  }
  const product = node("a", "Inspect product decisions");
  product.href = "/product#" + encodeURIComponent(r.id);
  box.append(product);
  if (r.assignment) {
    const controls = node("a", "Assignment controls and receipts");
    controls.href = "/assignments#" + encodeURIComponent(r.id);
    box.append(" · ", controls);
  }
  if (r.denialTarget) {
    const denials = node("a", "External denials and clearance");
    denials.href = "/denials#" + encodeURIComponent(r.id);
    box.append(" · ", denials);
  }
  if (r.assignment && !r.assignment.inspectOnly && r.category !== "History") {
    const offers = node("div");
    box.append(offers);
    void showOffers(r, offers);
  }
  function evidenceLine(value) {
    const text =
      typeof value === "string"
        ? value
        : (value.at ? time(value.at) + " · " : "") + value.text;
    const item = node("li", text);
    // Only link exact Actions attempts belonging to this registered target.
    const attemptMatch =
      r.targetHealth &&
      / · (https:\/\/github\.com\/([\w-]+\/[\w.-]+)\/actions\/runs\/[1-9]\d*\/attempts\/[1-9]\d*)$/.exec(
        text,
      );
    if (attemptMatch && attemptMatch[2] === snapshot.repositories[r.project]) {
      const link = node("a", "View attempt");
      link.href = attemptMatch[1];
      link.target = "_blank";
      link.rel = "noopener noreferrer";
      item.textContent = text.slice(0, attemptMatch.index) + " · ";
      item.append(link);
    }
    return typeof value === "string" ? item : historyEntry(value, r, item);
  }
  function section(name, records, index, go) {
    box.append(node("h2", name + " (" + records.length + ")"));
    const list = node("ul"),
      pager = node("div", "", "pager");
    const view = paginate(records, index, pager, go);
    for (const value of view.items) list.append(evidenceLine(value));
    box.append(list);
    if (records.length > 15) box.append(pager);
    return view.current;
  }
  const term = $("search").value.trim().toLowerCase();
  const selected = r.history.find(
    (h) => h.notice && location.hash === "#notice=" + h.notice,
  );
  const matches = r.history.filter(
    (h) =>
      (!term || h.text.toLowerCase().includes(term)) &&
      (!$("read").value || h.unread),
  );
  if (selected) {
    const list = node("ul");
    list.append(evidenceLine(selected));
    box.append(node("h2", "Selected notice"), list);
  }
  const filtered = matches.length && matches.length < r.history.length;
  if (filtered)
    box.append(
      button("Show full history", () => {
        $("search").value = $("read").value = "";
        historyPage = 0;
        render();
      }),
    );
  evidencePage = section(
    "Evidence and restrictions",
    r.evidence,
    evidencePage,
    (i) => {
      evidencePage = i;
      render();
    },
  );
  historyPage = section(
    filtered ? "Matching history" : "History and receipts",
    filtered ? matches : r.history,
    historyPage,
    (i) => {
      historyPage = i;
      render();
    },
  );
  return box;
}
function remember() {
  // Store private terms only in this history entry, never in a URL.
  window.history?.replaceState(
    {
      filters: Object.fromEntries(fields.map((id) => [id, $(id).value])),
      category,
      page,
      historyPage,
      evidencePage,
    },
    "",
  );
}
function render() {
  const key = location.hash.slice(1);
  if (snapshot)
    $("daily").hidden = !snapshot.rows.some((r) => r.id === "@daily");
  $("list").hidden = !!key;
  $("detail").hidden = !key;
  if (!snapshot) return;
  if (key) {
    const row = snapshot.rows.find(
      (r) =>
        encodeURIComponent(r.id) === key ||
        (key.startsWith("notice=") &&
          r.history.some((h) => h.notice && "notice=" + h.notice === key)),
    );
    $("item").replaceChildren(
      row
        ? detail(row)
        : node(
            "p",
            "Item unavailable. Return to the inbox to inspect current evidence.",
          ),
    );
    remember();
    return;
  }
  $("item").replaceChildren();
  const project = $("project").value,
    days = Number($("age").value),
    term = $("search").value.trim().toLowerCase();
  const target =
    /^https:\/\/github\.com\/([\w.-]+\/[\w.-]+)\/(issues|pull)\/(\d+)\/?(?:[?#].*)?$/.exec(
      term,
    );
  const hasPr = (r, n) => r.pr === n || r.history.some((h) => h.pr === n);
  const filtered = snapshot.rows.filter(
    (r) =>
      (!project || r.project === project) &&
      (!$("pr").value || hasPr(r, Number($("pr").value))) &&
      (!$("issue").value || r.issue === Number($("issue").value)) &&
      (!$("read").value || r.unread > 0) &&
      (!days || (r.since && snapshot.now - r.since >= days * 86400000)) &&
      (target
        ? snapshot.repositories[r.project]?.toLowerCase() === target[1] &&
          (target[2] === "pull"
            ? hasPr(r, Number(target[3]))
            : r.issue === Number(target[3]))
        : r.index.includes(term)),
  );
  const matches = (r, c) =>
    c === "Current"
      ? r.category !== "History"
      : c === "All" || r.category === c;
  $("categories").replaceChildren(
    ...categories.map((c) => {
      const el = button(
        c + " · " + filtered.filter((r) => matches(r, c)).length,
        () => {
          category = c;
          reset();
        },
      );
      el.setAttribute("aria-pressed", String(category === c));
      return el;
    }),
  );
  const rows = filtered.filter((r) => matches(r, category));
  const sort = $("sort").selectedIndex;
  rows.sort(
    (a, b) =>
      (!sort && (b.impact ?? -1) - (a.impact ?? -1)) ||
      (sort === 2
        ? (b.since ?? 0) - (a.since ?? 0)
        : (a.since ?? Infinity) - (b.since ?? Infinity)) ||
      a.id.localeCompare(b.id),
  );
  const view = paginate(rows, page, $("pages"), (i) => {
    page = i;
    render();
  });
  page = view.current;
  remember();
  $("summary").textContent = [
    project || "All projects",
    category,
    rows.length + " items",
    "Each assignment or source counts once",
  ].join(" · ");
  $("results").replaceChildren(...view.items.map((r) => card(r, false)));
}
function reset() {
  page = 0;
  render();
}
const fields = ["project", "age", "sort", "issue", "pr", "read", "search"];
let initialProject = "";
function filters(state) {
  category = categories.includes(state?.category) ? state.category : "Current";
  page = state?.page ?? 0;
  historyPage = state?.historyPage ?? 0;
  evidencePage = state?.evidencePage ?? 0;
  for (const id of fields) $(id).value = state?.filters?.[id] ?? "";
  if (!state) {
    $("age").value = "0";
    $("sort").selectedIndex = 0;
  }
  initialProject = state?.filters?.project ?? "";
}
function fromIssue() {
  const match = /^#issue=([a-z][a-z0-9-]*)\/([1-9]\d*)$/.exec(location.hash);
  if (!match) return;
  filters();
  initialProject = $("project").value = match[1];
  $("issue").value = match[2];
  category = "All";
  window.history?.replaceState(null, "", "/inbox");
}
filters(window.history?.state);
fromIssue();
$("clear").onclick = () => {
  filters();
  reset();
};
for (const id of ["search", "issue", "pr"]) $(id).oninput = reset;
for (const id of ["project", "age", "sort", "read"]) $(id).onchange = reset;
window.onhashchange = () => {
  fromIssue();
  historyPage = evidencePage = 0;
  render();
  window.scrollTo(0, 0);
};

// Tab-local preference. Never copy private text or links onto a lock screen.
let enabled = false,
  latest = 0;
const alerts = $("alerts");
if (
  alerts &&
  typeof window.Notification === "function" &&
  window.isSecureContext
) {
  alerts.hidden = false;
  alerts.onclick = async () => {
    alerts.disabled = true;
    try {
      enabled =
        !enabled &&
        (await window.Notification.requestPermission()) === "granted";
      alerts.textContent = enabled
        ? "Disable tab alerts"
        : window.Notification.permission === "denied"
          ? "Alerts blocked"
          : "Enable tab alerts";
    } catch {
      enabled = false;
      alerts.textContent = "Alerts unavailable";
    } finally {
      alerts.disabled = false;
    }
  };
}
function notifyNew(data) {
  let next = latest,
    unread = false;
  for (const row of data.rows)
    for (const h of row.history) {
      if (!Number.isSafeInteger(h.notice)) continue;
      next = Math.max(next, h.notice);
      if (h.notice > latest && h.alert && h.unread) unread = true;
    }
  latest = next;
  if (!enabled || !unread) return;
  try {
    new window.Notification("Conductor", {
      body: "A new decision is waiting in your inbox.",
      tag: "conductor-inbox",
    });
  } catch {
    enabled = false;
    alerts.textContent = "Alerts unavailable";
  }
}
async function refresh() {
  if ($("refresh").disabled) return;
  $("refresh").disabled = true;
  try {
    const response = await fetch("/api/v1/inbox", {
      headers: { "x-control": token },
      signal: AbortSignal.timeout(15000),
    });
    if (response.status === 403) return location.reload();
    if (!response.ok) throw Error();
    const data = await response.json();
    if (!Number.isSafeInteger(data.now) || !Array.isArray(data.rows))
      throw Error();
    const project = initialProject || $("project").value,
      projects = new Set(Object.keys(data.repositories));
    if (project) projects.add(project);
    for (const r of data.rows) {
      if (
        !categories.slice(1).includes(r.category) ||
        typeof r.id !== "string" ||
        typeof r.project !== "string" ||
        !Array.isArray(r.history) ||
        r.history.some((h) => typeof h.text !== "string") ||
        !Array.isArray(r.evidence) ||
        r.evidence.some((s) => typeof s !== "string") ||
        !r.next
      )
        throw Error();
      projects.add(r.project);
      const repo = "https://github.com/" + data.repositories[r.project];
      r.index = [
        JSON.stringify(r),
        r.issue && `issue #${r.issue} ${repo}/issues/${r.issue}`,
        r.pr && `PR #${r.pr} ${repo}/pull/${r.pr}`,
      ]
        .filter(Boolean)
        .join(" ")
        .toLowerCase();
    }
    $("project").replaceChildren(
      new Option("All projects", ""),
      ...Array.from(projects)
        .sort()
        .map((p) => new Option(p, p)),
    );
    $("project").value = project;
    initialProject = "";
    const first = !snapshot;
    snapshot = data;
    render();
    if (!first || !enabled) notifyNew(data);
    $("error").textContent = "";
    $("status").textContent =
      "Updated " + new Date(data.now).toLocaleTimeString();
  } catch {
    snapshot = undefined;
    for (const id of [
      "item",
      "categories",
      "results",
      "pages",
      "summary",
      "status",
    ])
      $(id).replaceChildren();
    $("error").textContent =
      "Inbox unavailable. Retrying automatically. Reload if the supervisor restarted.";
  } finally {
    $("refresh").disabled = false;
  }
}
$("refresh").onclick = refresh;
refresh();
setInterval(refresh, 60000);
