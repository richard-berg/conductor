# Where Conductor runs and who can use its credentials

**The Windows account that owns the WSL distribution is a Conductor
administrator in practice.** Chrome is the only Windows application needed
to *use* the dashboard. Someone who controls that Windows account can also
start Linux as root. If the desktop or its development agents must be outside
the trust boundary, put the service on a separately administered Linux host
before enrolling valuable credentials.

This guide describes the **paused monitoring target**. The diagrams show the intended
deployment. Verify the actual installation separately. The
[operating procedure](monitoring.md) covers individual opt-ins. The
[automation pipeline](../ARCHITECTURE.md) requires additional trust and
permission. Keep it off throughout monitoring.

## 1. One computer, several kinds of isolation

```mermaid
flowchart TB
  subgraph win["Windows host"]
    owner["Windows user owning distro"]
    browser["Chrome client"]
    owner --> browser
    subgraph vm["WSL 2 utility VM · kernel shared with other distros"]
      subgraph distro["Dedicated Conductor distribution"]
        admin["Linux root"]
        dev["Developer UID"]
        issuer["Issuer UID"]
        svc["Service UID"]
        admin --> dev
        admin --> issuer
        admin --> svc
      end
    end
    desktop["Docker Desktop"]
    owner -->|"WSL administration"| admin
    dev -.->|"interop"| owner
  end
```

The Windows user who owns the distro can act as Linux root, which can
act as each Linux user. Interop may allow a return path to the same Windows
session. The [storage diagram](#6-storage-placement-and-recovery) shows how
the accounts share a disk. Docker Desktop is shown as a neighbor. Its backend and
storage depend on its configuration. It supplies no runtime service here.

| Boundary | What it buys | What can still cross |
| --- | --- | --- |
| Windows accounts | WSL distributions are registered per Windows user. A second standard account does not inherit that registration. | The owner can choose an existing Linux user, including root. Trust host administrators, storage operators and backup readers with access to unencrypted data. |
| WSL 2 utility VM | Linux runs under a real Linux kernel. A distro has its own root filesystem, processes and mount namespace. | Distributions in the same utility VM share the kernel, resources and normally networking. Do not treat a second distro as a second security VM. |
| Linux UIDs | With private homes, normal filesystem access by a different unprivileged UID is denied. A non-login shell discourages interactive use. | Root, privileged host control and processes running under the owning UID remain trusted. Two worktrees or six profile directories under one UID give no such separation. |
| Private network namespace | The service manager and its children can have their own loopback and interfaces. | The filesystem and UID are unchanged. Another process deliberately placed in that namespace can reach its loopback. Outbound connectivity also allows data to leave. |
| Container or guest VM | Containers can restrict mounts, capabilities and networking. A separate guest VM has its own kernel. | A container shares its host kernel. A privileged engine controller can often mount host files. A VM administrator still controls its disks and lifecycle. |

Microsoft documents the [WSL 2 shared resources](https://learn.microsoft.com/en-us/windows/wsl/about),
[per-user registration](https://learn.microsoft.com/en-us/windows/wsl/setup/environment)
and [user selection](https://learn.microsoft.com/en-us/windows/wsl/basic-commands).

### Follow a file in both directions

- **Linux → Windows.** A drive such as `/mnt/c` exposes Windows files under
  Windows access rules. Linux permission bits there can be synthesized.
  A downloaded PEM may therefore be reachable from a development session.
  [Windows interop](https://learn.microsoft.com/en-us/windows/wsl/interop)
  can also launch programs as the Windows user. If available to an agent,
  that Windows identity can administer WSL. Do not rely on the agent's
  lack of Linux sudo alone.
- **Windows → Linux.** Ordinary `\\wsl.localhost\DISTRO\home\…` file browsing
  uses the distro's default Linux identity. A denied file open there says
  little about the owner's separate WSL administration rights.
  [WSL file permissions](https://learn.microsoft.com/en-us/windows/wsl/file-permissions)
  describe both directions.
- **Linux → Linux.** Each distro has its own filesystem tree. Explicit shared mounts, sockets, Windows paths and forwarded
  ports are bridges. Avoid shared mount changes, global WSL shutdown or
  Docker Desktop changes during Conductor maintenance.

If the desktop is trusted but development code is not, isolate that code
from Windows drives, interop, host sockets and administration. Removing a
Windows directory from PATH alone does not remove access. A Linux VM whose
management plane and disks are inaccessible to the desktop user is a stronger
choice. A separate disk alone changes capacity and failure modes.

## 2. Browser and service

```mermaid
flowchart TB
  chrome["Chrome · client private key stays with operator"]
  forward["Host loopback · TCP forwarding only"]
  subgraph private["Private service network namespace"]
    tls["HTTPS · server key, client CA and leaf pins"]
    http["HTTP 127.0.0.1:43127 · privileged"]
    verify["Local selector and health checks"]
    app["Selected supervisor and dashboard"]
    read["Scheduled readers"]
    verify --> http
    http --> app
    tls --> app
    app --> read
  end
  chrome -->|"mutual TLS"| forward
  forward -->|"unchanged TLS bytes"| tls
  read -->|"outbound HTTPS via private egress"| apis["Provider APIs"]
```

With WSL [localhost forwarding](https://learn.microsoft.com/en-us/windows/wsl/networking),
a Linux loopback listener can be accessible to Windows. Put **only the
authenticated HTTPS port** on the host side. Never forward the HTTP endpoint.
The forwarding process needs no keys. The service manager's private network
and the forwarding and egress helpers are installation infrastructure.
The [user unit](../src/conductor.service) alone does not create them.
Check the namespace of the running process, including maintenance commands.
Choosing the service UID alone does not join its network namespace.

[Browser authentication](../src/browser.ts) requires TLS 1.3, a valid client
chain and a matching leaf fingerprint. The operator can see sensitive data
and, outside monitoring, may have controls even with STOP set. An optional
observer can only GET `/api/v1/status` for release, pause and job counts.
It cannot see the full monitoring dashboard. [Dashboard code](../src/dashboard.ts)
rejects writes while a valid monitoring grant is active. Stopping observation
can restore operator controls. Treat the operator certificate as privileged.

A client certificate proves identity to the server. It does **not** prove
the server's identity to Chrome. If using a self-signed server leaf without
installing a root, compare its SHA-256 fingerprint with an independently
verified Linux record before accepting any browser warning. Stop on a mismatch
or if the browser refuses the connection. Review again on rotation. The public
client CA on Linux is independent of Windows root trust. Keep its signing key
and all client private keys out of the service.

## 3. Credential inventory

All Linux paths below are relative to **that row's account** under
`~/.local/share/Conductor/`. The issuer and service can have identically
named directories with different owners and contents.

| Principal and material | Where it stays | Authority if copied or misused |
| --- | --- | --- |
| Windows operator | Personal client certificate and key available to Chrome | Operator dashboard privileges. Remove the leaf pin and replace the identity if exposed. A downloaded PEM or exported PFX is a separate copy. |
| Linux developer | Own checkout, GitHub login, local AI clients and raw sessions | Developer permissions only in the intended flow. No service requires a copy. Treat Windows bridges as a separate risk. |
| Linux issuer | `publisher/private-key.pem` and `publisher/app.json` for the release App | The key represents the **whole App** across its installations. A new key on the same App does not narrow permissions. Review installations and revoke the specific key in GitHub if exposed. |
| Linux service during release | `publisher/app.json` and `release-reader/public-key.pem` are public verification data. Temporary `release-reader/grant.json` contains a bearer token. | Pins need integrity. A signed token can still be used by its holder until revoked or expired. Remove the grant after use. Keep the issuer private key out. |
| Linux service for HTTPS | `browser/server.key`, `server.pem`, `clients.pem` and `access.json` under `browser/` | The server key can impersonate the site. The public chain and fingerprints determine which clients are admitted. |
| Linux service for repository inventory | `monitor/reader.pem` and `monitor/app.json` for a **different**, read-only App | A stolen key can read within the App's installed scope, potentially including private source. A normal poll uses one repository token at a time. |
| Linux service for OpenRouter | `monitor/openrouter.key` | Workspace-scoped **Read Only** management access. May reveal usage and business information beyond the chart. Require scope at the provider. No inference key is needed. |
| Linux service for Codex headroom | Six `codex/LANE/auth.json` files in distinct Codex homes | Real ChatGPT sign-ins. Code running as this UID can potentially reuse **all six**. Meter-only is a Conductor policy. It does not narrow provider credentials. |
| Developer-side Claude Code, Pi and local Codex | Each developer's own environment, including any existing provider credentials | Export selected counters. No Anthropic key, Pi provider key, developer Codex login or OpenAI API key enters the service for this. |
| Future publisher | Outside the monitoring service in the intended design | Write-capable authority. No write key or delivery path is needed for the dashboard. See the implementation gap below. |

### Compare with Windows

| Mechanism | What protects a stored copy | What an authorized process can do |
| --- | --- | --- |
| Windows Credential Manager, generic credential | Windows manages the credential set associated with a logon session. | A process with the appropriate user token can request a generic credential via [CredRead](https://learn.microsoft.com/en-us/windows/win32/api/wincred/nf-wincred-credreadw). Do not assume per-application isolation. |
| Prior Conductor OpenRouter collector | The [retired script](https://github.com/richard-berg/conductor/blob/77794a5503eeadaa66eddd1de67f66328d13bfaf/Save-OpenRouterKey.ps1) saved a user-scoped DPAPI ciphertext file under `%LOCALAPPDATA%\Conductor\secrets`. | [DPAPI](https://learn.microsoft.com/en-us/windows/win32/api/dpapi/nf-dpapi-cryptprotectdata) normally requires the same user credentials and computer to decrypt. The running collector could read the key. This describes OpenRouter only. |
| Current Linux service | Native files with private ownership. Provision homes and credential folders as 0700 and secrets as 0600, with umask 0077. [Path checks](../src/host-paths.ts) reject unsafe owners, links and permissions. | A process with file access reads usable secrets directly. Conductor adds **no per-secret encryption**. Copying a readable PEM, token file or disk image can transfer credentials. |
| Encrypted host volume or backup | [BitLocker](https://learn.microsoft.com/en-us/windows/security/operating-system-security/data-protection/bitlocker/) can protect a locked volume. Encrypt backup destinations independently. | Once unlocked, ordinary access rules apply. An export to another volume does not inherit the source's encryption. |

The old Windows setup concentrated access in the interactive account.
Linux separates ordinary users and allows unattended service operation.
The cost for OpenRouter is losing the extra encryption on a copied file.
[Codex supports a keyring](https://developers.openai.com/codex/auth/),
but [Conductor explicitly selects file storage](../src/host.ts) and checks
`auth.json`. A keyring change would require code and unattended restart
tests. Even a vault that hands a process a reusable secret cannot protect it
from a compromise of that running process. A separate collector returning
only readings would reduce what the dashboard process could steal. That
would be new development.

## 4. What crosses the monitoring boundary

```mermaid
flowchart TB
  subgraph devices["Participating Linux development environments"]
    logs["Claude Code, Pi and Codex session logs"]
    status["Optional Claude status line"]
    exportUsage["Developer-owned exporter"]
    logs --> exportUsage
    status --> exportUsage
  end
  exportUsage -->|"local write or authenticated transfer"| drop[("Per-producer usage.json")]
  subgraph service["One service UID"]
    imports["Report importer"]
    inventory["GitHub inventory reader"]
    usage["Workspace reader"]
    meters["Codex app-server probes"]
    local[("Private state and caches")]
    dash["Dashboard"]
    imports --> local
    inventory --> local
    usage --> local
    meters --> local
    local --> dash
  end
  drop -->|"read counters"| imports
  git["GitHub"] <-->|"scoped token and queries"| inventory
  orouter["OpenRouter"] <-->|"read-only analytics"| usage
  ai["ChatGPT"] <-->|"account and limits"| meters
```

The four readers are separate functions with the **same OS authority**.
The dashboard displays derived data. It needs no provider tokens in browser
storage. The underlying service account still has access to the enrolled
secrets. The following intervals apply while monitoring is enabled.

| Source | Data flow and limitations |
| --- | --- |
| [GitHub](../src/github-monitor.ts) · 5 min | Exchange the reader App signature for a checked single-repository token. Query registrations including Conductor, issues, PRs, conflicts and check rollups. Honest Onions and Tactus have native queue data. The other three managed projects have local reservations only. No baseline, adoption, issue claim, repair, publication or merge. A rollup cannot prove branch protection passed. |
| [OpenRouter](../src/openrouter.ts) · 5 min | Query 30 days of usage, reconcile recent settlements and compare aggregate totals. Match Pi generations by hashed ID to avoid double counting. Preserve unmatched traffic as unattributed. [Workspace scoping](https://openrouter.ai/docs/api/api-reference/analytics/query-analytics-data) excludes legacy unassigned traffic. |
| [Codex](../src/host.ts) · 1 min | Four Premium weekly meters and two Standard weekly plus five-hour meters. Verify identity, workspace, tier and reset windows. Readings expire after two minutes or at reset. Device sign-in for meters leaves dispatch routes disabled. No model turn is needed. |
| [Developer reports](../src/sessions.ts) · 1 min | Expect exports about every five minutes. A missing, invalid or old report is a coverage gap. Interactive Codex logs exclude exec jobs. Counters are self-reported diagnostics, never routing evidence. |
| [Claude limits](https://code.claude.com/docs/en/statusline) · on activity | The optional status line samples percentages and resets for five-hour and seven-day windows. The next report carries the sample. A fresh report can contain an old sample. No background Anthropic account poll. Never add percentages across machines. |

[Exporters](../src/usage-export.ts) run where the logs live. Keep raw
transcripts, prompts, paths and login files there. Reports include timestamps,
project labels, provider, model, hashed identifiers and token counters.
These still reveal activity. For each environment use a separate **receiving
host** producer UID, an administrator-owned parent and a service-only reader
group. Use a 2750 alias directory and atomically replace its 0640
`usage.json`. The service checks `monitor/sources.json`, ownership, size,
link count and schema. Same-numbered UIDs in unrelated VMs do not establish
identity. A remote source needs an approved authenticated transfer into that
drop. The exporter does not provide a remote transport. Never mount a whole
home or grant the service control of an existing container to collect counters.

### STOP and the emergency boundary

- **Paused, observation off.** STOP exists, board intake and delivery are
  disabled. Startup and credential installation alone do not authorize
  monitoring. The supervisor can still maintain its heartbeat and dashboard.
- **Paused, observation on.** A separate [grant](../src/monitoring.ts) binds
  the selected release to this specific STOP file. [The scheduler](../src/scheduler.ts)
  runs only these four readers. Local records do change. Restarting the
  same selection and pause can retain consent. A new STOP, release change,
  enabled switch or [campaign cutoff](../src/policy.ts) invalidates it.
- **Stop observing.** Ordinary stop renews STOP and prevents further
  scheduled polling. Allow in-flight operations to drain. Emergency stop
  additionally records a cancellation generation independent of the jobs
  database. Watchdogs signal verified scheduled process groups, including
  readers. Check survivors. Neither operation revokes credentials, recalls
  requests, cancels GitHub queue entries, stops developer timers or guarantees
  cleanup of detached guests. The dashboard remains available for inspection.

These are controls on trusted software. A compromised service UID can
alter files it owns. Withhold write credentials and worker access as
independent safeguards.

## 5. How a release reaches the service

```mermaid
sequenceDiagram
  participant O as Operator
  participant I as Separate issuer
  participant G as GitHub
  participant S as Trusted selector
  participant V as Offline validation container
  participant U as Service manager
  I->>G: Request Conductor-only read token
  G-->>I: Contents and Actions read plus metadata
  I->>S: Signed temporary grant via private pipe
  S->>G: Verify main and successful push attempt
  O->>S: Independent approval for exact release tuple
  S->>V: Candidate archive on stdin
  V-->>S: Exit status
  S->>S: Recheck approval, release, pause and queue
  S->>U: Select release and request start under lock
  U-->>S: Confirm version and commit on private loopback
```

Use a clean tools revision distinct from the release. The selector and
launcher share the service UID. [Release checks](linux-release.md) keep
unselected candidate tests inside the offline container. The operator
approves the action, repository, branch, tools,
commit, validation image and successful workflow attempt. Activation includes
offline validation. Approval, a successful check and an actual selection
are distinct records. A service UID compromise can also change a local
approval. The [selector](release-continuity.md) is the only activation path.

The [release reader](../src/release-reader.ts) calls the signed-grant path
a trial. The same path works with a persistent service account. The presence
of `release-reader/` selects it. Without that directory the code attempts
local issuance. Keep the issuer key exclusively with the issuer. The grant
is signed for integrity and contains a usable [installation token lasting
about an hour](https://docs.github.com/en/apps/creating-github-apps/authenticating-with-a-github-app/generating-an-installation-access-token-for-a-github-app).
Use a private pipe and a protected temporary file. Remove it after the attempt,
including on failure. Do not include it in backups.

[Release validation](../src/release-check.ts) needs a reviewed native
engine and pinned offline image. The container gets a tar stream, no service
home, sockets or external network. The caller controlling a
[rootful Docker daemon](https://docs.docker.com/engine/security/) has powerful
host access. Giving the service unrestricted daemon access can defeat the
issuer UID boundary. Require a constrained launcher or an independently
isolated engine before relying on that separation. This guard is deployment
work. The user unit does not provision it. Keep Docker Desktop and existing
devcontainers out of this path.

### Where agent code runs

Assume the Windows owner, local administrators and the deterministic
supervisor are trusted. Treat unattended agents and repository code as
untrusted. **Today the build shell is isolated, but the agent client runs
on the Linux host.** A dedicated WSL distro is compatible with this trust
model for monitoring. Container-only agent execution remains future work.

| Activity | Process and authority in the current implementation |
| --- | --- |
| Paused monitoring | The [scheduler](../src/scheduler.ts) starts fixed readers. For an enrolled meter, [the probe](../src/host.ts) briefly starts native `codex app-server`, requests account and rate-limit data and closes the pipe. It starts no model turn and provides no coding tools. |
| Unattended model turn | The [host launcher](../src/host.ts) starts ephemeral `codex exec` as the service UID with one selected profile. It requests a read-only sandbox and disables the built-in shell, unified execution, apps, plugins, subagents and web search. These settings limit model actions. They do not give the client process its own OS identity or isolate the other profiles from that UID. Repeated short turns still count as unattended execution. |
| Build and debug | The [shell bridge](../src/linux-tool.ts) checks the supervisor-selected container and sends scripts there over stdin. It requires a non-root user, dropped capabilities, no privilege escalation, offline networking, a read-only root and only temporary mounts. The model cannot choose a host command or a different worker through this tool. |
| Review and planning | Supply evidence and, where enabled, a [bounded source reader](../src/source-tool.ts) pinned to the chosen repository and commit. No build shell. Treat tool results and verdicts as untrusted input. |

**Target before unattended dispatch.** Put the agent client in a disposable
sandbox separate from both the supervisor and the offline code container.
Allow only the selected provider session and job-specific tools. Keep
authentication and engine control in trusted helpers. A builder can submit
a script to its assigned worker and receive bounded output. A reviewer can
read selected evidence. Neither role needs arbitrary host file access,
Windows interop, shared drives, service loopback, Docker sockets, unrelated
profiles or GitHub keys. Do not pass reusable credentials to repository code.

Verify those limits on the actual deployment before enabling jobs. Test that
an agent cannot reach another job, a host or Windows path, the private
dashboard or a credential outside its assignment. Require the same checks
for any independently managed devcontainer before treating it as isolated.
Conductor cannot enforce how other agents are launched.

### If automation is ever authorized

```mermaid
flowchart TB
  intake["Separately authorized intake"] --> queue[("SQLite assignments and jobs")]
  queue --> host["Trusted host and native model client"]
  host -->|"one scoped tool"| worker["Non-root offline build container"]
  worker <-->|"Tactus fixtures on job loopback only"| vm["Disposable KVM guest and its own Docker engine"]
  worker -->|"restricted export"| verify["Fresh verification and independent review"]
  verify -->|"approved exact candidate"| pub["Publisher boundary required"]
  pub -->|"scoped write token"| pr["GitHub PR and CI"]
  pr --> native["Native merge queue"]
  pr --> managed["Conductor-managed integration"]
```

The diagram shows the current host client and its build tool. The offline
[worker](../src/linux.ts) gets scoped source, dependencies and job tools.
Keep credentials, GitHub access, host engine sockets and home mounts out.
The [Tactus fixture VM](../validation/engine/README.md) is an additional
guest for a disposable database engine. The trusted launcher alone gets
KVM. This is separate from both the WSL utility VM and release validation.
Review what source and evidence may reach a model before enabling jobs.

**Publisher separation is unfinished.** The [write path](../src/identity.ts)
expects the calling account to have the App private key. Ordinary automation
reads also have separate [identity assumptions](operations.md#dedicated-publisher).
The release issuer signs read grants only in this design. It does not
provide a remote publisher. Keep delivery disabled until write operations
run under an independently authorized identity with narrow inputs. Never
solve this by putting the issuer PEM or the operator's GitHub login in the
monitoring account.

## 6. Storage placement and recovery

Plan capacity from the **outside in**. A [WSL virtual disk](https://learn.microsoft.com/en-us/windows/wsl/disk-space)
grows on a Windows volume. Linux free space is a guest limit. Windows free
space on the volume holding the VHDX is a second, independent limit.
Neither tells you how large a consistent backup will be.

```mermaid
flowchart TB
  volume["Windows storage volume"] --> vhd["Distro ext4.vhdx"]
  vhd --> root[("Linux ext4")]
  root --> homes["Private homes and credentials"]
  root --> state["SQLite, evidence and releases"]
  root --> scratch["Worktrees, image layers and scratch"]
  other["Possibly another Windows volume"] --> swap["WSL swap and host temporary files"]
  state -.->|"consistent encrypted copy"| backup["Independent recovery storage"]
  homes -.->|"separate secret recovery policy"| keys["Reissue or protected escrow"]
```

The tree shows the common single-disk layout. Check actual mount points.
Separate directories and user accounts still compete for space. WSL
[swap configuration](https://learn.microsoft.com/en-us/windows/wsl/wsl-config)
belongs to the utility VM. Moving the distro may leave swap, crash dumps,
Windows downloads, backups and Docker Desktop disks elsewhere.

| Data class | Linux location | Placement and recovery |
| --- | --- | --- |
| Private authority | Account homes, `.local/share/Conductor/{browser,codex,monitor,publisher,release-reader}` | Small, high sensitivity. Keep on protected native storage. Prefer re-enrollment for replaceable credentials. Protect any necessary escrow independently. Never archive live grants as ordinary app data. |
| Installed software and decisions | Service `.local/share/Conductor/` including bootstrap, releases, pointers, approvals and receipts | Preserve the installation path, ownership, selection history and verified inventory. Keep space for current and incoming releases and recovery. An old approval does not authorize a restore. |
| Durable operational records | Service `.local/state/Conductor/` including SQLite, sidecars, STOP, binding, holds, runs, private artifacts and unpublished work | Low-latency native filesystem. Back up as a coherent set with indispensable Git objects and release evidence. These records can contain private source and decisions. |
| Derived observations | Same state tree, including `github-*.json`, `session-usage.json` and `openrouter-usage.json` | Rebuildable only within available source history. Keep private. Decide how much history is worth retaining. |
| Developer inputs | Developer homes and `/var/lib/conductor-usage/ALIAS/usage.json` on the receiver | Raw logs stay at source. Budget and back up developer work separately. Replaceable reports may be regenerated. |
| High-growth storage | Private checkouts, dependencies, engine store, validation scratch and future job workspaces | Good candidates for separate fast native storage. Distinguish disposable caches from unpublished changes and irreplaceable offline images. Record image digests and rebuild inputs. Never share a live engine store. |

**Capacity check.** Budget for peak concurrent scratch, image extraction,
release overlap, WAL growth, verification copies and temporary backup space,
plus a reserve for the OS and other workloads. Measure guest filesystem
usage, VHDX allocation and free space on the actual host volume separately.
Do not add the size of files inside a VHDX to its size when counting host
usage. Deleting Linux files does not guarantee immediate host space recovery.
Avoid putting live [SQLite WAL](https://www.sqlite.org/wal.html), engine
layers or active Git worktrees on Windows drive mounts, network shares or
sync folders.

**Recovery check.** Stop observations, preserve STOP, drain writers and
coordinate a consistent snapshot. A live copy of the database file alone
can miss committed WAL data. SQLite's [backup API](https://www.sqlite.org/backup.html)
covers database contents only. Preserve related artifacts, bindings and
receipts at a compatible point. Encrypt exports and store an independent
copy outside the machine. A whole-distro export can include every user's
credentials, private work and prior monitoring consent. Protect it accordingly.

Restore offline with outbound access blocked and automatic service startup
prevented. Confirm ownership, absolute paths, integrity, selected revision,
one writer, current holds and external effects. Renew STOP and verify
monitoring, intake and delivery are off before reconnecting. Review
credentials and reissue where necessary. Never run the original and restored
writers together. Follow [Linux recovery](linux-operations.md#roll-out-and-recover)
before resuming anything.
