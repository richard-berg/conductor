# Interrupted dashboard review

After a Git fetch failure before any reviewer model started, inspect the
original build, the specialist history, the sealed patch and the full new
main commit. Keep review decisions and vetoes held. For an unchanged
operator pilot only, the active release accepts one explicit request.

```powershell
node src/main.ts reconcile BUILD_ID --retry-review PATCH_SHA256 MAIN_SHA
```

This schedules fresh local verification and independent reviews. It does
not approve the patch, spend a repair, publish anything or resume a model
turn. The reviewed SHA can include changes to supervisor TypeScript files
outside the assigned paths. Other pilot inputs, the issue body and the
exact sealed patch must still match. A moved tip or changed permissions
stop recovery. Check the current delivery for the outcome.
