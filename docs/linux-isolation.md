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
namespace. Validate any additional drive roots or nonstandard sockets
separately. Keep the existing private network and privileged HTTP port
inside the manager. Check the [systemd namespace options](https://www.freedesktop.org/software/systemd/man/latest/systemd.exec.html)
against the installed version.

Before a controlled restart, check that the service is inactive, unselected
on first installation, has no other sessions or jobs, and inspect other
processes under that UID. Reload systemd and restart only this manager and
its dedicated outbound helper. From a transient user unit verify the actual
network namespace, failed access to Windows paths and interop, no service
access to any general host engine socket, native binary resolution, outbound
TLS and the original pause. Verify other users retain their mounts. Do not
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
