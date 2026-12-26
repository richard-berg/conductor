// Each table explains its population and the decision it supports. Column
// definitions are shared only when the underlying measurements are the same.
const dashboardHelp = (() => {
  const tables = {
    Decisions: [
      "Window + open",
      "Held deliveries, unresolved builds and plans needing review in this window. Held pull requests and blocked queue entries stay visible regardless of age. Repeated image blocks appear once per project.",
      "Start here to find work that needs human attention before it can proceed.",
    ],
    "Delivery by project": [
      "Window",
      "One row per registered project. Counts use the latest recorded delivery update. Product and test changes are subsets of merges. Human time and defects cover only merges with recorded feedback.",
      "Compare what shipped and check how much evidence supports each project's reported outcomes.",
    ],
    "New PRs paused by repeated CI failures": [
      "Live",
      "Two or more distinct held pull requests in one project share a continuous integration (CI) failure signature on their current revisions. Known closed or merged requests are excluded.",
      "Investigate the shared failure before sending more changes through the same checks.",
    ],
    "Delivery results": [
      "Window",
      "One row per change last updated in the selected window that merged, finished locally or has a pull request. Each row shows its latest state.",
      "Trace the project totals to individual changes and see what still needs delivery.",
    ],
    "Pull requests": [
      "Window + open",
      "Changes with a recorded GitHub pull request (PR), newest update first. Unfinished deliveries stay visible even if their last update predates the window.",
      "Compare local progress with GitHub before reviewing, repairing or merging a branch.",
    ],
    "Changes without a recorded PR": [
      "Window + open",
      "Changes with no recorded pull request, including unfinished work of any age and local or superseded results updated in the window.",
      "Find changes waiting for review or publication and distinguish them from work intended to stay local.",
    ],
    Execution: [
      "Window + live",
      "One row per job. Running, verifying, queued, waiting and in-review jobs come first, followed by jobs that ended in the selected window. A change can require several jobs.",
      "Follow a build through review and repairs or identify a job that is taking unusually long.",
    ],
    "Planned work": [
      "Window",
      "Planner proposals created in this window, newest first. Each row shows the current decision and a shortened proposal.",
      "Check which ideas are ready to progress and which need a decision before work starts.",
    ],
    "Board intake": [
      "Live",
      "Messages from the most recent project intake scan, with the polling delay for that project.",
      "Check why a board item has yet to enter the queue and when the scanner will look again.",
    ],
    "Delivery outcomes": [
      "Window",
      "Queue delays use job starts, reconciliations use queue entries, and feedback uses merge times in this window. A dash means no measurement was available.",
      "Check whether time is going into waiting, adapting to new code or manual intervention.",
    ],
    "Capacity and reconciliation": [
      "Window",
      "Recorded waiting and reconciliation events in this window, newest first. Reconciliation reapplies or adapts a change after its base revision moves.",
      "Look for repeated capacity limits or changes that needed fresh tests against a newer base.",
    ],
    "Operator inbox": [
      "Live",
      "All unread notices, newest first. Merge requests automatically leave the inbox when their delivery is recorded as merged or closed.",
      "Catch unresolved alerts even when they are older than the selected window.",
    ],
    "Subscription headroom": [
      "Live",
      "Each worker profile's latest subscription reading. Remaining percentages use the provider's own quota periods and stay independent of the time picker and activity filters.",
      "Check whether dispatch is limited by available quota, pacing or an outdated reading.",
    ],
    "Activity log": [
      "Window",
      "Usage after time and activity filters, grouped by job or session, model, project, environment and provider. Unmatched OpenRouter requests appear separately. Selecting a chart bar narrows this log.",
      "Trace a spike to the runs that contributed to it. Missing counters appear as dashes.",
    ],
  };
  const fields = {
    project:
      "Repository or project assigned to the work. Use it to find the owning codebase and compare workloads.",
    change:
      "The original job for a delivery, or a proposal ID for a plan. Use it to follow the same change through repairs and reviews.",
    job: "Job ID and linked task title when known. Use the ID to match queue entries, events and run reports.",
    issue:
      "Linked GitHub issue number when available. Open it to check the requested behavior.",
    pr: "GitHub pull request for the change. Open it to inspect the diff, discussion and automated checks.",
    head: "Latest recorded commit on the proposed branch. Verify this revision before acting on a review.",
    base: "Starting commit used for this job. Compare it with the latest branch to spot work that needs refreshing.",
    stage:
      "Current delivery step, from local review through publication, continuous integration (CI) and merge. A hold calls for investigation.",
    repairs:
      "Correction attempts recorded for the change. Repeated attempts can indicate a persistent review or test failure.",
    github:
      "Last observed remote pull request state. A held request is marked stale after two minutes without a check. Verify stale results on GitHub.",
    lastVerified:
      "Local time of the last successful GitHub verification. Check freshness before relying on the remote state.",
    action:
      "Suggested next step based on the hold reason, review result or GitHub check. Use it to choose what to investigate first.",
    evidence:
      "Job or proposal behind the recommendation, with a base commit when available. Use it to locate the supporting record.",
    merged:
      "Changes recorded as merged in the window, counted once per original change. Use this as the total shipped.",
    product:
      "Merged changes classified as product work after checking for tests, documentation and infrastructure. Use this subset to estimate product delivery.",
    tests:
      "Merged changes classified as test-only from their paths. Use this subset to see how much delivery focused on coverage.",
    local:
      "Changes whose latest stage is local. Count these separately because they have no recorded merge.",
    samples:
      "Merged changes with operator feedback. Compare this count with all merges before interpreting time or defect totals.",
    humanMinutes:
      "Sum of operator-reported minutes for sampled merges. Use it to estimate total hands-on effort.",
    reportedDefects:
      "Sum of defects reported for sampled merges. Zero means none reported in those samples. A dash means no data.",
    reason:
      "Description of the shared failing check. Use it to identify the common cause blocking new pull requests.",
    prs: "Distinct pull request numbers affected by the same failure. Compare their logs to confirm the problem is shared.",
    status:
      "Current job state, such as queued, running, held or ready. Check whether execution finished or needs attention.",
    kind: "Change category from the recorded classification or affected file paths. Use it to separate product work, tests, docs and infrastructure.",
    origin:
      "Recovered changes have a restoration record. New changes do not. Use this to distinguish resumed work from fresh work.",
    role: "Assigned task type or specialist review discipline. Check which step of the workflow used resources.",
    account:
      "Worker profile currently running the job. Use it to check which profile is occupied. It clears when the worker is released.",
    phase:
      "Latest worker heartbeat describing the current step. Use it to distinguish model execution from checks and validation.",
    minutes:
      "Elapsed minutes from the recorded start to the end or now, rounded to a tenth. Use it to spot slow jobs. Unstarted jobs have no duration.",
    id: "Planner proposal identifier. Use it to locate the full plan and its review decision.",
    state:
      "Current proposal disposition. An operator state means a person needs to decide whether the plan should proceed.",
    proposal:
      "First 300 characters of the recorded plan. Scan it to decide whether to read the full proposal.",
    detail:
      "Message recorded by the queue. Use the exact wording to identify the condition or follow-up action.",
    pollMinutes:
      "Current delay in minutes between board scans. Use it to estimate how soon new work might appear.",
    reconciliations:
      "Registered integration jobs queued in the window to replay or adapt existing changes. Use the count to gauge rework from moving branches.",
    avgQueueMinutes:
      "Mean minutes from the last queue entry before each recorded start to that start, for jobs started in the window. Use it to measure dispatch delay.",
    reportedMerges:
      "Merges in the window with operator feedback. This is the sample size for reported time and defects.",
    operatorMinutesPerMerge:
      "Mean reported human minutes across sampled merges. Use it to estimate manual effort per delivery.",
    lane: "Local worker profile name. Match it to the account on a job to see which subscription supplies capacity.",
    lastKnown:
      "100 minus the provider's used percentage, rounded for each quota period. For example, 70% / 5h means 70% remains in the five-hour quota. Check the tightest limit.",
    latest:
      "Most recent usage timestamp included in this row, in local time. Use it to match a run to a chart spike.",
    "job / session / request":
      "Conductor job, local session or unmatched request identifier. Use it to trace consumption back to its source.",
    tokens:
      "Input plus output tokens summed within this row, or the recorded total for older jobs. Sort by this to find the largest runs.",
    input:
      "Tokens sent to the model, including cached input. Compare with output to see how much usage comes from context.",
    cached:
      "Input tokens reported as cache hits, already included in input. Compare with input to assess context reuse.",
    output:
      "Tokens generated by the model, including reported reasoning. Use this to measure generation volume.",
    reasoning:
      "Reported reasoning tokens within output. Use this to understand output composition without adding them again.",
    environment:
      "Where usage was recorded. Workspace only means no matching local Pi response was found. Use it to separate local and unmatched traffic.",
    model:
      "Model name recorded for the run. Sessions split by model so you can compare usage across model choices.",
    provider:
      "Service attributed to the usage record. Check it to identify which service handled the traffic.",
    "openrouter usd":
      "Sum of recorded OpenRouter request charges in US dollars when available. Use it to identify cost drivers. A dash indicates missing cost data.",
  };
  const overrides = {
    "Operator inbox": {
      id: "Notice number assigned by the inbox. Use it to distinguish repeated alerts about the same job.",
    },
    "Board intake": {
      detail:
        "Latest intake observation about a board item. Use it to see why work was accepted, skipped or delayed.",
    },
    "Delivery results": { status: fields.stage },
    "Subscription headroom": {
      status:
        "Current dispatch readiness. Busy means the profile is running a job. Pacing reserves quota for later. Stale readings need a fresh check.",
      lastVerified:
        "Local time of the last verified quota reading. Check this before trusting a remaining percentage.",
    },
    "Activity log": {
      account:
        "Conductor profile or session service attributed to the usage. Use it to locate the account consuming tokens.",
      role: "Job function, session or standalone request. Compare their totals to see which activities drive demand.",
      status:
        "Current Conductor job state, or Recorded for session data and Reported for priced requests. Use it to separate job outcomes from usage records.",
    },
  };
  function column(name, key) {
    return overrides[name]?.[key] ?? fields[key];
  }
  function info(target, label, what, why) {
    const button = document.createElement("button");
    button.type = "button";
    button.className = "info";
    button.textContent = "i";
    button.setAttribute("aria-label", "About " + label);
    const popup = document.createElement("div");
    popup.className = "explanation";
    popup.popover = "auto";
    const title = document.createElement("strong");
    title.textContent = label;
    popup.append(title, what);
    if (why) {
      const reason = document.createElement("p");
      reason.textContent = why;
      popup.append(reason);
    }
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
  }
  function heading(target, name) {
    const [scope, what, why] = tables[name];
    info(target, name, what, why);
    const tag = document.createElement("span");
    tag.className = "scope";
    tag.textContent = scope;
    target.append(tag);
  }
  return { heading, info, column };
})();
