# Local recovery enrollment

Recovery grants are off by default. Existing automatic-delivery projects with trusted push targets retain their integration holds independently of enrollment.

Only the selected installed supervisor reads `recovery-policy.json` directly inside its bound data directory, outside the release checkout. Provision that directory and file under the operator account with access restricted to the operator and trusted supervisor. On Windows verify the directory and file ACLs, including inherited rights. Do not use aliases, junctions, links, checkout files, environment overrides or worker mounts. No deployment or candidate supplies this file.

Use UTF-8 JSON without a BOM, duplicate keys, escape aliases, comments or extra fields. The maximum size is 64 KiB. The complete disabled configuration is `{"version":1,"projects":[]}`.

Each entry requires the exact registered `project`, `repo`, numeric `repositoryId`, `branch` and numeric `workflow` from the trusted installation's target registration. Only active, automatically delivered, non-directed projects with trusted push coverage qualify. Specify one or both of the following objects.

- `repair` requires `job`, `tip`, `signal`, `paths` and `expires`. Pin the configured failing job, full lowercase 40-hex target SHA and lowercase 64-hex diagnostic digest from the incident. Use one to four distinct existing source or test files with exact repository-relative paths. TypeScript projects accept source or test directories at the root or under an application or package. Python projects require Python source files. No globs, creation, traversal or configuration overrides are allowed. Review the actual files and evidence before granting permission.
- `retest` requires explicit Boolean `managed` and `operatorUpdates` values and `expires`. Enable at least one class deliberately. Managed recovery can resume an eligible reviewed CI hold. Operator updates can request fresh validation on an eligible same-repository operator branch. Neither grants a main repair, readiness or merge permission. See [retest qualification](retest.md) before enabling either class.

Across the entire repair candidate, test files may receive at most one added static string output matching an existing single-port fixture literal, with unchanged declaration, port and closing brace in the same hunk. Other fixture shapes, executable edits and changes to existing test lines require separate inspection.

Each expiry is an absolute UTC Unix timestamp in milliseconds. Choose a short interval. Within a supervisor command, expiry uses the latest observed time. Clock rollback cannot restore an expired grant, and an invalid clock reading withdraws all remaining permissions. Remove an object to withdraw its permission, or remove the file to withdraw all grants. Replace the complete file atomically under the same private ACL. A malformed document disables all grants. A changed or unreadable snapshot stops further recovery authorization in the current supervisor command. New grants are considered on a subsequent command. A changed repair grant cannot authorize a previously commissioned assignment.

Permission alone queues no work. Discovery still checks the existing switches, pauses, incident evidence, competing work and verification prerequisites. Inspect main-health and the assignment history for actual progress. Revocation cannot recall a submitted GitHub operation. Reconcile uncertain results before taking further action. A repair requires verified green target evidence before the incident closes.
