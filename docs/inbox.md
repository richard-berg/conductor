# Private inbox and Windows alerts

Open [Inbox](http://127.0.0.1:43127/inbox) from any dashboard section.
From **Project status → Needs attention**, open **Inbox and history** on an
issue for all its assignments. The link beside Needs attention also includes
maintenance, private proposals and pre-PR work. The Activity time range and
hidden project choices on other pages do not limit this inbox.

**Current** groups attempts and notices by recorded assignment or source.
Select **Needs my decision**, **Agents working**, **Engineering blocked** or
**Investigate** to see which items need attention. Ordering defaults to
downstream impact then oldest known wait. A PR check becoming overdue after
five minutes on a monitored held draft says nothing about branch movement,
merge conflicts or test results. The last observation remains visible.

For a standalone board dependency, **First observed waiting** uses the first
recorded intake observation retained for that open wait. Later scans preserve
its age. A writable supervisor scan removes the saved time when the source
leaves the standalone queue. A subsequent wait starts a new interval.
For a missing prerequisite, only boards directly declaring that open dependency
can establish its age. Indirect dependents still count toward impact.
Missing or future observation times cannot establish an age. Dashboard reads
and read-only CLI queries do not update the saved times.

Open an item for its evidence, reviews, available private reports and
receipts. Its local link follows the assignment. A notice link such as
`/inbox#notice=125` selects that exact event alongside the current status.
Read status counts individual notices. The number of open decisions is
independent of those counts. After resolution, check **History** for retired
items or **All** to search across both current and historical records.
Multiple assignments on one issue remain separate. A recorded decision replaces
its matching host approval request and linked review interruption or hold
notices. Exact repeats from the same held reviewer at the same recorded time
appear once in unread results. Unrecognized warnings remain available for
individual acknowledgement. **All** preserves the original notices and IDs,
including those omitted from unread results.

Project, PR, issue, age, category, read status, search, sorting and pagination
apply locally. Age on the dashboard uses the item's recorded time. Paste an
issue or PR URL or search for terms in private evidence. Recorded earlier PR
numbers also match. Opening an item can narrow its history to matches.
Use **Show full history** to remove that restriction. **Daily summary**
opens the latest private digest and earlier summaries.

### Privately developed pilots published by the operator

The supervisor's handoffs scan checks one due private dashboard pilot per
pass, with a 30-minute interval per observation. Closed issues with a
held or locally finished candidate require one operator PR for the exact
saved commit. The scan checks repository identity, target, base, head,
tree, merger and reachability on main, including single-parent squashes.
A match moves the item to History and links the PR. The original job,
findings, decisions and repair count remain. Conductor does not adopt
the operator's branch or acquire any publication permission.

If the evidence is ambiguous, inspect the saved commit and closing PR
in GitHub. The next handoffs pass after the interval rechecks the
evidence. Closing the issue alone cannot retire the item. Paused work
and pending requests stay untouched.

## Actions and restrictions

Expand **CLI commands and action limits** on a card to inspect blocked
operations and copy a query for its registered GitHub issue or PR. Earlier PRs
remain searchable and link to their recorded revisions in history. A display
reference alone cannot select an assignment for a control request.

Open an active assignment to see the effects offered by the authenticated
supervisor for that revision. Expand **Unavailable actions and prerequisites**
for the conditions on other requests. If the preview changes, refresh before
acting. Use **Assignment controls and receipts** to inspect the exact candidate,
select an offered effect and check the outcome. A recorded request can still
be waiting for a worker or another gate. Answering a product question leaves
independent failures, external denials and unexplained worker holds in force.

For an original board build held after a first verification failure, use
**Inspect saved commit for Reverify** on its Inbox card. This opens the
supervisor preview for the displayed decision. A changed assignment requires
a fresh preview. Check the exact commit, failure and continuation before
requesting verification. **View Reverify receipt** follows the request across
restarts. A report or file list alone cannot be verified.

The assignment command opens the same interactive selection. Check the root
and revision when an issue has multiple assignments. Press Enter to leave
without submitting a request. Copying a command does not execute it. Only
registered repository names and numeric issue or PR identifiers appear in
these commands.

## CLI

Run `node src/main.ts inbox --help` for the syntax. Read commands inspect
the compatible queue in this installation or isolated checkout. Use the
selected release for its live queue. Each page is a JSON object with a total,
page number and items. Example queries follow.

```powershell
node src/main.ts inbox current --category decision --age 7
node src/main.ts inbox --project tactus --issue 71
node src/main.ts inbox all --pr 55 --page 2 --limit 50
node src/main.ts inbox history --search "Independent review"
node src/main.ts inbox current --search https://github.com/richard-berg/cantori-attendance/pull/46
node src/main.ts assignment https://github.com/richard-berg/cantori-attendance/pull/46
```

- With no mode, list unread notices. **all** includes read and retired
  notices. **history** also searches job outcomes, receipts, revisions and
  evidence. **current** lists outstanding items even after acknowledgement.
- Text search matches field values without regard to case. JSON property names
  do not count as matches. **current** also searches the item's evidence and
  history. Use **all** to find individual notice IDs.
- Filters combine. Use `--category decision|working|blocked|investigate|history`
  for the item's current classification. `--age N` means at least N days
  old, based on the event time for notices and history or the recorded
  item time for current. Unknown times are excluded by an age filter.
  Page numbers start at 1. Page size defaults to 50 and ranges from 1 to 500.
- **Mark 125 read** or `node src/main.ts inbox ack 125` marks only notice
  125 read. **Mark all through 125 read** asks for confirmation.
  `node src/main.ts inbox ack-through 125` explicitly requests the same bulk
  operation. Both bulk forms cover **every project and category, including
  hidden items**, with IDs up to and including 125. There is no undo.
  A missing boundary ID is refused. Later IDs are unaffected.
- Installed acknowledgements use the authenticated active dashboard. If
  interrupted, refresh to check read status. Repeating the same selection is
  safe. Reading, marking read and dismissing Windows alerts never resolve a
  question, clear review feedback, grant authority or control work.

## Private policy

The unpaused supervisor checks for decisions about every 30 seconds. Its
notification child reads optional `data/manifests/notifications.json` in
the private state directory on each run. Keep it out of version control.
These are the defaults.

```json
{
  "windows": "urgent",
  "showProject": true,
  "link": false,
  "reminderHours": 0,
  "summaryHour": 9
}
```

- **urgent** submits a Windows popup for an operator decision, such as
  a scoped product question or a proposal awaiting input. Only a registered
  project label, fixed decision wording and a numeric notice reference cross
  the desktop boundary. Set `showProject` to false to substitute “private”.
  Set `link` to true to allow a click to open the exact notice on the
  loopback dashboard. No sign-in token, job name or free text is in the URL.
- **silent** keeps decisions in the dashboard. Re-enabling Windows delivery
  can submit outstanding unread alerts. A malformed file disables desktop
  delivery, reminders and summaries until corrected.
- `reminderHours` is an integer from 0 to 8760. Zero disables reminders.
  A nonzero value renews a still-open request after that interval, even
  if you read it. Multiple missed intervals produce one reminder.
- `summaryHour` is an integer from 0 to 23 in the host's local time, or
  `null` to disable. The first poll at or after that hour records one
  private inbox summary for the day. Summaries and routine updates do
  not trigger Windows alerts.

The supervisor tracks one current alert per item. A changed decision,
revision or outstanding feedback version can replace it. Observation times
and repeated symptoms do not renew the alert. A confirmed outcome retires
the request while retaining its evidence. Unrelated safety notices may still
be unread. Submission to Windows never marks a notice read. Windows may
suppress a submitted popup. A failed or interrupted submission stays in the
inbox and can retry after 15 minutes. A crash after submission and before
recording its result can repeat that popup. There is no email or public
notification channel.
