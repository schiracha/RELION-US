"""
project_manager.py — lets RELION-US point at any RELION project directory
at runtime instead of a folder hardcoded relative to where the backend
happens to live ("Do I have to run this from the working directory?").
Also owns lightweight persistence of run-history *summaries* per project,
so switching projects and reloading the GUI shows that project's own job
history rather than whatever the app's in-memory state happens to contain
(which is reset on every backend restart).

What counts as a RELION project directory:
A folder is recognized as a RELION project the same way RELION's own GUI
effectively does — it already has `default_pipeline.star` (RELION's own
pipeline-state file, written by the real GUI or by `relion_pipeliner`), OR
it has a `.relion_us/` marker directory created by RELION-US the first
time it was pointed at that folder. Anything else is treated as "not a
project yet" and the frontend prompts: start a new project here, or pick
a different folder.

(If you have a project folder from before this app was renamed from
"RELION Job Manager" to RELION-US, it'll have an old `.relion_job_manager/`
marker instead — either rename that folder to `.relion_us/`, or just start
the project fresh here; either is safe, since the marker only ever holds a
history summary, never anything RELION itself reads.)

We deliberately do NOT fabricate a `default_pipeline.star` ourselves when
starting a "new project" — that's RELION's own file format, and RELION's
own tools create it correctly the first time a job actually runs there.
Writing a fake/empty one here risks the exact class of problem this whole
app exists to avoid (something inserted under the hood that the user didn't
ask for and can't see). We only ever create our own marker + history file.
"""
from __future__ import annotations

import json
import os
import re
import shutil
import time
from pathlib import Path
from typing import Any

MARKER_DIRNAME = ".relion_us"
HISTORY_FILENAME = "run_history.json"
RELION_PIPELINE_STAR = "default_pipeline.star"
# Matches real RELION's own Trash directory name exactly (PipeLine::
# deleteNodesAndProcesses, src/pipeliner.cpp: `mv -f <dir> Trash/...`) --
# deliberate, not a coincidence: a project later opened in RELION's own
# GUI sees RELION-US-trashed jobs under its own `Jobs/Undelete job(s)`
# action too, and vice versa. See TRASH_SIDECAR_FILENAME below for how
# RELION-US's own recovery data rides along with the moved directory,
# mirroring RELION's own `deleted_pipeline.star` doing the same thing.
TRASH_DIRNAME = "Trash"
TRASH_SIDECAR_FILENAME = ".relion_us_trashed.json"

PERMISSION_ERROR_MESSAGE = (
    "Improper permissions for this location, check user and either change "
    "location or create folder in another program"
)


class PermissionDeniedError(Exception):
    """Raised when a filesystem write (new folder, new project marker)
    fails because of permissions, so callers can show a specific, actionable
    message instead of a raw OSError string."""


def is_relion_project(path: Path) -> bool:
    """True if `path` already looks like a RELION project (real RELION
    pipeline file present) or has already been initialised as one by this
    app on a previous visit."""
    if not path.is_dir():
        return False
    return (path / RELION_PIPELINE_STAR).exists() or (path / MARKER_DIRNAME).is_dir()


# --------------------------------------------------------------------------
# Reading RELION's own pipeline
#
# A project built in RELION's own GUI has a `default_pipeline.star` holding
# the whole job history: a global job counter and one row per process. Opening
# such a project without reading it is what made RELION-US restart numbering at
# job001 in a project already on job012 -- i.e. draft an output path pointing
# straight at somebody's existing results.
#
# This module only ever *reads* the file. When two-way sync is on, RELION-US's
# own runs do get recorded in it -- but through RELION's own `relion_pipeliner`
# binary, never by writing the STAR format here (see pipeline_bridge.py for
# why: five linked tables, a node graph computed by RELION's C++, and a lock
# protocol shared with any open RELION GUI).
#
# Schema verified against RELION's PipeLine::write() (src/pipeliner.cpp) and
# the label table in src/metadata_label.h.
# --------------------------------------------------------------------------

PIPELINE_GENERAL_BLOCK = "pipeline_general"
PIPELINE_PROCESSES_BLOCK = "pipeline_processes"
PIPELINE_INPUT_EDGES_BLOCK = "pipeline_input_edges"
PIPELINE_OUTPUT_EDGES_BLOCK = "pipeline_output_edges"
JOB_DIR_RE = re.compile(r"job(\d+)/?$")

# procstatus_type2label in RELION's src/pipeline_jobs.h, mapped onto the
# statuses this app already uses in its own history.
RELION_STATUS_MAP = {
    "Running": "running",
    "Scheduled": "pending",
    "Succeeded": "completed",
    "Failed": "failed",
    "Aborted": "aborted",
}


def _job_number_from_name(name: str) -> int:
    """5 from "Class2D/job005/". RELION's numbering is one counter for the
    whole project, so the number alone is meaningful."""
    m = JOB_DIR_RE.search(str(name).rstrip("/"))
    return int(m.group(1)) if m else 0


def read_relion_pipeline(project_dir: Path) -> dict[str, Any]:
    """RELION's own job history for this project.

    Returns {"job_counter": int|None, "processes": [...], "producers": {...}};
    an empty result for a project with no `default_pipeline.star` (one
    RELION-US started itself) or an unreadable one. Never raises: a project
    must still open when its pipeline file is from a newer RELION,
    half-written, or corrupt.

    `job_counter` is RELION's `rlnPipeLineJobCounter` -- the number it would
    give the *next* job.

    `producers` is `{process_name: [producer_process_name, ...]}`, RELION's
    own computed job graph -- not a guess from directory paths, but read
    straight from `pipeline_input_edges`/`pipeline_output_edges`, the tables
    RELION's own `getCommands<Job>Job()` populated when each job ran. This is
    what lets the Command Center's network view draw real lineage for a
    project built entirely in RELION's GUI, where nothing here ever ran
    `_detect_inputs()` on any job's options.
    """
    star_path = project_dir / RELION_PIPELINE_STAR
    if not star_path.exists():
        return {"job_counter": None, "processes": [], "producers": {}}

    try:
        from converters.star_io import StarDocument

        doc = StarDocument.read(star_path)
    except Exception:
        return {"job_counter": None, "processes": [], "producers": {}}

    job_counter = None
    try:
        # `pipeline_general` is a STAR *list* block (one label per line, no
        # loop_), which `starfile` hands back as a plain dict rather than a
        # DataFrame -- so this cannot assume the DataFrame API the loop blocks
        # use. Both shapes are accepted here rather than relying on which one
        # a given starfile version returns.
        general = doc.block(PIPELINE_GENERAL_BLOCK)
        if isinstance(general, dict):
            raw = general.get("rlnPipeLineJobCounter")
        elif general is not None and not general.empty:
            raw = general.iloc[0].get("rlnPipeLineJobCounter")
        else:
            raw = None
        if raw is not None:
            job_counter = int(float(raw))
    except Exception:
        job_counter = None

    processes: list[dict[str, Any]] = []
    try:
        df = doc.block(PIPELINE_PROCESSES_BLOCK)
    except Exception:
        df = None
    if df is not None and not df.empty and "rlnPipeLineProcessName" in df.columns:
        for _, row in df.iterrows():
            name = str(row["rlnPipeLineProcessName"]).strip()
            if not name:
                continue
            alias = str(row.get("rlnPipeLineProcessAlias", "") or "").strip()
            processes.append({
                "name": name.rstrip("/"),
                # RELION writes the literal string "None" for "no alias".
                "alias": "" if alias in ("", "None") else alias.rstrip("/"),
                "type_label": str(row.get("rlnPipeLineProcessTypeLabel", "") or ""),
                "status_label": str(row.get("rlnPipeLineProcessStatusLabel", "") or ""),
                "job_number": _job_number_from_name(name),
            })

    # RELION's own node graph: which process produced each named output
    # file ("Import/job001/tilt_series.star" -> "Import/job001"), then which
    # processes consumed that file as an input ("Import/job001" ->
    # "MotionCorr/job002"). Chaining the two gives process-to-process edges
    # -- the same graph RELION's own GUI draws, computed by each job's real
    # command builder rather than guessed from directory names.
    node_producer: dict[str, str] = {}
    try:
        df_out = doc.block(PIPELINE_OUTPUT_EDGES_BLOCK)
    except Exception:
        df_out = None
    if df_out is not None and not df_out.empty and "rlnPipeLineEdgeProcess" in df_out.columns:
        for _, row in df_out.iterrows():
            proc = str(row.get("rlnPipeLineEdgeProcess", "") or "").strip().rstrip("/")
            node = str(row.get("rlnPipeLineEdgeToNode", "") or "").strip()
            if proc and node:
                node_producer[node] = proc

    producers: dict[str, list[str]] = {}
    try:
        df_in = doc.block(PIPELINE_INPUT_EDGES_BLOCK)
    except Exception:
        df_in = None
    if df_in is not None and not df_in.empty and "rlnPipeLineEdgeProcess" in df_in.columns:
        for _, row in df_in.iterrows():
            proc = str(row.get("rlnPipeLineEdgeProcess", "") or "").strip().rstrip("/")
            node = str(row.get("rlnPipeLineEdgeFromNode", "") or "").strip()
            src = node_producer.get(node)
            if proc and src and src != proc:
                bucket = producers.setdefault(proc, [])
                if src not in bucket:
                    bucket.append(src)

    return {"job_counter": job_counter, "processes": processes, "producers": producers}


def relion_job_numbers(project_dir: Path) -> set[int]:
    """Every job number RELION's own pipeline already accounts for, plus the
    counter it would hand out next. Used so this app's numbering continues a
    project rather than colliding with it."""
    info = read_relion_pipeline(project_dir)
    numbers = {p["job_number"] for p in info["processes"] if p["job_number"]}
    if info["job_counter"]:
        # The counter is the *next* number RELION would use, so everything
        # below it is spoken for -- including jobs deleted from the pipeline,
        # whose directories may well still be on disk.
        numbers.add(info["job_counter"] - 1)
    return numbers


def read_relion_job_options(job_dir: Path) -> dict[str, str]:
    """The option values RELION saved for one job, from its own `job.star`.

    RELION writes every JobOption into a `joboptions_values` block
    (`rlnJobOptionVariable` / `rlnJobOptionValue`, see RelionJob::write in
    src/pipeline_jobs.cpp) when a job runs -- the same file its GUI reads back
    to reopen a job. Keys are the same option keys this app's forms use, so an
    old job reopens with the settings it actually ran with.

    Returns {} when there's no job.star: RELION 3.0 and earlier wrote a
    `run.job` in a different format, and a job directory can be missing either.
    """
    star_path = Path(job_dir) / "job.star"
    if not star_path.exists():
        return {}
    try:
        from converters.star_io import StarDocument

        df = StarDocument.read(star_path).block("joboptions_values")
    except Exception:
        return {}
    if df is None or df.empty:
        return {}
    if "rlnJobOptionVariable" not in df.columns or "rlnJobOptionValue" not in df.columns:
        return {}
    return {
        str(k): str(v)
        for k, v in zip(df["rlnJobOptionVariable"], df["rlnJobOptionValue"])
    }


def read_relion_job_is_tomo(job_dir: Path) -> bool:
    """Whether RELION's own job.star declares this job tomo (`_rlnJobIsTomo`,
    the `data_job` block -- see pipeline_bridge.write_job_star for the format
    this app itself writes).

    Needed to disambiguate a REAL RELION-native job whose type label alone
    doesn't say which of a job_catalog.TOMO_VARIANT_OF pair it is --
    Motioncorr/Ctffind share ONE real RELION type label between their SPA
    and Tomo menu entries (see that constant's own docstring), unlike every
    other Tomo/non-Tomo pair, which has a genuinely distinct label.

    Returns False (not an error) if job.star is missing/unreadable or the
    field itself is absent -- the same "no signal, assume no" default
    pipeline_bridge._is_tomo_job uses when registering a fresh job.
    """
    star_path = Path(job_dir) / "job.star"
    if not star_path.exists():
        return False
    try:
        from converters.star_io import StarDocument

        block = StarDocument.read(star_path).block("job")
    except Exception:
        return False
    # `data_job` is a STAR *list* block (one label per line, no loop_), same
    # dict-vs-DataFrame ambiguity as `pipeline_general` in
    # read_relion_pipeline above -- see that function's own note.
    if isinstance(block, dict):
        raw = block.get("rlnJobIsTomo")
    elif block is not None and not block.empty:
        raw = block.iloc[0].get("rlnJobIsTomo")
    else:
        raw = None
    if raw is None:
        return False
    try:
        return int(float(raw)) != 0
    except (TypeError, ValueError):
        return False


_NOTE_COMMAND_RE = re.compile(
    r"with the following command\(s\):[ \t]*\n(.*?)\n[ \t]*\+\+\+\+", re.DOTALL
)


def read_relion_last_command(job_dir: Path) -> str:
    """The exact command(s) RELION's own GUI most recently ran for this job,
    read straight from its own `note.txt`.

    RELION appends (never overwrites, src/pipeliner.cpp's fn_note is opened
    with std::ofstream::app) a block to note.txt every time a job runs or
    is overwritten:

        ++++ Executing new job on <date>
        ++++ with the following command(s):
        <the real command, verbatim>
        ++++

    -- so a job that's been overwritten several times has one block per
    run; the LAST one is what actually produced the job's current output.
    This is the one place a RELION-native job's real command survives at
    all (RELION's own pipeline file records none, same as timestamps --
    see estimate_job_timestamps), which is what makes an old job's command
    readable/editable/copy-pasteable here rather than starting blank.

    "command(s)" is plural for a reason RELION-US's own regex used to
    ignore: pipeliner.cpp writes ONE LINE PER ENTRY in the job's `commands`
    vector (`for (icom...) ofs << commands[icom] << endl;`), and several
    real job types push more than one -- confirmed by counting
    commands.push_back() calls in pipeline_jobs.cpp: Inimodel (4, e.g. a
    relion_refine plus a separate relion_align_symmetry -- the SECOND
    command is the one that actually writes initial_model.mrc, the job's
    real deliverable), MultiBody/ModelAngelo/TomoReconPart (2 each) and
    Localres/TomoPickTomograms (3 each). The regex below (DOTALL, capturing
    up to the closing "++++" marker rather than the first "\n") captures
    every line in the block, not just the first -- verified against a real
    multi-command InitialModel job.star from a genuine RELION 5.0.1 project,
    where the single-line version silently dropped everything after line 1.

    Returns "" if note.txt doesn't exist or doesn't match this format
    (RELION 3.0 and earlier wrote a differently-shaped note, or the file
    was hand-edited) -- not an error, just nothing to show.
    """
    note_path = Path(job_dir) / "note.txt"
    if not note_path.exists():
        return ""
    try:
        text = note_path.read_text(encoding="utf-8", errors="replace")
    except OSError:
        return ""
    matches = _NOTE_COMMAND_RE.findall(text)
    return matches[-1].strip() if matches else ""


# RELION writes one of these into a job's own directory the moment the
# program exits (src/pipeline_control.cpp) -- see estimate_job_timestamps.
_EXIT_MARKER_FILENAMES = (
    "RELION_JOB_EXIT_SUCCESS",
    "RELION_JOB_EXIT_FAILURE",
    "RELION_JOB_EXIT_ABORTED",
)
# Written once, at job start, and (for these two) never touched again --
# job.star is RELION's own registration file; run.out/run.err are RELION-US's
# equivalent tee target for jobs it ran itself (see job_runner.py's
# _run_subprocess). Checked in this order because job.star is the most
# specific signal.
_START_MARKER_FILENAMES = ("job.star", "run.job", "run.out", "run.err")


def estimate_job_timestamps(job_dir: Path, status: str) -> tuple[float | None, float | None]:
    """Best-effort (started_at, ended_at) for a job with no recorded timing
    of its own, inferred from the mtimes of files RELION (or RELION-US)
    writes once at a specific moment rather than the job directory's own
    mtime (which changes on literally any touch -- browsing it, an rsync,
    RELION's own GUI re-saving a note -- and is what the earlier "leave it
    blank" design here was specifically avoiding).

    This is still only an ESTIMATE, not ground truth: if the job directory
    was copied, rsynced, or the whole project migrated to a new machine
    *after* the job actually ran, every file's mtime reflects the copy, not
    the original run -- confirmed against a real downloaded EMPIAR project,
    where every job's job.star mtime landed within the same few minutes
    (the download), regardless of when the original lab actually ran them
    over what would have been weeks. Callers must treat and label whatever
    this returns as an estimate, never as an authoritative value -- see the
    `timestamp_estimated` flag on the callers of this function.

    Returns (None, None) if the directory doesn't exist or has none of the
    expected marker files. `ended_at` is only ever estimated for a status
    that RELION itself would call finished (not "running"/"pending" --
    there is no sensible "end" for a job still going).
    """
    job_dir = Path(job_dir)
    if not job_dir.is_dir():
        return None, None

    def _mtime(name: str) -> float | None:
        p = job_dir / name
        try:
            return p.stat().st_mtime if p.is_file() else None
        except OSError:
            return None

    started_at = next(
        (m for name in _START_MARKER_FILENAMES if (m := _mtime(name)) is not None), None
    )

    ended_at = None
    if status not in ("running", "pending"):
        ended_at = next(
            (m for name in _EXIT_MARKER_FILENAMES if (m := _mtime(name)) is not None), None
        )
        if ended_at is None:
            # No exit marker (a custom-bridge job, or one that predates
            # --pipeline_control being appended) -- the later of run.out/
            # run.err's mtime is the last moment anything was logged, which
            # is as close to "when it stopped" as this app can infer.
            candidates = [m for name in ("run.out", "run.err") if (m := _mtime(name)) is not None]
            ended_at = max(candidates) if candidates else None

    return started_at, ended_at


def detect_pipeline_hint(project_dir: Path) -> str:
    """Best-effort 'tomo' | 'spa' | 'mixed' | 'unknown' guess, used only to
    optionally auto-select the Jobs-list SPA/Tomo/All toggle when a project
    loads (see job_catalog.py's PIPELINE_SPA_ONLY/PIPELINE_TOMO_ONLY
    docstring for why there's no single project-type flag to just read).

    The signal used: which job *types* this project has actually run,
    recorded per-process as rlnPipeLineProcessTypeLabel in
    default_pipeline.star's `pipeline_processes` block. 'unknown' covers a
    brand-new project (no default_pipeline.star yet) or one whose
    pipeline_processes block is empty/unreadable — the frontend leaves the
    toggle on its current/manual setting in that case, since there's
    nothing here to hint at. 'mixed' covers a project that has run both
    SPA-only and Tomo-only job types (e.g. reused for two datasets) — the
    frontend also leaves the toggle alone there, since neither is a better
    default than the other.

    This is intentionally a local import: is_relion_project() above (which
    every folder-browse listing calls, via list_dir()) stays dependency
    -light (json/pathlib only); only this one best-effort, once-per-project
    -load call needs pandas/starfile."""
    star_path = project_dir / RELION_PIPELINE_STAR
    if not star_path.exists():
        return "unknown"

    try:
        from converters.star_io import StarDocument

        doc = StarDocument.read(star_path)
        df = doc.block("pipeline_processes")
    except Exception:
        # Any parse hiccup (unexpected schema, corrupt file, missing
        # optional dependency) just falls back to "no hint" rather than
        # blocking project load over a purely cosmetic feature.
        return "unknown"

    if df.empty or "rlnPipeLineProcessTypeLabel" not in df.columns:
        return "unknown"

    from job_catalog import (
        AMBIGUOUS_TOMO_LABELS, CUSTOM_JOBS, JOB_CATALOG, PIPELINE_SPA_ONLY, PIPELINE_TOMO_ONLY,
    )

    tomo_labels = {JOB_CATALOG[n][0] for n in PIPELINE_TOMO_ONLY if n in JOB_CATALOG}
    tomo_labels |= {CUSTOM_JOBS[n]["label_new"] for n in PIPELINE_TOMO_ONLY if n in CUSTOM_JOBS}
    spa_labels = {JOB_CATALOG[n][0] for n in PIPELINE_SPA_ONLY if n in JOB_CATALOG}
    # relion.motioncorr/relion.ctffind are each shared between a SPA and a
    # Tomo menu entry (job_catalog.TOMO_VARIANT_OF) -- both PIPELINE_SPA_ONLY
    # and PIPELINE_TOMO_ONLY legitimately contain an internal_name using one
    # of these labels, so both sets above end up containing it too. Without
    # this, ANY project that ever ran Motioncorr/Ctffind (nearly all of
    # them) would register as both spa and tomo and permanently read
    # "mixed" -- unlike the Command Center's own job-by-job listing, this
    # heuristic has no per-job job.star to disambiguate with (see
    # read_relion_job_is_tomo), so the honest answer for these two labels is
    # "no signal either way", same as before they had their own menu entries.
    tomo_labels -= AMBIGUOUS_TOMO_LABELS
    spa_labels -= AMBIGUOUS_TOMO_LABELS

    # RELION appends a sub-label to the base type for many jobs
    # (`label += ".movies"`, `".em"`, `".topaz"` -- 35 places in
    # pipeline_jobs.cpp), so a real project records "relion.class2d.em" while
    # this app's catalog holds "relion.class2d". Match on the base label.
    def _matches(label: str, base_labels: set[str]) -> bool:
        return any(label == b or label.startswith(b + ".") for b in base_labels)

    labels_used = set(df["rlnPipeLineProcessTypeLabel"].astype(str))
    has_tomo = any(_matches(l, tomo_labels) for l in labels_used)
    has_spa = any(_matches(l, spa_labels) for l in labels_used)

    if has_tomo and has_spa:
        return "mixed"
    if has_tomo:
        return "tomo"
    if has_spa:
        return "spa"
    return "unknown"


def create_folder(path: Path) -> None:
    """Create a new folder (and any missing parents) — used by the Change
    Project browser's "Create Folder" action. Raises PermissionDeniedError
    on a permissions failure rather than letting a raw OSError/PermissionError
    propagate, so the frontend can show something the user can act on."""
    try:
        path.mkdir(parents=True, exist_ok=True)
    except PermissionError as exc:
        raise PermissionDeniedError(PERMISSION_ERROR_MESSAGE) from exc


def init_new_project(path: Path) -> None:
    """Mark `path` as a project this app manages. Idempotent/safe to call
    on a folder that's already a real RELION project (e.g. one that has
    default_pipeline.star but was never opened in this app before) — it
    just adds our own bookkeeping alongside it."""
    try:
        path.mkdir(parents=True, exist_ok=True)
        marker = path / MARKER_DIRNAME
        marker.mkdir(exist_ok=True)
        history_file = marker / HISTORY_FILENAME
        if not history_file.exists():
            history_file.write_text("[]")
    except PermissionError as exc:
        raise PermissionDeniedError(PERMISSION_ERROR_MESSAGE) from exc


# --------------------------------------------------------------------------
# Recent-projects cache
#
# Per *user*, not per project: it has to survive switching away from a project
# and outlive any single project directory, so it lives under the user's config
# dir (XDG_CONFIG_HOME, else ~/.config) rather than inside a `.relion_us/`
# marker. Holding it here also means a user with several projects on a shared
# cluster filesystem gets their own list, not their group's.
#
# Only paths and timestamps are stored — nothing about the data, so the file is
# safe to sync or delete. A missing/corrupt file is treated as "no recents".
# --------------------------------------------------------------------------

RECENTS_FILENAME = "recent_projects.json"
RECENTS_LIMIT = 15


def config_root() -> Path:
    """The user's RELION-US config directory: `$XDG_CONFIG_HOME/relion_us`,
    or `~/.config/relion_us` if that's unset. Shared by everything that is
    per-*user* rather than per-project -- the recent-projects cache here and
    `backend/auth.py`'s login config -- so both land wherever the user's
    other config does, and so tests can redirect either one (via
    XDG_CONFIG_HOME) without touching a real home directory."""
    base = os.environ.get("XDG_CONFIG_HOME")
    root = Path(base).expanduser() if base else Path.home() / ".config"
    return root / "relion_us"


def recents_path() -> Path:
    """Location of the recent-projects cache."""
    return config_root() / RECENTS_FILENAME


def load_recent_projects() -> list[dict[str, Any]]:
    """Recently opened project directories, most recent first.

    Each entry gains two freshly-computed fields the cache does not store,
    because either can change without this app being involved (someone deletes
    a folder, or RELION creates default_pipeline.star in it):

      exists      — the directory is still there
      is_project  — it still looks like a RELION project

    Stale entries are returned rather than silently dropped, so the user can
    see that a project they remember is gone instead of wondering where it
    went in the list.
    """
    p = recents_path()
    if not p.exists():
        return []
    try:
        data = json.loads(p.read_text(encoding="utf-8"))
    except (json.JSONDecodeError, OSError):
        return []
    if not isinstance(data, list):
        return []

    out: list[dict[str, Any]] = []
    for item in data:
        if not isinstance(item, dict) or not item.get("path"):
            continue
        path = Path(str(item["path"]))
        try:
            exists = path.is_dir()
        except OSError:
            exists = False
        out.append({
            "path": str(path),
            "name": path.name or str(path),
            "last_opened": item.get("last_opened"),
            "exists": exists,
            "is_project": is_relion_project(path) if exists else False,
        })
    return out[:RECENTS_LIMIT]


def _write_recents(entries: list[dict[str, Any]]) -> None:
    """Persist the cache, keeping only the stored fields. Never raises: a
    read-only or full home directory must not break opening a project, which
    is the actual task the user asked for."""
    slim = [
        {"path": e["path"], "last_opened": e.get("last_opened")}
        for e in entries[:RECENTS_LIMIT]
    ]
    p = recents_path()
    try:
        p.parent.mkdir(parents=True, exist_ok=True)
        p.write_text(json.dumps(slim, indent=2), encoding="utf-8")
    except OSError:
        pass


def remember_project(project_dir: Path, when: float | None = None) -> None:
    """Record a project as most-recently-opened. Called on every successful
    switch/init and at startup, so the list reflects real use rather than
    needing the user to curate it. Re-opening an existing entry moves it to
    the top instead of duplicating it (compared on the resolved path, so
    `.`, a symlink and an absolute path are one entry)."""
    try:
        resolved = str(Path(project_dir).expanduser().resolve())
    except OSError:
        resolved = str(project_dir)
    stamp = time.time() if when is None else when
    kept = [e for e in load_recent_projects() if e["path"] != resolved]
    _write_recents([{"path": resolved, "last_opened": stamp}] + kept)


def forget_project(project_dir: str | Path) -> None:
    """Drop one entry from the cache (the ✕ next to a recent project). Only
    removes the bookmark — never touches the directory itself."""
    try:
        resolved = str(Path(project_dir).expanduser().resolve())
    except OSError:
        resolved = str(project_dir)
    raw = str(project_dir)
    _write_recents([
        e for e in load_recent_projects() if e["path"] not in (resolved, raw)
    ])


# --------------------------------------------------------------------------
# Global (per-user) settings: stored defaults for job-run fields (MPI procs,
# threads, GPU IDs, additional arguments) and a few app-behavior knobs. Lives
# in config_root() -- like recent_projects.json above, NOT the per-project
# settings.json below -- because these are the user's own preferences,
# meant to follow them across every project on this machine, not one
# project's own state (pipeline_sync is the opposite: a property of the
# project, not the user, hence it lives in the per-project store instead).
# --------------------------------------------------------------------------

GLOBAL_SETTINGS_FILENAME = "global_settings.json"

# Flat dotted keys rather than a nested dict, so a partial update (the PUT
# endpoint's usual case: the user changed one field in the Settings popup)
# is a plain dict.update() -- the same reasoning _write_recents already
# follows for its own flat shape. None means "no override" everywhere here:
# the caller falls back to whatever it would have done without this feature
# (a job type's own default, the Progress tab's own built-in interval, etc).
GLOBAL_SETTINGS_DEFAULTS: dict[str, Any] = {
    "job_defaults.nr_mpi": None,
    "job_defaults.nr_threads": None,
    "job_defaults.gpu_ids": None,
    "job_defaults.other_args": None,
    "progress.refresh_interval_s": None,
    "progress.images_every_n_default": None,
    "project_browse.default_folder": None,
    # What Overwrite does with the job's previous output: "erase" it (the
    # default -- big jobs are slow to keep, and a rerun reproduces them) or
    # move it to Trash first, as RELION itself does. See overwrite_old_job_mode.
    "overwrite.old_job": "erase",
    # Prefill values for the job popup's "Submit to SLURM cluster" fields
    # (see job_runner.start_subprocess_job's slurm_options param) -- same
    # "None means no override, the field starts blank" convention as
    # job_defaults.* above.
    "slurm.account": None,
    "slurm.partition": None,
    "slurm.default_time": None,
    "slurm.default_mem": None,
}


def global_settings_path() -> Path:
    return config_root() / GLOBAL_SETTINGS_FILENAME


def load_global_settings() -> dict[str, Any]:
    """Defensive like load_recent_projects: a missing or corrupt file (or one
    that isn't even a dict, e.g. hand-edited into garbage) resolves to
    all-None defaults rather than an error, since every caller already
    treats None as "no override" and needs no special-casing for "never
    saved yet"."""
    p = global_settings_path()
    if not p.exists():
        return dict(GLOBAL_SETTINGS_DEFAULTS)
    try:
        data = json.loads(p.read_text(encoding="utf-8"))
    except (json.JSONDecodeError, OSError):
        return dict(GLOBAL_SETTINGS_DEFAULTS)
    if not isinstance(data, dict):
        return dict(GLOBAL_SETTINGS_DEFAULTS)
    merged = dict(GLOBAL_SETTINGS_DEFAULTS)
    merged.update({k: v for k, v in data.items() if k in GLOBAL_SETTINGS_DEFAULTS})
    return merged


OVERWRITE_ERASE, OVERWRITE_TRASH = "erase", "trash"


def overwrite_old_job_mode() -> str:
    """OVERWRITE_TRASH only when the user chose it; anything else (unset, a
    hand-edited typo) is OVERWRITE_ERASE, so a bad value can never silently
    switch Overwrite to the other behaviour."""
    chosen = load_global_settings().get("overwrite.old_job")
    return OVERWRITE_TRASH if chosen == OVERWRITE_TRASH else OVERWRITE_ERASE


def save_global_settings(values: dict[str, Any]) -> dict[str, Any]:
    """Merges `values` over whatever is already stored (a partial update
    never clobbers untouched keys) and persists the result. Unknown keys are
    silently dropped rather than stored verbatim -- this file's schema is
    exactly GLOBAL_SETTINGS_DEFAULTS' keys, nothing more, so a typo or a
    stale frontend build can't accumulate cruft here. Never raises, same
    reasoning as _write_recents: a read-only or full home directory must
    only cost the user their saved preference, not break the app."""
    merged = load_global_settings()
    merged.update({k: v for k, v in values.items() if k in GLOBAL_SETTINGS_DEFAULTS})
    p = global_settings_path()
    try:
        p.parent.mkdir(parents=True, exist_ok=True)
        p.write_text(json.dumps(merged, indent=2), encoding="utf-8")
    except OSError:
        pass
    return merged


# --------------------------------------------------------------------------
# Two-way pipeline sync, per project
#
# Default ON (changed from off): registration goes through RELION's own
# relion_pipeliner binary (pipeline_bridge.py), not a hand-written STAR
# file, and Overwrite of a RELION-native job now depends on this being on
# (see main.py's start_run) -- both GUIs staying interoperable out of the
# box is more valuable than the narrow "opened a colleague's project,
# didn't mean to touch its pipeline" case the old default was guarding
# against. Still a per-project SETTING, not a global one -- a project that
# genuinely shouldn't gain RELION-US rows in its pipeline (the colleague's-
# project case) can still turn this off explicitly; it just isn't the
# default anymore. relion_pipeliner not being on PATH at all (`available`
# in GET /api/project/pipeline-sync) independently keeps this a no-op
# regardless of the setting.
# --------------------------------------------------------------------------

SETTINGS_FILENAME = "settings.json"
PIPELINE_SYNC_KEY = "pipeline_sync"


def _settings_path(project_dir: Path) -> Path:
    return Path(project_dir) / MARKER_DIRNAME / SETTINGS_FILENAME


def load_settings(project_dir: Path) -> dict[str, Any]:
    p = _settings_path(project_dir)
    if not p.exists():
        return {}
    try:
        data = json.loads(p.read_text(encoding="utf-8"))
    except (json.JSONDecodeError, OSError):
        return {}
    return data if isinstance(data, dict) else {}


def save_settings(project_dir: Path, settings: dict[str, Any]) -> None:
    marker = Path(project_dir) / MARKER_DIRNAME
    try:
        marker.mkdir(parents=True, exist_ok=True)
        _settings_path(project_dir).write_text(
            json.dumps(settings, indent=2), encoding="utf-8")
    except OSError:
        # A read-only project must still be usable; the setting simply won't
        # persist past this backend session.
        pass


def pipeline_sync_setting(project_dir: Path) -> bool:
    """Whether this project wants RELION-US's runs recorded in RELION's own
    pipeline. Default on -- see this section's own header comment above for
    why, and set_pipeline_sync for how a project opts back out."""
    return bool(load_settings(project_dir).get(PIPELINE_SYNC_KEY, True))


def set_pipeline_sync(project_dir: Path, enabled: bool) -> bool:
    settings = load_settings(project_dir)
    settings[PIPELINE_SYNC_KEY] = bool(enabled)
    save_settings(project_dir, settings)
    return pipeline_sync_setting(project_dir)


def _history_path(project_dir: Path) -> Path:
    return project_dir / MARKER_DIRNAME / HISTORY_FILENAME


def load_history(project_dir: Path) -> list[dict[str, Any]]:
    """Best-effort load of persisted run summaries for a project. Returns
    [] for a project that has no history yet (or whose history file is
    missing/corrupt) rather than raising — a bad history file should never
    block the GUI from opening a project."""
    p = _history_path(project_dir)
    if not p.exists():
        return []
    try:
        data = json.loads(p.read_text())
        return data if isinstance(data, list) else []
    except (json.JSONDecodeError, OSError):
        return []


def save_history(project_dir: Path, entries: list[dict[str, Any]]) -> None:
    marker = project_dir / MARKER_DIRNAME
    marker.mkdir(exist_ok=True)
    _history_path(project_dir).write_text(json.dumps(entries, indent=2))


# --------------------------------------------------------------------------
# Job drafts (issue #73) -- a job's inputs saved before Run is ever clicked,
# so it can be come back to later instead of re-entering everything from
# scratch. Deliberately separate from run_history.json: a draft never ran,
# has no job directory, status, or output -- nothing RELION's own pipeline
# or this app's run tracking needs to know about. Same best-effort
# load/write contract as load_history/save_history above.
# --------------------------------------------------------------------------
DRAFTS_FILENAME = "drafts.json"


def _drafts_path(project_dir: Path) -> Path:
    return project_dir / MARKER_DIRNAME / DRAFTS_FILENAME


def load_drafts(project_dir: Path) -> list[dict[str, Any]]:
    p = _drafts_path(project_dir)
    if not p.exists():
        return []
    try:
        data = json.loads(p.read_text())
        return data if isinstance(data, list) else []
    except (json.JSONDecodeError, OSError):
        return []


def save_drafts(project_dir: Path, entries: list[dict[str, Any]]) -> None:
    marker = project_dir / MARKER_DIRNAME
    marker.mkdir(exist_ok=True)
    _drafts_path(project_dir).write_text(json.dumps(entries, indent=2))


# --------------------------------------------------------------------------
# Trash / job recovery (issue #2) -- mirrors real RELION's own Delete-moves
# -to-Trash + Undelete-reads-a-companion-file + separate-Empty-trash model
# (PipeLine::deleteNodesAndProcesses/undeleteJob, src/pipeliner.cpp), with
# one deliberate improvement: real RELION's undelete depends on
# deleted_pipeline.star, itself only ever written alongside job.star, which
# in THIS app only exists when two-way pipeline sync was on at run time
# (pipeline_bridge.register_job). RELION-US already tracks field_values in
# run_history.json for every run regardless of sync state, so the sidecar
# written here (see write_trash_sidecar) carries that same snapshot
# unconditionally -- job recovery works for every deleted RELION-US job,
# not only pipeline-synced ones. job.star (when it DOES exist) is still
# preferred as the fresher source -- see list_trash below.
# --------------------------------------------------------------------------


def _require_under_project(project_dir: Path, path: Path, verb: str) -> tuple[Path, Path]:
    """Shared safety check for move_to_trash: refuse to touch anything not
    genuinely inside this project. Should be unreachable in practice
    (this app always allocates job directories under project_dir) --
    refusing loudly here is cheap insurance against some future code path
    that doesn't. move_to_trash's own `cwd` argument always comes from a
    JobRun's own recorded cwd (never raw HTTP input), so "under the
    project" is the right bound for it specifically -- see
    _require_under_trash for the stricter check functions driven by a
    raw, HTTP-supplied trash_id need instead."""
    project_dir = Path(project_dir).resolve()
    path = Path(path).resolve()
    if project_dir not in path.parents:
        raise ValueError(f"Refusing to {verb} a directory outside the project: {path}")
    return project_dir, path


def _require_under_trash(project_dir: Path, path: Path, verb: str) -> tuple[Path, Path, Path]:
    """Stricter sibling of _require_under_project, for restore_from_trash/
    permanently_delete_trash specifically: both take a `trash_id` straight
    from an HTTP query param (main.py), joined into a path as `trash_root
    / trash_id` -- bounding the check to "under project_dir" alone is NOT
    enough, since a crafted trash_id like "../CtfFind/job003" resolves
    OUTSIDE Trash/ while still technically being "under the project."

    Found in code review: this was a real path-traversal bug --
    permanently_delete_trash had no OTHER gate protecting it, so
    `DELETE /api/trash?trash_id=../CtfFind/job003` would rmtree a live,
    never-trashed job's directory outright. restore_from_trash was only
    ACCIDENTALLY safe from the same input, because it separately requires
    a real .relion_us_trashed.json sidecar to exist at the resolved
    location -- not a designed defense. Both now use this instead."""
    project_dir = Path(project_dir).resolve()
    trash_root = project_dir / TRASH_DIRNAME
    path = Path(path).resolve()
    if trash_root not in path.parents:
        raise ValueError(f"Refusing to {verb} a path outside Trash/: {path}")
    return project_dir, trash_root, path


def move_to_trash(project_dir: Path, cwd: Path) -> Path:
    """Moves a job's output directory into Trash/<same relative path>,
    preserving its <JobType>/jobNNN structure -- mirrors RELION's own
    `mv -f <dir> Trash/<parent>/` (pipeliner.cpp:1137) exactly, including
    the directory NAME (see TRASH_DIRNAME's own comment on why that's
    deliberate). Unlike RELION's own `rm -rf Trash/<path>` -- first --
    this refuses with a clear error if something already occupies the
    destination, rather than silently destroying it.

    This is a real, reachable case, not just defensive paranoia:
    JobRunManager._next_job_number derives the next number from
    run_history.json + on-disk directories, both of which stop counting a
    job the instant it's trashed (its history entry is removed, and its
    directory no longer sits where the number-collision check looks) --
    so a job number CAN be reused by a later job of the same type once an
    earlier one's been trashed. If THAT job is later trashed too, it
    collides with the first one's still-present trashed copy at the exact
    same Trash/<JobType>/jobNNN path. Refusing (rather than following
    RELION's own destructive `rm -rf` first) means the caller (job_runner.
    delete_run) surfaces a clear error instead of silently clobbering an
    earlier trashed job nobody's restored or emptied yet.
    """
    project_dir, cwd = _require_under_project(project_dir, cwd, "trash")
    rel = cwd.relative_to(project_dir)
    dest = project_dir / TRASH_DIRNAME / rel
    # KNOWN RACE (check-then-move, not fixed here -- noted in code review,
    # same accepted-risk shape as run_tests.sh's own documented free_port()
    # race): two concurrent requests trashing the same job slot could both
    # pass this exists() check before either's shutil.move runs. Accepted
    # as low-risk for the same reason: this app's own concurrency model
    # doesn't submit two Deletes for the same run_id at once in practice
    # (the frontend's own popup only offers one Delete button per run,
    # disabled mid-request), and a losing shutil.move would raise loudly
    # (moving into an existing directory nests rather than silently
    # overwriting), not corrupt data silently.
    if dest.exists():
        raise FileExistsError(f"Trash destination already exists: {dest}")
    dest.parent.mkdir(parents=True, exist_ok=True)
    shutil.move(str(cwd), str(dest))
    return dest


def write_trash_sidecar(trashed_dir: Path, run_summary: dict[str, Any]) -> None:
    """RELION-US's analogue of RELION's own deleted_pipeline.star riding
    along with the moved directory (pipeliner.cpp:2177) -- a single,
    self-contained JSON snapshot, so list_trash never needs a separate
    index that could drift out of sync with what's actually in Trash/."""
    sidecar = {**run_summary, "deleted_at": time.time()}
    (Path(trashed_dir) / TRASH_SIDECAR_FILENAME).write_text(json.dumps(sidecar, indent=2))


def list_trash(project_dir: Path) -> list[dict[str, Any]]:
    """Every trashed job still recoverable in this project. field_values
    always come from the sidecar's own snapshot -- NOT overridden by
    re-reading job.star, even when job.star survived the move (pipeline
    sync was on for that job). job_star_available is reported purely as
    an informational signal (does RELION's own record survive here too),
    not used to swap in job.star's values.

    Found in code review: an earlier version DID prefer job.star's values
    when present, on the theory that RELION's own record is more
    authoritative -- but job.star stores every value as a STRING in
    RELION's own "Yes"/"No" boolean convention (see
    read_relion_job_options's own docstring), while the sidecar's
    snapshot keeps the original JSON types this app's own forms already
    expect. Substituting job.star's raw strings in here silently
    corrupted boolean fields ("No" is a truthy non-empty string) wherever
    a trashed job's field_values got used, e.g. "Clone as new job"'s
    checkbox prefill. There's no real freshness to gain by preferring
    job.star anyway -- it's written once, at job-start, same as the
    snapshot -- so the sidecar's own typed values are simply correct.
    """
    trash_root = Path(project_dir) / TRASH_DIRNAME
    if not trash_root.is_dir():
        return []
    entries = []
    for sidecar_path in sorted(trash_root.glob(f"*/*/{TRASH_SIDECAR_FILENAME}")):
        try:
            sidecar = json.loads(sidecar_path.read_text())
        except (json.JSONDecodeError, OSError):
            continue
        job_dir = sidecar_path.parent
        entry = dict(sidecar)
        entry["trash_id"] = str(job_dir.relative_to(trash_root))
        entry["job_star_available"] = bool(read_relion_job_options(job_dir))
        entries.append(entry)
    return entries


def restore_from_trash(project_dir: Path, trash_id: str) -> dict[str, Any]:
    """Moves a trashed job's directory back to its original
    <JobType>/jobNNN path and returns its sidecar snapshot (the caller,
    JobRunManager.restore_from_trash, turns that into a real run_history
    entry) -- mirrors RELION's own PipeLine::undeleteJob moving the
    directory back out of Trash/ (pipeliner.cpp:1403-1412). Raises
    ValueError if trash_id doesn't resolve to a real trashed job (or its
    sidecar's own recorded location doesn't match trash_id -- see below),
    or FileExistsError if something already occupies the original path --
    a real, reachable case (not just defensive paranoia), same reason
    move_to_trash's own docstring explains: a later job of the same type
    can be renumbered into a trashed job's old slot once its history
    entry is gone, so restoring the ORIGINAL job back into that slot
    would collide with whatever's now legitimately living there."""
    project_dir, trash_root, job_dir = _require_under_trash(
        project_dir, Path(project_dir) / TRASH_DIRNAME / trash_id, "restore")
    sidecar_path = job_dir / TRASH_SIDECAR_FILENAME
    if not sidecar_path.is_file():
        raise ValueError(f"Unknown trash_id (no sidecar found): {trash_id}")
    sidecar = json.loads(sidecar_path.read_text())

    original_cwd = sidecar.get("cwd")
    if not original_cwd:
        raise ValueError(f"Trashed job {trash_id} has no recorded original location")
    dest = Path(original_cwd).resolve()
    if project_dir not in dest.parents:
        raise ValueError(f"Refusing to restore outside the project: {dest}")
    # Cross-validate the sidecar's own recorded cwd against trash_id's
    # implied slot -- found in code review: without this, a hand-edited,
    # corrupted, or future-schema-mismatched sidecar whose "cwd" points
    # somewhere else entirely would silently relocate this trashed
    # content into an unrelated slot instead of loudly refusing.
    try:
        matches_trash_id = str(dest.relative_to(project_dir)) == trash_id
    except ValueError:
        matches_trash_id = False
    if not matches_trash_id:
        raise ValueError(
            f"Sidecar's recorded location ({dest}) doesn't match trash_id "
            f"({trash_id}) -- refusing to restore"
        )
    if dest.exists():
        raise FileExistsError(f"Cannot restore -- something already exists at {dest}")

    # Move BEFORE removing the sidecar record (the sidecar file itself
    # lives inside job_dir, so it travels with the move) -- found in code
    # review: the original ordering deleted the sidecar first, so a
    # failed move afterward permanently orphaned the job (no sidecar left
    # to find it by, but the directory no longer where anything expects
    # it either).
    dest.parent.mkdir(parents=True, exist_ok=True)
    shutil.move(str(job_dir), str(dest))
    try:
        (dest / TRASH_SIDECAR_FILENAME).unlink()
    except OSError:
        pass  # cosmetic leftover at worst; the restore itself already succeeded
    sidecar.pop("deleted_at", None)
    return sidecar


def permanently_delete_trash(project_dir: Path, trash_id: str | None = None) -> None:
    """Genuinely irreversible: shutil.rmtree's one trashed job (trash_id
    given) or the entire Trash/ subtree (trash_id=None) -- mirrors
    RELION's own separate, further-confirmed `File/Empty trash` action
    (`rm -rf Trash`, gui_mainwindow.cpp:2330). This is the ONLY
    permanent-delete path left once a job has been moved to Trash by
    move_to_trash; a no-op (not an error) if there's nothing to remove."""
    project_dir = Path(project_dir).resolve()
    trash_root = project_dir / TRASH_DIRNAME
    if trash_id is None:
        target = trash_root
    else:
        _project_dir, _trash_root, target = _require_under_trash(
            project_dir, trash_root / trash_id, "permanently delete")
    if target.exists():
        shutil.rmtree(target, ignore_errors=False)


# --------------------------------------------------------------------------
# Local-only alias/note overlay for a RELION-native job (source: "relion",
# run_id "relion:jobNNN" -- see job_runner.JobRunManager._relion_pipeline_
# entries). Real RELION's own "Alias" job action validates the new name,
# rewrites it with a trailing slash, and creates/moves an actual symlink
# (PipeLine::setAliasJob, src/pipeliner.cpp ~1281-1360); its own "Edit Note"
# action opens job_dir/note.txt directly in a raw text editor, the SAME
# file RELION appends each run's real command to (see
# read_relion_last_command above) -- editing it from here risks clobbering
# that history RELION-US itself depends on to show a re-opened job's real
# settings. Reimplementing either safely is a bigger, riskier undertaking
# than what this is for (see pipeline_bridge.py's own module docstring on
# why this app avoids reimplementing RELION's file-writing logic in
# general). So: alias/note for a RELION-native job are kept as a purely
# local overlay instead, keyed by run_id, holding ONLY the two fields being
# overridden -- exactly how alias/note already work for a job this app ran
# itself (job_runner.JobRunManager.set_alias/set_note write to run_history.
# json, never into RELION's own files, even when pipeline sync is on).
# _relion_pipeline_entries merges this on top of RELION's own freshly-read
# alias for display; RELION's own GUI is never told about it, matching the
# "purely a display label" framing this app already applies to its own
# jobs' alias/note.
RELION_OVERLAY_FILENAME = "relion_overlays.json"


def _relion_overlay_path(project_dir: Path) -> Path:
    return project_dir / MARKER_DIRNAME / RELION_OVERLAY_FILENAME


def load_relion_overlays(project_dir: Path) -> dict[str, dict[str, str]]:
    """{run_id: {"alias": ..., "note": ...}}, only for run_ids that have
    actually been touched from here -- a key present but empty means
    "explicitly cleared from here," distinct from a run_id absent
    entirely ("never touched, show RELION's own real value")."""
    p = _relion_overlay_path(project_dir)
    if not p.exists():
        return {}
    try:
        data = json.loads(p.read_text())
        return data if isinstance(data, dict) else {}
    except (json.JSONDecodeError, OSError):
        return {}


def set_relion_overlay(project_dir: Path, run_id: str, **fields: str) -> dict[str, str]:
    """Set one or more of this run_id's overlay fields (alias/note),
    leaving any other already-stored field (or the other of the pair)
    untouched. Returns the resulting per-run_id overlay dict."""
    overlays = load_relion_overlays(project_dir)
    entry = dict(overlays.get(run_id, {}))
    entry.update(fields)
    overlays[run_id] = entry
    marker = project_dir / MARKER_DIRNAME
    try:
        marker.mkdir(exist_ok=True)
        _relion_overlay_path(project_dir).write_text(json.dumps(overlays, indent=2))
    except OSError:
        # A read-only project must still be usable; the edit simply won't
        # persist past this backend session -- same tolerance save_settings
        # above already has.
        pass
    return entry


RELION_DELETED_JOB_NUMBERS_FILENAME = "relion_deleted_job_numbers.json"


def _relion_deleted_job_numbers_path(project_dir: Path) -> Path:
    return project_dir / MARKER_DIRNAME / RELION_DELETED_JOB_NUMBERS_FILENAME


def load_relion_deleted_job_numbers(project_dir: Path) -> set[int]:
    """RELION pipeline job numbers whose RELION-US-tracked counterpart was
    deleted from here while pipeline sync was on -- see job_runner.
    delete_run's own comment for why. relion_pipeliner has no CLI verb for
    removing a single process from default_pipeline.star (PipeLine::
    deleteNodesAndProcesses, the real operation, is called only from
    gui_mainwindow.cpp and rewrites all five linked pipeline tables at
    once -- exactly the kind of multi-table graph surgery this module's own
    docstring says to leave to relion_pipeliner, not the narrow single-
    token edit set_process_status gets away with). So the deleted job's
    process entry keeps sitting in default_pipeline.star untouched; this
    set is a purely local, this-app-only note to stop treating it as a
    live job in the Command Center, without ever touching RELION's file.

    Safe to key by RELION's own job_number alone (never scoped to a
    process name) because it is only ever populated for jobs that were
    actually registered with real relion_pipeliner (pipeline_registered),
    whose job_number IS RELION's own `_rlnPipeLineJobCounter` value for
    that process -- monotonically increasing and never reused by RELION
    itself, even across deletes (job_counter++ only, pipeliner.cpp; no
    decrement anywhere, including deleteNodesAndProcesses). This app's
    OWN local job numbering (_next_job_number, used when a job was never
    pipeline-registered) can and does reuse numbers once a history entry
    is gone -- but those numbers are never written here, so that reuse
    can't collide with an entry in this set."""
    p = _relion_deleted_job_numbers_path(project_dir)
    if not p.exists():
        return set()
    try:
        data = json.loads(p.read_text())
        return {int(n) for n in data} if isinstance(data, list) else set()
    except (json.JSONDecodeError, OSError, TypeError, ValueError):
        return set()


def _save_relion_deleted_job_numbers(project_dir: Path, numbers: set[int]) -> None:
    marker = project_dir / MARKER_DIRNAME
    try:
        marker.mkdir(exist_ok=True)
        _relion_deleted_job_numbers_path(project_dir).write_text(
            json.dumps(sorted(numbers), indent=2)
        )
    except OSError:
        # A read-only project must still be usable; the edit simply won't
        # persist past this backend session -- same tolerance
        # set_relion_overlay above already has.
        pass


def mark_relion_job_number_deleted(project_dir: Path, job_number: int) -> None:
    numbers = load_relion_deleted_job_numbers(project_dir)
    if job_number not in numbers:
        numbers.add(job_number)
        _save_relion_deleted_job_numbers(project_dir, numbers)


def unmark_relion_job_number_deleted(project_dir: Path, job_number: int) -> None:
    """Called on Restore -- the tracked entry is back, so its RELION
    pipeline duplicate no longer needs hiding (own_job_numbers in
    list_runs already covers that on its own); this just keeps the set
    from accumulating restored jobs forever."""
    numbers = load_relion_deleted_job_numbers(project_dir)
    if job_number in numbers:
        numbers.discard(job_number)
        _save_relion_deleted_job_numbers(project_dir, numbers)


def list_dir(path: Path) -> dict[str, Any]:
    """Server-side folder listing for the 'select folder' UI. This has to
    be server-side (not a plain HTML file picker) because the backend may
    be running on a different, remote machine (e.g. an HPC cluster login
    node) than the browser viewing the page — the browser's own filesystem
    isn't the one the project lives on.

    Raises FileNotFoundError / NotADirectoryError for the caller to turn
    into a clean 4xx response.
    """
    if not path.exists():
        raise FileNotFoundError(str(path))
    if not path.is_dir():
        raise NotADirectoryError(str(path))

    entries = []
    try:
        for child in sorted(path.iterdir(), key=lambda p: (not p.is_dir(), p.name.lower())):
            if child.name.startswith("."):
                continue
            try:
                is_dir = child.is_dir()
            except OSError:
                continue
            entries.append({"name": child.name, "is_dir": is_dir})
    except PermissionError:
        pass

    parent = path.parent
    return {
        "path": str(path),
        "parent": str(parent) if parent != path else None,
        "entries": entries,
        "is_relion_project": is_relion_project(path),
    }
