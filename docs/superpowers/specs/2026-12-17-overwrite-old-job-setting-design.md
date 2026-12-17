# Overwrite: erase or move to Trash (user setting)

## Intent
Overwrite re-runs a job in the same slot. Today it permanently erases the old
output. RELION instead moves the old job to Trash. Users differ: erase saves
disk (a 3D classification can be tens of GB, and most jobs are reproducible),
Trash is recoverable. Make it a per-user setting, default **erase**.

## Goals / non-goals
- Goal: setting `overwrite.old_job` = `erase` (default) | `trash`.
- Goal: one code path (`JobRunManager._clean_for_overwrite`) serves command and custom jobs.
- Non-goals: downstream-dependency warning, Continue button, Class2D/Inimodel Continue.
- Anti-goal: never silently erase when the user chose Trash (a failed move aborts the run).

## Approaches
1. Setting read inside `_clean_for_overwrite` (chosen): single shared path, no API change.
2. Per-request flag from the frontend: two sources of truth, stale pages can disagree with Settings.
3. Always Trash (RELION exact): disk cost, rejected by the user.

## Design
- `project_manager.GLOBAL_SETTINGS_DEFAULTS["overwrite.old_job"] = "erase"`; any value other than `"trash"` is treated as erase.
- Trash mode: `move_to_trash` + `write_trash_sidecar` (same as Delete), recreate the folder, copy back OVERWRITE_KEEP files. An existing Trash copy of the same slot is replaced (as RELION's `rm -rf`); the confirm text says so. A failed move leaves the old output in place and aborts the run.
- Settings popup: dropdown under "App behavior"; Overwrite confirm text follows the setting.
