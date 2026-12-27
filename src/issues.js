// A browser-local visibility preference. Changing it never pauses work.
function projectIssues(nonce, repaint, reload) {
  const storage = "conductor.hiddenProjects";
  const hidden = new Set();
  try {
    for (const p of JSON.parse(localStorage.getItem(storage) ?? "[]"))
      hidden.add(p);
  } catch {}
  const expanded = new Set(),
    histories = new Set();
  const size = 10;
  let reverify = false,
    page = 0,
    attention =
      new URLSearchParams(location.hash.slice(1)).get("attention") === "1",
    rows = [],
    names = [];
  const search = $("issueSearch");
  const category = $("issueCategory");
  const time = (ms) => (ms ? new Date(ms).toLocaleString() : "pending");
  const show = (p) => !hidden.has(p);
  function change() {
    try {
      localStorage.setItem(storage, JSON.stringify([...hidden]));
    } catch {}
    page = 0;
    for (const panel of panels.values()) panel.firstPage();
    repaint();
  }
  $("selectAll").onclick = () => {
    hidden.clear();
    change();
  };
  $("selectNone").onclick = () => {
    names.forEach((n) => hidden.add(n));
    change();
  };
  $("needsAttention").onclick = () => {
    attention = !attention;
    category.value = "";
    page = 0;
    paint();
  };
  category.onchange = () => {
    page = 0;
    paint();
  };
  $("issuePrev").onclick = () => {
    if ($("issuePrev").disabled) return;
    page--;
    paint();
  };
  $("issueNext").onclick = () => {
    if ($("issueNext").disabled) return;
    page++;
    paint();
  };
  search.oninput = () => {
    page = 0;
    paint();
  };
  function matches(r) {
    const q = search.value.toLowerCase().trim();
    const number =
      /^(?:https:\/\/github\.com\/([^/]+\/[^/]+)\/issues\/|([^\s]+)#|#)?(\d+)(?:[/?#].*)?$/.exec(
        q,
      );
    if (number)
      return (
        r.issue === Number(number[3]) &&
        (!(number[1] || number[2]) ||
          [repoFor(r.project), r.project].includes(number[1] || number[2]))
      );
    const text = [
      r.id,
      r.title,
      r.status,
      r.reason,
      r.action,
      r.category,
      r.detail,
      r.reverify?.id,
      r.reverify?.commit,
      r.outside,
      ...r.evidence.map((e) => e.id),
      ...r.blocked,
    ]
      .join(" ")
      .toLowerCase();
    return q.split(/\s+/).every((word) => text.includes(word));
  }
  function jump(id, r) {
    const [repo, n] = id.split("#");
    const label = (repo === repoFor(r.project) ? "" : repo) + "#" + n;
    const target = rows.find((i) => i.id === id);
    if (!target) return github.link(repo, label, "issues", n);
    const b = el("button", label + " · " + target.status, "jump");
    b.title = target.title + " · " + target.status;
    b.onclick = () => {
      search.value = id;
      attention = false;
      expanded.add(id);
      page = 0;
      paint();
      $("issueRows").querySelector(".plain")?.focus();
    };
    return b;
  }
  function body(r) {
    const box = el("div", null, "issueBody"),
      repo = repoFor(r.project);
    const line = (...items) => {
      const d = el("div");
      d.append(...items);
      box.append(d);
    };
    line(
      github.link(repo, "Open #" + r.issue, "issues", r.issue),
      r.pr || r.matchingPr ? " · " : " · No recorded PR",
      r.pr ? github.link(repo, "PR #" + r.pr, "pull", r.pr) : "",
      r.matchingPr
        ? github.link(
            repo,
            "Intake match · PR #" + r.matchingPr,
            "pull",
            r.matchingPr,
          )
        : "",
      r.outside ? " · " + r.outside + " · Outside intake" : "",
    );
    if (r.detail) box.append(el("p", r.detail, "guidance"));
    const receipt = r.reverify;
    if (reverify && receipt) {
      const result = el("a", "Reverify · " + receipt.state);
      result.href = "/reverify#" + receipt.id;
      line(result, " · ", el("code", receipt.commit), " · " + receipt.next);
    }
    if (
      reverify &&
      r.status === "held" &&
      !r.pr &&
      !r.matchingPr &&
      !["recorded", "running", "reconciling"].includes(receipt?.state)
    ) {
      const inspect = el("a", "Inspect saved commit for Reverify");
      inspect.href = "/reverify#" + r.project + "/issues/" + r.issue;
      line(inspect, " · No verification scheduled");
    }
    if (r.evidence.length) {
      const list = el("ul", null, "evidence");
      for (const item of r.evidence) {
        const li = el("li", item.role + " · " + item.outcome + " · ");
        if (item.report) {
          const a = el("a", "Read report");
          a.href = "/run-report/" + encodeURIComponent(item.id);
          a.target = "_blank";
          a.rel = "noopener noreferrer";
          a.setAttribute(
            "aria-label",
            "Read " + item.role + " report for " + item.id,
          );
          li.append(a, " · ");
        }
        li.append(el("code", "data/runs/" + item.id + "/"));
        list.append(li);
      }
      box.append(list);
    }
    if (r.dependencies.length)
      line("Depends on ", ...r.dependencies.map((id) => jump(id, r)));
    if (r.unblocks.length)
      line("Directly blocks ", ...r.unblocks.map((id) => jump(id, r)));
    if (r.last.length)
      line("Last open dependency for ", ...r.last.map((id) => jump(id, r)));
    if (r.at || r.error)
      line(
        el(
          "small",
          "Last checked " +
            time(r.at) +
            " · Next intake " +
            time(r.next) +
            (r.error ? " · " + r.error : ""),
        ),
      );
    if (r.updated)
      line(
        "Updated " +
          time(r.updated) +
          " · Code repairs " +
          r.repairs +
          (r.repairs > 2 ? "/3 (operator authorized)" : "/2") +
          " · Conflict turns " +
          (r.turns || 0) +
          "/6",
      );
    if (r.due && r.status === "refresh") line("Retry after " + time(r.due));
    for (const path of r.files)
      line("Conflict in ", github.source(repo, path, r.base, path));
    if (r.retry || r.files.length || r.status === "refresh")
      line(github.compare(repo, r.base, r.branch));
    if (r.retry) {
      const b = el("button", "Retry reconciliation");
      b.onclick = async () => {
        b.disabled = true;
        try {
          const res = await fetch(
            "/retry-reconciliation/" + r.retry + "/" + r.updated,
            { method: "POST", headers: { "x-control": nonce } },
          );
          if (!res.ok) throw Error();
          await reload();
        } catch {
          b.textContent = "Refresh before retrying";
        }
      };
      line(
        b,
        "  Recheck the saved patch against current main and repeat verification and review.",
      );
    }
    if (r.runs.length) {
      const ol = el("ol");
      for (const run of r.runs) {
        const li = el(
          "li",
          run.role +
            (run.effort ? " (" + run.effort + ")" : "") +
            " · " +
            run.status +
            " · " +
            time(run.ended || run.started) +
            " · ",
        );
        li.append(
          github.link(repo, run.base.slice(0, 8), "commit", run.base),
          " ",
          el("code", run.id),
        );
        if (run.pr)
          li.append(
            " · ",
            github.link(repo, "PR #" + run.pr, "pull", run.pr),
            " · ",
            github.link(repo, run.head.slice(0, 8), "commit", run.head),
          );
        for (const note of run.notes ?? [])
          li.append(" · ", github.finding(repo, run.pr, note.kind, note.id));
        if (run.reason) li.append(" — ", run.reason);
        ol.append(li);
      }
      const history = el("details");
      history.open = histories.has(r.id);
      history.ontoggle = () => {
        if (history.open) histories.add(r.id);
        else histories.delete(r.id);
      };
      history.append(el("summary", "Recent runs · " + r.runs.length), ol);
      line(history);
    }
    return box;
  }
  function article(r) {
    const box = el("article"),
      grid = el("div", null, "issueRow"),
      title = el("div"),
      why = el("div"),
      action = el("div");
    const open = expanded.has(r.id);
    const toggle = el(
      "button",
      (open ? "▾ " : "▸ ") + "#" + r.issue + "  " + r.title,
      "plain",
    );
    toggle.setAttribute("aria-expanded", String(open));
    toggle.setAttribute("aria-label", (open ? "Collapse " : "Expand ") + r.id);
    toggle.onclick = () => {
      if (open) expanded.delete(r.id);
      else expanded.add(r.id);
      const replacement = article(r);
      box.replaceWith(replacement);
      replacement.querySelector(".plain").focus({ preventScroll: true });
    };
    title.append(
      el("small", r.project + (r.stale ? " · Stale intake" : "")),
      toggle,
    );
    why.append(
      el(
        "strong",
        r.status,
        r.manual ? "held" : r.status === "blocked" ? "" : "running",
      ),
      r.reason,
    );
    if (r.blocked.length)
      why.append(" ", ...r.blocked.map((id) => jump(id, r)));
    if (reverify && r.reverify)
      why.append(el("small", "Reverify · " + r.reverify.state));
    const inboxLink = el("a", "Inbox and history");
    inboxLink.href =
      "/inbox#issue=" + encodeURIComponent(r.project) + "/" + r.issue;
    title.append(inboxLink);
    action.append(
      el("small", r.category || "Next action", r.category.toLowerCase()),
      r.action,
    );
    const impact = el("div");
    impact.append(
      el("small", r.staleImpact ? "Downstream · stale" : "Downstream"),
      r.impact ? String(r.impact) + " affected" : "—",
    );
    if (r.impact) {
      impact.append(
        el(
          "small",
          (r.immediate ?? 0) +
            " Ready items would lose their final known dependency",
        ),
      );
      impact.title =
        "Each reachable issue counts once, including indirect dependencies. Rows can overlap. Only fresh observations count toward immediate impact. Ready items still need admission checks.";
    }
    if (r.last.length)
      impact.append(el("small", "Last blocker for " + r.last.length));
    grid.append(title, why, action, impact);
    box.append(grid);
    if (open) box.append(body(r));
    return box;
  }
  function paint() {
    const count = rows.filter((r) => r.manual).length;
    $("needsAttention").textContent = "Needs attention · " + count;
    $("needsAttention").setAttribute("aria-pressed", String(attention));
    category.hidden = !attention;
    const filtered = rows.filter(
      (r) =>
        (!attention ||
          (r.manual && (!category.value || r.category === category.value))) &&
        matches(r),
    );
    page = Math.max(0, Math.min(page, Math.ceil(filtered.length / size) - 1));
    const start = page * size,
      items = filtered.slice(start, start + size);
    const none = names.every((n) => !show(n));
    $("issueRows").replaceChildren(
      ...(items.length
        ? items.map(article)
        : [
            el(
              "div",
              none
                ? "Select a project to show its work."
                : !rows.length
                  ? "No tracked issues or Ready candidates in the latest intake."
                  : "No issues match these filters.",
              "empty",
            ),
          ]),
    );
    if (!items.length && attention && rows.some(matches)) {
      const reveal = el("button", "Show matches outside this filter");
      reveal.onclick = () => $("needsAttention").click();
      $("issueRows").firstChild.append(" ", reveal);
    }
    $("issuePrev").disabled = page === 0;
    $("issueNext").disabled = start + size >= filtered.length;
    $("issueCount").textContent =
      (items.length ? start + 1 + "–" + (start + items.length) + " of " : "") +
      filtered.length +
      " issues · Live intake and tracked work";
  }
  function filter(s) {
    reverify = s.reverifyProtocol === 1;
    const next = s.projects.map((p) => p.name);
    if (next.join() !== names.join()) {
      names = next;
      $("projectChoices").replaceChildren(
        ...names.map((name) => {
          const label = el("label"),
            input = el("input");
          input.type = "checkbox";
          input.value = name;
          input.onchange = () => {
            if (input.checked) hidden.delete(name);
            else hidden.add(name);
            change();
          };
          label.append(input, name);
          return label;
        }),
      );
    }
    for (const input of $("projectChoices").querySelectorAll("input"))
      input.checked = show(input.value);
    const projects = s.projects.filter((p) => show(p.name));
    $("selectedCount").textContent =
      projects.length + " of " + names.length + " shown";
    const keep = (items) => items.filter((r) => show(r.project));
    rows = keep(s.issues);
    paint();
    return {
      ...s,
      projects,
      report: {
        ...s.report,
        decisions: keep(s.report.decisions),
        portfolio: keep(s.report.portfolio),
        results: keep(s.report.results),
      },
      reviewHistory: keep(s.reviewHistory),
      ciBlocks: keep(s.ciBlocks),
      deliveryQueue: keep(s.deliveryQueue),
      plans: keep(s.plans),
      intake: keep(s.intake),
      alerts: s.alerts.filter((a) => {
        const p = a.project || s.references[a.job]?.project || a.job;
        return names.includes(p) ? show(p) : projects.length === names.length;
      }),
    };
  }
  return { filter };
}
