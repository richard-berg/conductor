const dashboardHelp = (() => {
  const titles = {
    operatorDecisions: "Operator decisions",
    engineeringFollowUp: "Engineering follow-up",
    portfolio: "Delivery by project",
    ciBlocks: "New PRs paused by repeated CI failures",
    results: "Delivery results",
    pullRequests: "Pull requests",
    reviewHistory: "Review history",
    unpublished: "Changes without a recorded PR",
    execution: "Execution",
    plans: "Planned work",
    intake: "Board intake",
    outcomes: "Delivery outcomes",
    waiting: "Capacity and reconciliation",
    inbox: "Operator inbox",
  };
  const tables = {
    [titles.operatorDecisions]: [
      "Window + open",
      "Held changes and builds that need an operator decision, plus plans created in the selected window that await review. Held pull requests can predate the window.",
      "Check the requested action and its evidence before deciding how to proceed.",
    ],
    [titles.engineeringFollowUp]: [
      "Window + open",
      "Held changes and blocked builds that need technical work, such as resolving a pull request conflict or checking a validation image. Held pull requests and active blocks can predate the window.",
      "Use the evidence to identify the next repair. Repeated image blocks appear once per project.",
    ],
    [titles.portfolio]: [
      "Window",
      "One row per registered project. Counts use the latest recorded delivery update. Product and test changes are subsets of merges. Human time and defects cover only merges with recorded feedback.",
      "Compare what shipped and check how much evidence supports each project's reported outcomes.",
    ],
    [titles.ciBlocks]: [
      "Live",
      "Two or more distinct held pull requests in one project share a continuous integration (CI) failure signature on their current revisions. Conflicting, closed or merged requests are excluded.",
      "Investigate the shared failure before sending more changes through the same checks.",
    ],
    [titles.results]: [
      "Window",
      "One row per change last updated in the selected window that merged, finished locally or has a pull request. Each row shows its latest state.",
      "Trace the project totals to individual changes and see what still needs delivery.",
    ],
    [titles.pullRequests]: [
      "Window + open",
      "Changes with a recorded GitHub pull request (PR), newest update first. Unfinished deliveries stay visible regardless of age. Head is the proposed commit. GitHub shows the last observed remote state, with its observation time. For an unpaused held PR the next observation is due after five minutes. An overdue observation does not establish a conflict or a changed head.",
      "Compare local progress with GitHub before reviewing, repairing or merging a branch.",
    ],
    [titles.reviewHistory]: [
      "Latest 500",
      "Published revisions and recorded discussion entries, newest revisions first.",
      "Follow a change to the commit or review finding that prompted a correction.",
    ],
    [titles.unpublished]: [
      "Window + open",
      "Changes with no recorded pull request, including unfinished work of any age and local or superseded results updated in the window.",
      "Find changes waiting for review or publication and distinguish them from work intended to stay local.",
    ],
    [titles.execution]: [
      "Window + live",
      "One row per job. Running, verifying, queued, waiting and in-review jobs come first, followed by jobs that ended in the selected window. A change can require several jobs.",
      "Follow a build through review and repairs or identify a job that is taking unusually long.",
    ],
    [titles.plans]: [
      "Window",
      "Planner proposals created in this window, newest first. Each row shows the current decision and a shortened proposal.",
      "Check which ideas are ready to progress and which need a decision before work starts.",
    ],
    [titles.intake]: [
      "Live",
      "Messages from the most recent project intake scan, with the polling delay for that project.",
      "Check why a board item has yet to enter the queue and when the scanner will look again.",
    ],
    [titles.outcomes]: [
      "Window",
      "Queue delay averages the time from the last queue entry to each job start in the window. Reconciliations count jobs queued to adapt changes to a newer base. Time per merge and defect totals cover only merges in the window with operator feedback. A dash means no measurement was available.",
      "Check whether time is going into waiting, adapting to new code or manual intervention.",
    ],
    [titles.waiting]: [
      "Window",
      "Recorded waiting and reconciliation events in this window, newest first. Reconciliation reapplies or adapts a change after its base revision moves.",
      "Look for repeated capacity limits or changes that needed fresh tests against a newer base.",
    ],
    [titles.inbox]: [
      "Live",
      "All unread notices, newest first. Open a notice to see its current item and history. Marking it read leaves work unchanged.",
      "Catch unresolved alerts even when they are older than the selected window.",
    ],
    "Subscription headroom": [
      "Live",
      "Each worker profile's latest subscription reading. For example, 70% / 5h means 70% remains in the provider’s five-hour quota. The time picker and activity filters do not affect these readings.",
      "Ready profiles can take work even when quota is low. Exhausted means a window is empty or the provider reports a usage limit.",
    ],
    "Activity log": [
      "Window",
      "Usage after time and activity filters, grouped by job or session, model, project, environment and provider. Unmatched OpenRouter requests appear separately. Selecting a chart bar narrows this log. Cached tokens are included in input and reasoning tokens in output.",
      "Trace a spike to the runs that contributed to it. Missing counters appear as dashes.",
    ],
  };
  function heading(target, name) {
    const help = tables[name];
    if (!Array.isArray(help)) return;
    const [scope, what, why] = help;
    const button = document.createElement("button");
    button.type = "button";
    button.className = "info";
    button.textContent = "i";
    button.setAttribute("aria-label", "About " + name);
    const popup = document.createElement("div");
    popup.className = "explanation";
    popup.popover = "auto";
    const title = document.createElement("strong");
    title.textContent = name;
    popup.append(title, what);

    const reason = document.createElement("p");
    reason.textContent = why;
    popup.append(reason);
    button.popoverTargetElement = popup;
    popup.ontoggle = () => {
      if (!popup.matches(":popover-open")) return;
      const rect = button.getBoundingClientRect();
      const x = Math.min(rect.left, innerWidth - popup.offsetWidth - 16);
      const y =
        rect.bottom + 8 + popup.offsetHeight < innerHeight
          ? rect.bottom + 8
          : rect.top - popup.offsetHeight - 8;
      popup.style.left = Math.max(8, x) + "px";
      popup.style.top = Math.max(8, y) + "px";
    };
    target.append(button, popup);
    const tag = document.createElement("span");
    tag.className = "scope";
    tag.textContent = scope;
    target.append(tag);
  }
  return { heading, titles };
})();
