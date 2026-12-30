# Unattended Linux identities

Trust the operator, the Windows account owning the distribution, local
administrators and reviewed host code. Treat all unattended model clients,
repository code, worker output and imported data as untrusted. Keep STOP,
board intake off and delivery off during setup. A source update never
installs these controls, selects a release or enables an account.

## Service manager on WSL

Use a dedicated non-login service UID. Install the root-owned
[manager drop-in](../ops/60-conductor-isolation.conf) in
`/etc/systemd/system/user@UID.service.d/` for **only** that UID, alongside
the dedicated outbound setup. It hides mounted Windows drives, WSL helpers,
interop sockets and standard host engine sockets in the manager's mount
namespace. The WSL templates cover the manager, publisher and interactive
enrollment. Each mounts an empty read-only tmpfs over `/mnt` and binds back
only the root-owned regular file `/mnt/wsl/resolv.conf` read-only.
In this distribution `/etc/resolv.conf` is a symlink to that file.
Blocking all of `/mnt` also breaks DNS. Verify the symlink and ownership
before installation. Where DNS lives entirely outside `/mnt`, omit that
single file binding. Do not expose `/mnt/wsl` or change the distro resolver.
If WSL replaces the file, recheck DNS and the bound inode before the next
controlled manager restart. Validate additional drive roots or nonstandard sockets
separately. Keep the existing private network and privileged HTTP port
inside the manager. Check the [systemd namespace options](https://www.freedesktop.org/software/systemd/man/latest/systemd.exec.html)
against the installed version.

Before a controlled restart, check that the service is inactive, unselected
on first installation, has no other sessions or jobs, and inspect other
processes under that UID. Reload systemd and restart only this manager and
its dedicated outbound helper. From a transient user unit verify the actual
network namespace, read-only resolver, DNS and TLS, failed access to Windows
paths and interop, no service access to general host engine sockets, native
binary resolution and the original pause. Verify other users retain their mounts. Do not
change global WSL interop, shared mounts, Docker Desktop or other distros.

The drop-in covers descendants of that manager. A direct WSL launch under
the same UID does not enter these namespaces. Run service commands through
the manager. Reject missing or misconfigured controls during qualification.
The worker launcher needs its own constrained engine interface. Do not
restore Docker Desktop access or join the Docker group to make it work.

## Retiring an unused bootstrap identity

Identify the account by UID, home and name. Check distro default user,
logins, processes, scheduled tasks, service dependencies, linger, group
membership and any unique files before changing anything. Keep an
independent recovery copy where needed. For an unused account remove
privileged group memberships, lock the password, expire the account and
set a non-login shell. Preserve the private home and reserve its UID
to prevent ownership transfer. Verify the resulting groups, shell, lock,
expiry and absence of processes. This disables ordinary login. It does not
prevent access by a Windows administrator or revoke provider sessions.
Review any old credentials separately with their owners.

## Independent publisher

Leave both units uninstalled for monitoring. For later, separately approved
delivery, create a dedicated non-login publisher UID with no extra groups.
The templates use `conductor-publisher` and the existing private service
group `conductor-svc`. Only the service may belong to the latter. Keep
the developer, release issuer, publisher and service UIDs distinct.

Install an independently reviewed root-owned checkout including source,
adapters and registrations at `/opt/conductor-publisher`. Use a private
publisher home with `.local/share/Conductor/publisher/` mode 0700. Put its
own App key, matching public pins and publisher-controlled `allow.json` there
as 0600 files. Use a distinct new key, never the issuer's copy. Keys of
the same App still carry the App's full authority. The service gets only
the public pins and the separate release verification public key.

An example **closed** permission record follows. Grant only reviewed project
names with arrays of allowed scopes (`issues` for issue-only requests and
`delivery` for the regular delivery workflow, including authorized initiative
issues), an exact service source commit and a future Unix millisecond expiry.

```json
{"commit":"0000000000000000000000000000000000000000","expires":0,"projects":{}}
```

Install the [socket](../ops/conductor-publisher.socket) and
[per-connection service](../ops/conductor-publisher@.service) as root in
the system unit directory only when ready. Verify the runtime ownership
and permissions, service account, tools digest and isolation separately.
The socket is root-owned and group-restricted. The service child checks
selection, STOP and delivery before connecting and again after publisher
preparation. The publisher checks its permission file and pins twice.
Only the publisher requests an installation token and makes the fixed
GitHub operation. No token or general HTTP or Git interface crosses back.

The supervisor is trusted to authorize each exact candidate, target and
effect. The publisher limits the available operations and validates the
declared commit against policy. It cannot attest the caller's running code
or independently read the service's private queue. A compromised service
UID could request allowed operations during an active grant. Workers and
agent sandboxes must have no path to the socket. Withhold the socket and
grant outside approved delivery. A lost response requires reconciliation.
Never retry ambiguous writes. Withdraw permissions, stop the socket and
drain per-connection instances before rotating or retiring the publisher.

## Agent runtime

This is the intended deployment. Monitoring requires none of the execution
components. A PR, service bootstrap or login does not establish readiness.

```mermaid
flowchart TB
  subgraph Windows["Windows owner and local administrators"]
    W["WSL administration · effective root"]
    B["Chrome · dashboard client certificate"]
  end
  subgraph D["Conductor-Linux · Linux filesystem in WSL virtual disk"]
    R["root · systemd and network setup"]
    Dev["developer · interactive agents and private checkouts"]
    I["release issuer · private signing key"]
    P["publisher · separate private key and permissions"]
    subgraph S["service UID · private mount and network namespaces"]
      H["trusted supervisor · queue and release"]
      M["native account probe · login"]
      A["trusted Responses relay · plan grant"]
      T["trusted tool adapter"]
      subgraph C["per-turn Bubblewrap namespace · no uplink"]
        X["Codex · empty home and scratch space"]
      end
    end
    G["offline build guest · pinned source and disposable dependencies"]
  end
  W --> R
  B -->|mutual TLS via separately configured listener| H
  I -->|signed read grant| H
  H -->|authorized operation over Unix socket| P
  H --> M
  H -->|prompt in, events and answer out| X
  X -->|streaming requests| A
  X -->|one optional socket| T
  T -->|bounded pinned source| H
  T -->|builder only| G
  A --> O["OpenAI"]
  M --> O
  P --> GH["GitHub"]
  Dev --> GH
```

- Windows administration and Linux root can inspect the distribution.
  Mode 0700 homes separate ordinary Linux identities. Include the virtual
  disk and all backups in the credential perimeter. An interactive
  developer session remains outside this unattended runtime.
- The Linux [launcher](../src/agent-turn.ts) starts a rootless container
  per turn with separate user, process, network, IPC and mount namespaces.
  It drops capabilities and blocks nested user namespaces. The underlying
  host UID remains the service UID. Filesystem and process separation
  depend on the namespace and the small set of bind mounts. This shares
  the WSL Linux kernel. It provides neither VM isolation nor independent
  resource quotas. Bound CPU, memory and tasks on the service cgroup.
- The guest gets individual runtime files, the schema, a private procfs,
  minimal devices and temporary storage. No checkout, release directory,
  other jobs, host home, credential files, engine or publisher socket,
  system bus, interop endpoint or Windows drive is mounted. The private
  loopback listener forwards only to the per-turn Responses socket.
  The host chooses the model, tier, destination and credentials. Content
  and tool output can reach that model. Assume a compromised client can
  spend that turn's allowance. There is a request count and time limit.
- Builders can send scripts to the pinned, offline guest through the
  [worker adapter](../src/linux-tool.ts). Readers can request bounded
  pinned source through the [reader](../src/source-tool.ts). Inline-only
  turns get neither socket. These deterministic adapters run on the host.
  Treat all guest messages as untrusted, including the claimed usage and
  outcome. Keep independent export, review and verification.
- Install a trusted unprivileged `/usr/bin/bwrap` with support for
  `--disable-userns` and the reviewed native Linux x64 Codex CLI layout
  in the launcher. Test `node validation/agent-isolation.ts` under the
  actual service manager before dispatch, plus offline worker and emergency
  cancellation checks. Requalify on OS or client changes. Missing paths,
  disabled namespace creation or an incompatible CLI block execution.
  Never fall back to running an unattended turn in the host account.

## Future plan consent

Skip this section for monitoring. Use native meter enrollment only.
Before authorizing any future turn verify that workspace policy permits
the integration, the required model and tier are available on the plan,
and paid fallback is disabled. The provider interface is in preview.
Check [Sign in with ChatGPT](https://developers.openai.com/siwc/token-sharing-open-source/sign-in),
[session handling](https://developers.openai.com/siwc/token-sharing-open-source/profiles-and-sessions)
and [request limitations](https://developers.openai.com/siwc/token-sharing-open-source/preview-limitations).
Live compatibility requires a separate authorized qualification.

1. With a selected release, STOP present, monitoring, board intake and
   delivery off, identify the native login's physical directory using
   the route report. Keep the scheduler idle. Use a trusted interactive
   service terminal in the manager. Ensure a private, temporary browser
   path to its loopback callback. The private network normally prevents
   direct access from Windows. For this interactive enrollment only,
   a root administrator can instead use the transient unit below in
   the distribution network namespace. Check the selected release
   path independently and ensure WSL loopback forwarding works. Keep
   the service UID and restricted paths. Do not expose any LAN port.

   ```bash
   # From the verified selected release directory as Linux root
   systemd-run --pty --wait --collect --uid=conductor-svc \
     --working-directory="$PWD" --setenv=HOME=/home/conductor-svc \
     --setenv=PATH=/usr/local/bin:/usr/bin:/bin \
     -p NoNewPrivileges=yes -p PrivateTmp=yes -p UMask=0077 \
     -p TemporaryFileSystem=/mnt:ro -p BindReadOnlyPaths=/mnt/wsl/resolv.conf \
     -p 'InaccessiblePaths=-/run/WSL -/init -/usr/lib/wsl -/run/docker.sock -/run/containerd' \
     -p 'UnsetEnvironment=WSL_INTEROP WSLENV WSL_DISTRO_NAME WSL2_GUI_APPS_ENABLED' \
     /usr/bin/node src/plan-enrollment.ts premium-1
   ```
2. For either method run the enrollment command once, replacing
   the argument with the physical directory name. Follow the printed URL
   in the operator browser within five minutes. Check the verified email,
   workspace and requested permissions before consenting. The provider
   binds the issued client ID to the selected workspace. A matching email
   alone cannot identify that workspace. Confirm the workspace locally
   only if it matches. The listener closes after the callback. Never paste tokens,
   authorization codes or callback URLs into a shell or support chat.
3. The host checks the signed identity, nonce, issuer, client, email and
   grant scope, then rechecks the native profile. It stores a host ID and
   one owner-only grant per physical profile under
   `~/.local/share/Conductor/plans/`. This does not enable a route.
   The native headroom reading does not prove that the grant works or
   that both interfaces meter usage identically. Verify that separately.
4. Refreshes serialize and replace rotating credentials atomically. After
   an interruption check for a stale sibling `.lock` only with all users
   of the grant stopped. Verify no renewal is active before removing it.
   Reauthorize the original identity on expiry or uncertain renewal.
   For retirement, stop work, disable the route, revoke the provider grant
   and remove its local record. Native logout is separate.
