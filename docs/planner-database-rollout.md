# Planner database rollout

The planner is private to each signed-in super admin (Supabase Auth user ID).
Existing finance tables and browser data are not modified by the planner.

## Production status and release

Both `20261230_planner_tasks` and the additive `20261231_planner_daily_tracking`
migration have been applied to the user-identified `backup` project and
recorded in Prisma's migration ledger. RLS and the absence of PUBLIC, anon and
authenticated table privileges were verified. The application code in this
branch is **not deployed**.

Before release, confirm the target, backups, migration history, privileges and
production application database role. Do not use `db push` or `migrate reset`
in production. Any live E2E test must use a transaction with rollback and must
not persist test data. Production app role compatibility and end-to-end browser
flow still need verification during deployment.

## Daily features and rules

- A daily reflection has two fields, each at most 2,000 characters. Save it
  explicitly. A note-only day appears in the date archive.
- Copying an unfinished task to the next day retains its original. Repeating the
  operation does not duplicate the copy while it exists. If the copy was
  deleted, copying it again recreates it.
- The weekly overview covers the selected day and previous six days.
- A successful streak day has at least one task and all tasks completed; an
  empty or incomplete day breaks the streak. Today may still be in progress, so
  yesterday can be the most recent completed day.
- Up to 50 daily habits may be configured per account. When the planner is
  open, it prepares an active habit for the browser's current local date once,
  including on creation/resumption. There is no background scheduler or
  backfill for missed days. Pausing stops future preparation without deleting
  tasks. Deleting a generated task does not recreate it that day. The
  occurrence marker and task are written atomically.
- Download planner data exports saved tasks, notes and habit settings as JSON;
  it cannot yet be imported into the app. Unsaved reflection edits and internal
  occurrence markers are not included.

## Existing browser data

The old `discipline-tracker-v1` data is only in the original browser and site
origin. After rollout, open the planner there, download the browser backup, then
choose **Import browser tasks**. Import is explicit, inserts missing tasks
without overwriting database tasks, and does not delete the browser copy. Each
admin's database tasks belong to their authenticated user ID. A different
Supabase Auth user or a different site origin will not automatically see them.
Repeating an import can restore tasks that were deleted from the database.
The old browser export is JSON; the current UI does not import arbitrary files.

If the database or authentication is unavailable, the UI reports an error,
prevents edits, and leaves the original browser backup alone. Never clear browser
site data until the import and backup have been verified.
