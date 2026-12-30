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
