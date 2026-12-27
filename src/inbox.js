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
  if (r.evidence[0]?.startsWith("Question · "))
    box.append(node("p", r.evidence[0]));
  box.append(
    node("p", r.stage + " · " + r.schedule),
    node(
      "small",
      [
        r.since ? "Recorded " + time(r.since) : "Age unknown",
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
  if (r.observation) box.append(node("p", r.observation));
  if (r.receipt) box.append(node("p", r.receipt));
  if (r.history.length) {
    const latest = r.history[0];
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
  const product = node("a", "Inspect product decisions");
  product.href = "/product#" + encodeURIComponent(r.id);
  box.append(product);
  if (r.evidence.some((line) => line.startsWith("Assignment "))) {
    const controls = node("a", "Assignment controls and receipts");
    controls.href = "/assignments#" + encodeURIComponent(r.id);
    box.append(" · ", controls);
  }
  if (r.denialTarget) {
    const denials = node("a", "External denials and clearance");
    denials.href = "/denials#" + encodeURIComponent(r.id);
    box.append(" · ", denials);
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
    return item;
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
  const match =
    term && r.history.find((h) => h.text.toLowerCase().includes(term));
  if (match) box.append(node("p", "Matching evidence · " + match.text));
  evidencePage = section(
    "Evidence and restrictions",
    r.evidence,
    evidencePage,
    (i) => {
      evidencePage = i;
      render();
    },
  );
  historyPage = section("History and receipts", r.history, historyPage, (i) => {
    historyPage = i;
    render();
  });
  return box;
}
function render() {
  const key = location.hash.slice(1);
  $("list").hidden = !!key;
  $("detail").hidden = !key;
  if (!snapshot) return;
  if (key) {
    const row = snapshot.rows.find((r) => encodeURIComponent(r.id) === key);
    $("item").replaceChildren(
      row
        ? detail(row)
        : node(
            "p",
            "Item unavailable. Return to the inbox to inspect current evidence.",
          ),
    );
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
  const filtered = snapshot.rows.filter(
    (r) =>
      (!project || r.project === project) &&
      (!days || (r.since && snapshot.now - r.since >= days * 86400000)) &&
      (target
        ? snapshot.repositories[r.project]?.toLowerCase() === target[1] &&
          (target[2] === "pull" ? r.pr : r.issue) === Number(target[3])
        : r.index.includes(term)),
  );
  const matches = (r, c) =>
    c === "Current" ? r.category !== "History" : r.category === c;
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
$("search").oninput = reset;
for (const id of ["project", "age", "sort"]) $(id).onchange = reset;
window.onhashchange = () => {
  historyPage = evidencePage = 0;
  render();
  window.scrollTo(0, 0);
};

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
    const project = $("project").value,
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
    snapshot = data;
    render();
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
