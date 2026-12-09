"""
main.py — FastAPI backend for the RELION-US web app.

Run with:  uvicorn main:app --host 127.0.0.1 --port 8420 --reload
Then open  http://localhost:8420/  in a browser. Run-RelionUS binds
127.0.0.1 by default -- reach it from another machine via an SSH tunnel
(`ssh -L 8420:localhost:8420 <host>`) or by opting in explicitly with
`--host 0.0.0.0` (see Run-RelionUS's own usage comment and
backend/auth.py's module docstring for the security tradeoffs of doing
that).

Endpoints:
  GET  /api/catalog                       -> Jobs list (grouped by category)
  GET  /api/jobs/{internal_name}          -> full job definition (fields,
                                              standard/advanced split,
                                              draft command, real RELION
                                              source reference)
  GET  /api/jobs/{internal_name}/cli-options
                                          -> options the job's program accepts
                                             that RELION's own form does not
                                             expose (the Advanced section of
                                             the Inputs tab), read by running
                                             the installed binary with --help
  POST /api/jobs/{internal_name}/draft    -> recompute the draft command
                                              for a given set of field values
                                              (called live as you edit the
                                              form, before you touch the
                                              editable command box)
  POST /api/runs                          -> start a job run. Body:
                                              {internal_name, command}     for RELION jobs
                                              {internal_name, field_values} for custom jobs
                                              Executes EXACTLY `command` as
                                              given — see job_runner.py.
                                              Optional overwrite_run_id
                                              re-runs into an earlier run's
                                              own output directory + job
                                              number (Command Center
                                              'Overwrite' action) instead of
                                              allocating a new one.
  GET  /api/runs                          -> list all runs (for the Command
                                              Center table/timeline)
  GET  /api/runs/{run_id}                 -> full state of one run
                                              (stdout/stderr buffers so far)
  WS   /ws/runs/{run_id}                  -> live stdout/stderr/status
                                              stream for one run
  WS   /ws/events                         -> "job list changed" nudges for
                                              the Command Center (see
                                              events_websocket)
  POST /api/runs/{run_id}/abort           -> Command Center 'Abort' action
  PATCH /api/runs/{run_id}                -> Command Center 'Alias'/'Edit
                                              Note'/'Mark as finished'/'Mark
                                              as failed' actions. Body: any
                                              of {alias, note, status}
  DELETE /api/runs/{run_id}               -> Command Center 'Delete' action.
                                              ?remove_files=true also deletes
                                              the job's own output directory
  GET  /api/runs/{run_id}/files           -> Outputs tab file listing.
                                              ?harsh=true/false instead
                                              returns the Clean/Harsh Clean
                                              review list (files annotated
                                              with a pre-checked `suggested`
                                              bool -- see job_runner.py's
                                              cleanup_candidates() for why
                                              this is a suggestion, not a
                                              port of RELION's own per-job
                                              -type cleanup rules)
  GET  /api/runs/{run_id}/files/download  -> download one output file
                                              (?path=relative/path)
  POST /api/runs/{run_id}/files/delete    -> delete a user-confirmed set of
                                              output files (Clean/Harsh
                                              Clean, or manual selection)
  GET  /api/runs/{run_id}/files/zip       -> download a user-selected subset
                                              of output files as one .zip
                                              (repeat ?path=... per file)
  GET  /api/runs/{run_id}/progress        -> live progress for iterative jobs
                                              (per-iteration resolution + class
                                              distribution, from RELION's own
                                              run_it###_model.star)
  GET  /api/runs/{run_id}/progress/thumbnail
                                           -> one class average / central slice
                                              of a class volume, as a small PNG
                                              (?reference=<rlnReferenceImage>)
  POST /api/viz/inspect                   -> visualizer: classify an MRC/STAR
                                              input, list its tomogram(s)
  GET  /api/viz/volume-info               -> visualizer: MRC dims, voxel size,
                                              default contrast
  GET  /api/viz/slice                     -> visualizer: one slice as a PNG
                                              (?mrc_path&axis&index&lo&hi)
  POST /api/viz/picks                     -> visualizer: picks (voxel coords)
                                              for a tomogram + filename-match
                                              check
  GET  /api/project                       -> current project dir + whether
                                              it's a recognized RELION
                                              project + its run history +
                                              a best-effort SPA/Tomo/mixed/
                                              unknown pipeline_hint (see
                                              project_manager.detect_pipeline
                                              _hint) for auto-selecting the
                                              Jobs-list toggle
  POST /api/project/browse                -> server-side folder listing,
                                              for the "select folder" UI
                                              (the backend may be on a
                                              different machine than the
                                              browser, e.g. a cluster login
                                              node, so this can't be a plain
                                              HTML file picker)
  POST /api/project/switch                -> point the app at a different
                                              project dir. If it doesn't
                                              look like a RELION project,
                                              returns {ok: false} instead of
                                              switching, for the frontend to
                                              show the "start new project /
                                              pick a different folder" popup
  POST /api/project/init                  -> mark a folder as a new RELION-US
                                              project and switch to it
  GET  /api/project/pipeline-sync         -> is this project's history shared
                                              with RELION's own
                                              default_pipeline.star, and is
                                              relion_pipeliner available
  POST /api/project/pipeline-sync         -> turn that on/off for this project
  GET  /api/project/recent                -> recently opened project dirs,
                                              most recent first, for the
                                              Change Project dialog's
                                              quick-switch list
  POST /api/project/recent/remove         -> drop one entry from that list
                                              (bookmark only; never touches
                                              the directory)
  POST /api/project/create-folder         -> create a new folder from the
                                              Change Project browser ("Create
                                              Folder" button). Returns
                                              {ok: false, reason:
                                              "permission_denied", message}
                                              instead of raising if the
                                              location isn't writable.
  GET  /                                  -> the frontend (static files)
  GET  /api/auth/status                   -> {enabled: bool} -- is password
                                              protection turned on right now
                                              (see backend/auth.py; managed
                                              from the terminal via
                                              Run-RelionUS --set-password /
                                              --enable-auth / --disable-auth,
                                              never from the browser)
  POST /api/auth/login                    -> body {password}. Sets the
                                              session cookie on success.
  POST /api/auth/logout                   -> clears the session cookie.
"""
from __future__ import annotations

import asyncio
import contextlib
import os
import urllib.parse
import tempfile
import time
import uuid
import zipfile
from pathlib import Path
from typing import Any

from fastapi import FastAPI, HTTPException, Query, Request, WebSocket, WebSocketDisconnect
from fastapi.responses import FileResponse, JSONResponse, RedirectResponse, Response
from fastapi.staticfiles import StaticFiles
from pydantic import BaseModel
from starlette.background import BackgroundTask

import analyze
import auth
import ctf_qc
import exclude_tilts
import job_catalog
import job_registry
import progress
import pipeline_bridge
import program_help
import project_manager
import manual_pick
import mask_preview
import pick_filter
import table_preview
import volume3d
import select_interactive
import terminal_session
import viz
from custom_jobs import CUSTOM_JOB_DEFINITIONS, CUSTOM_JOB_RUNNERS
from isonet_jobs import ISONET_JOB_DEFINITIONS, build_isonet_command, validate_isonet_fields
from deepetpicker_jobs import (
    DEEPETPICKER_JOB_DEFINITIONS, build_deepetpicker_command, validate_deepetpicker_fields,
)

# Job types that run an external deep-learning command line as a real
# subprocess (local or SLURM) through start_subprocess_job, with an editable
# draft command: IsoNet2 and DeepETPicker. Everything below that used to be
# keyed on ISONET_JOB_DEFINITIONS alone is keyed on this.
EXTERNAL_COMMAND_JOBS = {**ISONET_JOB_DEFINITIONS, **DEEPETPICKER_JOB_DEFINITIONS}


def build_external_command(internal_name: str, field_values: dict, output_subdir: str,
                           project_dir=None) -> str:
    if internal_name in DEEPETPICKER_JOB_DEFINITIONS:
        return build_deepetpicker_command(internal_name, field_values, output_subdir, project_dir)
    return build_isonet_command(internal_name, field_values, output_subdir, project_dir)
from job_runner import (
    MANUALLY_SETTABLE_STATUSES, STATUS_PENDING, STATUS_QUEUED, STATUS_RUNNING, WAIT_MODES,
    JobRunManager, LogFollower,
)

APP_DIR = Path(__file__).resolve().parent
DEFAULT_PROJECT_DIR = APP_DIR.parent / "relion_project"


def _initial_project_dir() -> Path:
    """Answers "do I have to run this from the working directory?": no.
    If the shell's current directory is already a recognized RELION
    project, use it as-is (so `cd my_project && uvicorn ...` just works).
    Otherwise fall back to a default folder next to the app (auto-
    initialised as a fresh project) — same as before, but now just a
    fallback rather than the only option, and always changeable at
    runtime via Change Project in the top bar."""
    cwd = Path(os.getcwd()).resolve()
    if project_manager.is_relion_project(cwd):
        return cwd
    DEFAULT_PROJECT_DIR.mkdir(exist_ok=True)
    if not project_manager.is_relion_project(DEFAULT_PROJECT_DIR):
        project_manager.init_new_project(DEFAULT_PROJECT_DIR)
    return DEFAULT_PROJECT_DIR


PROJECT_DIR = _initial_project_dir()

ADOPT_INTERVAL_S = 5.0


@contextlib.asynccontextmanager
async def _lifespan(_app: FastAPI):
    """Keep taking back local jobs a previous backend left running (see
    JobRunManager.adopt_running_jobs): once at startup, then every few seconds
    so a job in a project switched to later is picked up too."""
    async def adopt_loop() -> None:
        while True:
            try:
                await run_manager.adopt_running_jobs()
            except Exception:  # noqa: BLE001 - never let this loop die
                pass
            await asyncio.sleep(ADOPT_INTERVAL_S)

    task = asyncio.create_task(adopt_loop())
    try:
        yield
    finally:
        task.cancel()


app = FastAPI(title="RELION-US", lifespan=_lifespan)

# NO CORS middleware, deliberately. The frontend this app serves is same-origin
# (every fetch in frontend/app.js is a relative path; both websockets are built
# from location.host), so it has never needed one -- and a permissive
# `allow_origins=["*"]` here is actively dangerous in the configuration this app
# ships in. Password protection is off by default (backend/auth.py), which means
# POST /api/runs needs no credentials at all; a wildcard CORS policy makes the
# browser's preflight for a JSON POST succeed from any origin, so merely
# visiting an unrelated web page in the same browser was enough for that page to
# run arbitrary shell commands on this machine -- exactly what /api/runs does,
# by design, with whatever string it is handed. Verified for real against a
# running backend: an `Origin: https://evil.example` preflight came back
# `access-control-allow-origin: *`, and the POST that followed it executed.
# Without the middleware the browser's same-origin policy blocks that preflight
# and the request is never sent. If you ever serve the frontend from a different
# origin (a separate dev server, a reverse proxy on another host), add
# CORSMiddleware back with that ONE origin listed explicitly -- never "*".

run_manager = JobRunManager(PROJECT_DIR)

# The project the app starts in counts as opened, so the very first entry in
# the Change Project dialog's recent list is the one already on screen.
project_manager.remember_project(PROJECT_DIR)


# --- Password protection (backend/auth.py) ----------------------------------
# Off unless a password has been set AND turned on from the terminal (see
# Run-RelionUS --set-password / --enable-auth) -- most of the time this
# middleware is a single dict lookup that changes nothing.

# Reachable with no session cookie at all, so there's somewhere to log in
# from and something the frontend can ask to avoid a redirect loop.
_AUTH_PUBLIC_PATHS = {"/login.html", "/api/auth/status", "/api/auth/login", "/favicon.ico"}


def _is_secure_request(request: Request) -> bool:
    """Whether this request actually arrived over TLS.

    Checks X-Forwarded-Proto as well as the URL scheme because the supported
    "real certificate" deployment is a TLS-terminating reverse proxy, where
    the app itself only ever sees plain HTTP and request.url.scheme would say
    "http" on a connection the browser made over HTTPS. Getting that wrong
    means never setting Secure on the cookie in exactly the deployment that
    most deserves it.

    Trusting a client-settable header is only safe behind a proxy that
    overwrites it, which is why this is used ONLY to *add* protections
    (Secure, HSTS) and never to grant access: a forged header can make a
    plain-HTTP client's own cookie stricter than necessary, which breaks
    nothing an attacker benefits from.
    """
    if request.url.scheme == "https":
        return True
    return request.headers.get("x-forwarded-proto", "").split(",")[0].strip() == "https"


# Cheap, always-on response headers. None of these replace TLS; they close
# the ordinary browser-side gaps that remain once TLS is in place.
_SECURITY_HEADERS = {
    # This app renders server-side file paths and RELION's own output; stop
    # the browser from second-guessing declared content types.
    "X-Content-Type-Options": "nosniff",
    # Nothing here is meant to be embedded elsewhere, and framing it is the
    # setup for clickjacking a Run button.
    "X-Frame-Options": "DENY",
    # Don't leak project paths in the Referer when a link goes off-site.
    "Referrer-Policy": "same-origin",
}


@app.middleware("http")
async def security_headers(request: Request, call_next):
    response = await call_next(request)
    for header, value in _SECURITY_HEADERS.items():
        response.headers.setdefault(header, value)
    # HSTS only over a connection that is ALREADY TLS, and only when opted
    # into: it tells the browser to refuse plain HTTP to this host for the
    # given period, which is exactly right in front of a real certificate and
    # a self-inflicted lockout if you are still evaluating a self-signed one
    # and want to drop back to http. RELION_US_HSTS=1 turns it on.
    if os.environ.get("RELION_US_HSTS") == "1" and _is_secure_request(request):
        response.headers.setdefault(
            "Strict-Transport-Security", "max-age=31536000; includeSubDomains")
    return response


# The server has ONE active project, shared by every page connected to it, and
# it falls back to the default project whenever it restarts. A page that still
# shows the old project would then start jobs somewhere else entirely (relative
# paths such as `relion5_import/...` simply not found). Pages therefore say
# which project they are showing with every change they make, and the server
# refuses when that is not the project it is working in. Calls without the
# header (scripts, curl) are unaffected, and so are the calls that choose or
# browse for a project.
PROJECT_HEADER = "x-relion-us-project"
_PROJECT_GUARD_EXEMPT = ("/api/project/switch", "/api/project/init", "/api/project/create-folder",
                         "/api/project/browse", "/api/project/recent", "/api/auth/")


@app.middleware("http")
async def project_guard(request: Request, call_next):
    claimed = request.headers.get(PROJECT_HEADER)
    path = request.url.path
    if (claimed is not None and request.method in ("POST", "PUT", "PATCH", "DELETE")
            and path.startswith("/api/") and not path.startswith(_PROJECT_GUARD_EXEMPT)):
        shown = urllib.parse.unquote(claimed)
        active = str(run_manager.project_dir)
        if shown != active:
            return JSONResponse({
                "detail": f"This page is showing project {shown}, but the server is working in "
                          f"{active}. Nothing was changed.",
                "code": "project_mismatch", "active_project": active,
            }, status_code=409)
    return await call_next(request)


@app.middleware("http")
async def auth_gate(request: Request, call_next):
    cfg = auth.load_config()
    if not auth.is_enabled(cfg):
        return await call_next(request)
    path = request.url.path
    if path in _AUTH_PUBLIC_PATHS or auth.session_is_valid(request.cookies.get(auth.COOKIE_NAME), cfg):
        return await call_next(request)
    if path.startswith("/api/") or path.startswith("/ws/"):
        return JSONResponse({"detail": "Authentication required"}, status_code=401)
    return RedirectResponse(url="/login.html", status_code=302)


class LoginRequest(BaseModel):
    password: str


@app.get("/api/auth/status")
def auth_status():
    return {"enabled": auth.is_enabled()}


@app.post("/api/auth/login")
async def auth_login(req: LoginRequest, request: Request):
    # Lock out repeated failures BEFORE spending a KDF on the guess: scrypt
    # costs ~0.12s and ~32MB, so an unthrottled login endpoint is both a
    # guessing oracle and a cheap way to exhaust this machine's memory. The
    # old fixed 0.5s sleep did neither job -- it rate-limited one connection
    # while a script with 50 in parallel was unaffected.
    client = request.client.host if request.client else "unknown"
    allowed, retry_after = auth.login_attempt_allowed(client)
    if not allowed:
        raise HTTPException(
            status_code=429,
            detail=f"Too many failed attempts. Try again in {retry_after}s.",
            headers={"Retry-After": str(retry_after)},
        )
    cfg = auth.load_config()
    # Off the event loop: scrypt holds the GIL for its whole run, so hashing
    # inline would stall every other request and websocket in the app for
    # ~0.12s per login attempt.
    ok = await asyncio.to_thread(auth.verify_password, req.password, cfg)
    if not ok:
        auth.record_failed_login(client)
        raise HTTPException(status_code=401, detail="Incorrect password")
    auth.clear_failed_logins(client)
    # A correct password is the only moment the plaintext exists to re-hash
    # with, so an install still on the old PBKDF2 hash migrates here -- see
    # auth.upgrade_hash_if_needed. Best-effort and off the event loop for
    # the same reason as above.
    if auth.needs_rehash(cfg):
        await asyncio.to_thread(auth.upgrade_hash_if_needed, req.password, cfg)
        cfg = auth.load_config()
    response = JSONResponse({"ok": True})
    response.set_cookie(
        auth.COOKIE_NAME,
        auth.new_session_token(cfg),
        max_age=auth.SESSION_LIFETIME_SECONDS,
        httponly=True,
        samesite="lax",
        # Set only over TLS: a Secure cookie is never sent over plain HTTP,
        # so hard-coding it would silently break every plain-HTTP install
        # (the login would appear to succeed and every next request would
        # 401). Over TLS it is what stops the session token from leaking if
        # anything ever downgrades this host to http.
        secure=_is_secure_request(request),
    )
    return response


@app.post("/api/auth/logout")
def auth_logout(request: Request):
    response = JSONResponse({"ok": True})
    # delete_cookie must repeat the attributes the cookie was SET with:
    # a browser treats path/samesite/secure as part of the cookie's identity,
    # so a bare delete leaves an HTTPS-set Secure cookie in place and the
    # user stays logged in after clicking Log out.
    response.delete_cookie(
        auth.COOKIE_NAME,
        httponly=True,
        samesite="lax",
        secure=_is_secure_request(request),
    )
    return response


@app.get("/api/catalog")
def get_catalog():
    return {"categories": job_registry.categories(), "jobs": job_registry.list_catalog()}


def _custom_job_definition(internal_name: str) -> dict:
    """A custom job's definition, with `default_values` derived from its own
    options. Real RELION jobs get this key from
    job_registry.build_job_definition(); without it the frontend's
    `def.default_values || {}` fell back to an empty dict, so every custom
    job's popup opened with EVERY field blank -- a blank numeric field parses
    to NaN and a blank output path resolves to the job directory itself.
    Derived here rather than hand-written per job so the declared `default`
    on each option stays the single source of truth."""
    definition = dict(CUSTOM_JOB_DEFINITIONS[internal_name])
    definition["default_values"] = {
        opt["key"]: opt.get("default", "") for opt in definition.get("options", [])
    }
    return definition


def _isonet_job_definition(internal_name: str, output_subdir: str) -> dict:
    """IsoNet2 job counterpart of _custom_job_definition above. Unlike a
    custom job, an IsoNet2 job DOES have a real draft command (built by
    isonet_jobs.build_isonet_command, shown/editable exactly like a real
    RELION job's) -- included here too so the popup can render it
    immediately on open, before the user has changed any field."""
    definition = dict(EXTERNAL_COMMAND_JOBS[internal_name])
    definition["default_values"] = {
        opt["key"]: opt.get("default", "") for opt in definition.get("options", [])
    }
    definition["draft_command"] = build_external_command(
        internal_name, definition["default_values"], output_subdir)
    definition["output_subdir"] = output_subdir
    return definition


@app.get("/api/jobs/{internal_name}")
def get_job_definition(internal_name: str):
    if internal_name in CUSTOM_JOB_DEFINITIONS:
        return _custom_job_definition(internal_name)
    if internal_name in EXTERNAL_COMMAND_JOBS:
        output_subdir = run_manager.prospective_subdir(internal_name)
        return _isonet_job_definition(internal_name, output_subdir)
    try:
        # Prospective RELION-style output dir (<JobDir>/jobNNN) for the draft's
        # --o, matching RELION's run-from-project-root convention. Finalized at
        # Run time (see job_runner.start_subprocess_job).
        output_subdir = run_manager.prospective_subdir(internal_name)
        return job_registry.build_job_definition(internal_name, output_subdir=output_subdir)
    except KeyError:
        raise HTTPException(status_code=404, detail=f"Unknown job type: {internal_name}")


class DraftRequest(BaseModel):
    field_values: dict
    # The output dir the popup is currently targeting (from the job
    # definition's output_subdir). Kept stable across recomputes so the
    # command's --o doesn't jump job numbers while the user edits fields.
    output_subdir: str | None = None
    # Command Center "Overwrite" job action: recompute the draft for the
    # SAME output directory as an existing (e.g. failed) run, not a fresh
    # job number -- see StartRunRequest.overwrite_run_id. Takes priority
    # over output_subdir when both are somehow set.
    overwrite_run_id: str | None = None


@app.get("/api/jobs/{internal_name}/cli-options")
def job_cli_options(internal_name: str, nr_mpi: int = Query(1)):
    """Options the job's program accepts that its RELION form does not offer —
    the Inputs tab's Advanced section.

    Discovered by running the installed binary with --help (see
    program_help.py), not from the extracted job definitions: the GUI shows a
    subset of what the program accepts, and the extra ones are precisely the
    flags you would otherwise hunt for in `--help` output or the source.

    Always asks the serial binary (nr_mpi is accepted but ignored): the _mpi
    build takes the same options, and `relion_refine_mpi --help` hangs.
    """
    if internal_name in CUSTOM_JOB_DEFINITIONS:
        return {
            "available": False,
            "reason": "custom_job",
            "message": "This is a RELION-US import bridge, not a command-line "
                       "program — it has no extra CLI options.",
            "options": [],
        }
    if internal_name in EXTERNAL_COMMAND_JOBS:
        return {
            "available": False,
            "reason": "isonet_job" if internal_name in ISONET_JOB_DEFINITIONS else "deepetpicker_job",
            "message": "Every command-line flag for this job is already exposed as a field above "
                       "— there's no separate Advanced section to discover here.",
            "options": [],
        }
    try:
        raw = job_registry.raw_job(internal_name)
    except KeyError:
        raise HTTPException(status_code=404, detail=f"Unknown job type: {internal_name}")

    # Always the serial program: its options are the same as the _mpi build's,
    # and `<program>_mpi --help` hangs waiting on MPI instead of printing them.
    program = raw.get("program_guess") or raw.get("program_mpi")
    if not program:
        return {
            "available": False,
            "reason": "no_program",
            "message": "This job has no fixed program to ask — it runs the "
                       "executable you configure in its own fields.",
            "options": [],
        }
    try:
        # Flags the form covers that the extracted definition does not pair with
        # a field: the verified per-job overrides (e.g. Class3D's "Input
        # tomogram set" -> --tomograms) and the fields this app adds on top of
        # RELION's own (e.g. Class2D's tomogram set).
        base_name, _ = job_registry._resolve_tomo_variant(internal_name)
        covered = job_catalog.override_flags(base_name) | {
            o["flag"] for o in job_catalog.synthetic_options(internal_name) if o.get("flag")}
        payload = program_help.extra_options_for_job(raw, program, covered)
    except program_help.ProgramHelpError as exc:
        return {"available": False, "reason": "not_runnable", "message": str(exc),
                "program": program, "options": []}
    return {"available": True, **payload}


@app.post("/api/jobs/{internal_name}/draft")
def recompute_draft(internal_name: str, req: DraftRequest):
    if internal_name in CUSTOM_JOB_DEFINITIONS:
        raise HTTPException(status_code=400, detail="Custom jobs don't use draft commands")
    if internal_name in EXTERNAL_COMMAND_JOBS:
        if req.overwrite_run_id:
            try:
                output_subdir = run_manager.overwrite_target_subdir(req.overwrite_run_id)
            except ValueError as exc:
                raise HTTPException(status_code=409, detail=str(exc))
        else:
            output_subdir = req.output_subdir or run_manager.prospective_subdir(internal_name)
        draft = build_external_command(internal_name, req.field_values, output_subdir, run_manager.project_dir)
        return {"draft_command": draft, "unmapped_fields": [], "output_subdir": output_subdir}
    try:
        # raw_job() (not _load_raw()[internal_name] directly) resolves a
        # job_catalog.TOMO_VARIANT_OF entry (TomoMotioncorr/TomoCtffind) to
        # its real RELION job class's raw data -- see its own docstring.
        raw = job_registry.raw_job(internal_name)
    except KeyError:
        raise HTTPException(status_code=404, detail=f"Unknown job type: {internal_name}")
    if req.overwrite_run_id:
        # Deliberately NOT guarded by _reject_relion_run here, unlike the
        # real start-run/abort/delete endpoints: recomputing a draft is
        # read-only (nothing is submitted or written), and a job RELION
        # itself ran still has real settings worth showing, editing, and
        # copying -- readable straight from its own job.star, the same way
        # note.txt is. overwrite_target_subdir now resolves a RELION-native
        # run_id too (see _resolve_overwrite_target), so this Just Works;
        # the ACTUAL Overwrite action stays blocked for these jobs via
        # start_run's own _reject_relion_run check below.
        try:
            output_subdir = run_manager.overwrite_target_subdir(req.overwrite_run_id)
        except ValueError as exc:
            raise HTTPException(status_code=409, detail=str(exc))
    else:
        output_subdir = req.output_subdir or run_manager.prospective_subdir(internal_name)
    draft, unmapped = job_registry._build_draft_command(
        raw, req.field_values, internal_name, output_subdir
    )
    base_name, is_tomo = job_registry._resolve_tomo_variant(internal_name)
    notes = job_catalog.draft_notes(base_name, {**req.field_values, "is_tomo": is_tomo})
    return {"draft_command": draft, "unmapped_fields": unmapped, "output_subdir": output_subdir,
            "notes": notes}


class StartRunRequest(BaseModel):
    internal_name: str
    command: str | None = None
    field_values: dict | None = None
    subdir: str | None = None
    # Command Center "Overwrite" job action (see job_runner.py's
    # start_subprocess_job/start_custom_job docstrings): re-runs into the
    # SAME output directory + job number as an earlier run, instead of
    # allocating a new one.
    overwrite_run_id: str | None = None
    # "Submit to SLURM cluster" (see job_runner.start_subprocess_job's
    # slurm_options param / _run_slurm_job / _run_slurm_array_job). Only
    # meaningful for a real RELION job (never a custom job -- see the
    # branch below); left None (the default, most common case) runs the
    # command locally exactly as before. Shape: {"account", "partition",
    # "time_limit", "mem", "depends_on", "array_items", "array_throttle"},
    # all optional -- "depends_on" chains after another SLURM job ID
    # (issue #53); a non-empty "array_items" (list of strings) submits as
    # a SLURM array instead of a single job (issue #52), with
    # "array_throttle" capping simultaneous tasks.
    slurm: dict | None = None
    # Issue #78: hold this job until other jobs have finished. `wait_for` is a
    # list of run_ids; `wait_mode` is "success" (start only if every one of
    # them completed, otherwise cancel this job) or "any" (start once they've
    # all ended, however they ended). Only real RELION/IsoNet jobs can wait.
    wait_for: list[str] | None = None
    wait_mode: str = "success"
    # The popup says the command is not the one the form drew up (edited by
    # hand, or the form changed since) -- recorded on the run; see
    # JobRun.command_edited.
    command_edited: bool = False


@app.post("/api/runs")
async def start_run(req: StartRunRequest):
    if req.wait_for:
        if req.wait_mode not in WAIT_MODES:
            raise HTTPException(status_code=400, detail=f"wait_mode must be one of {list(WAIT_MODES)}")
        if req.internal_name in CUSTOM_JOB_DEFINITIONS or (
            req.internal_name == "Select" and job_catalog.select_is_interactive(req.field_values or {})
        ):
            raise HTTPException(
                status_code=400,
                detail="Only RELION, IsoNet and DeepETPicker command jobs can wait for another job; "
                       "in-app converters and pickers start immediately.")

    if req.overwrite_run_id and not run_manager.pipeline_sync_enabled():
        # Overwriting means re-running into that job's own directory. For a
        # job RELION owns, that used to always mean silently replacing
        # results its pipeline still describes -- but with sync on,
        # start_subprocess_job's overwrite branch (job_runner.py) re-uses
        # the SAME process row via pipeline_bridge.set_process_status
        # (matched by directory path, not by who originally registered the
        # row), the same mechanism that already keeps this app's own jobs'
        # RELION-recorded status correct across an Overwrite. Only block
        # when sync is off, since then there really is no way for this app
        # to update RELION's record, same reasoning as before.
        _reject_relion_run(req.overwrite_run_id, "overwritten")

    if req.internal_name in CUSTOM_JOB_DEFINITIONS:
        runner = CUSTOM_JOB_RUNNERS[req.internal_name]
        display_name = CUSTOM_JOB_DEFINITIONS[req.internal_name]["display_name"]
        values = req.field_values or {}

        async def factory(job_dir):
            # Use run_manager.project_dir (not the startup PROJECT_DIR
            # constant) so a project switched *after* this popup was opened
            # but *before* Run was clicked lands in the right place.
            # job_dir is this run's own <JobDir>/jobNNN, so converter outputs
            # land where the Outputs tab / Clean / Delete look for them.
            return await runner(run_manager.project_dir, values, job_dir)

        try:
            run = await run_manager.start_custom_job(
                req.internal_name, display_name, factory,
                field_values=values, overwrite_run_id=req.overwrite_run_id,
                # The picking jobs (Manualpick/TomoManualPick) only validate
                # their inputs here -- the real work is picking, done
                # afterward against this job's own directory via the Picker
                # button, not by this coroutine -- so a successful return
                # shouldn't complete the run. See start_custom_job's own
                # stays_running docstring; the "Done" button (set_status)
                # is what actually finishes it.
                stays_running=CUSTOM_JOB_DEFINITIONS[req.internal_name].get("is_picker", False),
            )
        except ValueError as exc:
            raise HTTPException(status_code=409, detail=str(exc))
        return run.to_summary()

    if req.internal_name == "Select" and job_catalog.select_is_interactive(req.field_values or {}):
        # Select is a 6-way branch (see job_catalog._select_program_override)
        # and only ONE branch -- no do_select_values/do_discard/do_split/
        # do_class_ranker/do_filaments/do_remove_duplicates checked -- is
        # this interactive one. It stays a normal JOB_CATALOG entry (the
        # other 5 branches are real, already-correct subprocess commands,
        # issue #55) rather than moving into CUSTOM_JOB_DEFINITIONS like
        # Manualpick/TomoExcludeTiltImages, so the routing decision has to
        # happen HERE, per-request, from field_values -- unlike every other
        # custom job, which is custom by internal_name alone.
        #
        # start_custom_job has no requirement that "Select" be a
        # CUSTOM_JOBS member: job_catalog.job_dirname/_register_in_relion_
        # pipeline both check JOB_CATALOG first, so this still registers
        # under the real relion.select label when two-way sync is on, and
        # JobRun.is_custom_job is derived from the command string
        # start_custom_job itself sets -- see select_interactive.py's
        # module docstring for the real-RELION behavior this reproduces.
        values = req.field_values or {}
        display_name = job_catalog.JOB_CATALOG["Select"][1]

        async def factory(job_dir):
            return await select_interactive.run_select_interactive(run_manager.project_dir, values, job_dir)

        try:
            run = await run_manager.start_custom_job(
                "Select", display_name, factory,
                field_values=values, overwrite_run_id=req.overwrite_run_id,
                # Same reasoning as the picking jobs above: the real work
                # (choosing classes) happens afterward through the Picker
                # button, not this validate-only coroutine.
                stays_running=True,
            )
        except ValueError as exc:
            raise HTTPException(status_code=409, detail=str(exc))
        return run.to_summary()

    if req.internal_name in EXTERNAL_COMMAND_JOBS:
        # The popup always sends the command box content along with the fields,
        # so "no command" is not the signal. Validate the fields when the
        # command is still one this app drafted (for the current fields, or for
        # the untouched defaults); a hand-edited command is the user's
        # responsibility, exactly as for every other job type.
        draft_subdir = req.subdir or run_manager.prospective_subdir(req.internal_name)
        drafted = {build_external_command(req.internal_name, req.field_values or {}, draft_subdir,
                                          run_manager.project_dir),
                   build_external_command(req.internal_name, {}, draft_subdir)}
        if not req.command or req.command in drafted:
            validate = (validate_deepetpicker_fields if req.internal_name in DEEPETPICKER_JOB_DEFINITIONS
                        else validate_isonet_fields)
            problems = validate(req.internal_name, req.field_values or {}, run_manager.project_dir)
            if problems:
                raise HTTPException(status_code=400, detail=" ".join(problems))

    if req.internal_name in EXTERNAL_COMMAND_JOBS:
        # An IsoNet2 / DeepETPicker job runs through the SAME execution primitive a real
        # RELION job does (start_subprocess_job -- local or SLURM,
        # identically), just with isonet_jobs.build_isonet_command in place
        # of job_registry._build_draft_command. req.command is the user's
        # (possibly hand-edited) command box content, same as a real job --
        # only fall back to rebuilding it here if it's somehow missing.
        display_name = EXTERNAL_COMMAND_JOBS[req.internal_name]["display_name"]
        subdir = req.subdir or run_manager.prospective_subdir(req.internal_name)
        command = req.command or build_external_command(
            req.internal_name, req.field_values or {}, subdir, run_manager.project_dir)
        try:
            run = await run_manager.start_subprocess_job(
                req.internal_name, display_name, command,
                subdir=subdir, field_values=req.field_values,
                overwrite_run_id=req.overwrite_run_id,
                slurm_options=req.slurm,
                wait_for=req.wait_for, wait_mode=req.wait_mode,
                command_edited=req.command_edited,
            )
        except ValueError as exc:
            raise HTTPException(status_code=409, detail=str(exc))
        return run.to_summary()

    if not req.command:
        raise HTTPException(status_code=400, detail="command is required for RELION job types")
    try:
        meta = job_registry.JOB_CATALOG[req.internal_name]
    except KeyError:
        raise HTTPException(status_code=404, detail=f"Unknown job type: {req.internal_name}")
    display_name = meta[1]
    try:
        run = await run_manager.start_subprocess_job(
            req.internal_name, display_name, req.command,
            subdir=req.subdir, field_values=req.field_values,
            overwrite_run_id=req.overwrite_run_id,
            slurm_options=req.slurm,
            wait_for=req.wait_for, wait_mode=req.wait_mode,
            command_edited=req.command_edited,
        )
    except ValueError as exc:
        raise HTTPException(status_code=409, detail=str(exc))
    return run.to_summary()


# ---------------------------------------------------------------------------
# Job drafts (issue #73) -- save a job's inputs without running it, and come
# back to them later. Unlike a run, a draft has no job directory/run_id and
# never touches run_manager at all; it's just field_values parked in
# project_manager's own per-project JSON file (see load_drafts/save_drafts),
# the same way recent-projects and settings are. The popup reopens a draft
# through the existing cloneFieldValues prefill path (frontend/app.js), not
# as an existingRun -- a draft was never started, so none of the run-only
# toolbar state (status, abort, overwrite, etc.) applies to it.
# ---------------------------------------------------------------------------
class SaveDraftRequest(BaseModel):
    internal_name: str
    display_name: str | None = None
    field_values: dict = {}


class UpdateDraftRequest(BaseModel):
    field_values: dict


@app.get("/api/drafts")
def list_drafts():
    return project_manager.load_drafts(run_manager.project_dir)


@app.post("/api/drafts")
def save_draft(req: SaveDraftRequest):
    drafts = project_manager.load_drafts(run_manager.project_dir)
    draft = {
        "draft_id": uuid.uuid4().hex[:12],
        "internal_name": req.internal_name,
        "display_name": req.display_name or req.internal_name,
        "field_values": req.field_values,
        "saved_at": time.time(),
    }
    drafts.append(draft)
    project_manager.save_drafts(run_manager.project_dir, drafts)
    return draft


@app.put("/api/drafts/{draft_id}")
def update_draft(draft_id: str, req: UpdateDraftRequest):
    drafts = project_manager.load_drafts(run_manager.project_dir)
    for d in drafts:
        if d.get("draft_id") == draft_id:
            d["field_values"] = req.field_values
            d["saved_at"] = time.time()
            project_manager.save_drafts(run_manager.project_dir, drafts)
            return d
    raise HTTPException(status_code=404, detail="Unknown draft_id")


@app.delete("/api/drafts/{draft_id}")
def delete_draft(draft_id: str):
    drafts = project_manager.load_drafts(run_manager.project_dir)
    remaining = [d for d in drafts if d.get("draft_id") != draft_id]
    if len(remaining) == len(drafts):
        raise HTTPException(status_code=404, detail="Unknown draft_id")
    project_manager.save_drafts(run_manager.project_dir, remaining)
    return {"ok": True}


def _reject_relion_run(run_id: str, action: str) -> None:
    """Imported RELION jobs are read-only here, for actions this app has no
    safe way to make RELION's own pipeline record agree with: abort (a
    still-running job's real completion status), resume, and delete (its
    process row and node/edge tables would be gone from disk but still
    describe something once true, with no relion_pipeliner verb to remove
    a process cleanly). Overwrite is the one exception to this whole
    function -- see start_run's own comment for why it's only gated on
    pipeline sync being on, not blocked outright, and calls this only when
    sync is off. alias/note edits don't call this at all (see the PATCH
    handler below) -- both are this app's own local metadata, stored in
    .relion_us/, never written into RELION's pipeline file, so there is
    nothing here for them to leave inconsistent.
    """
    if JobRunManager.is_relion_run(run_id):
        raise HTTPException(
            status_code=409,
            detail=(
                f"This job was run in RELION itself, not in RELION-US, so it "
                f"cannot be {action} from here — this app has no safe way to "
                f"keep RELION's own pipeline record consistent with that. "
                f"Use RELION's own GUI for that, or re-run the job here as a "
                f"new job."
            ),
        )


@app.get("/api/runs")
def list_runs():
    return run_manager.list_runs()


@app.post("/api/runs/{run_id}/abort")
async def abort_run(run_id: str):
    """Command Center 'Abort' action (real RELION 'Abort running')."""
    _reject_relion_run(run_id, "aborted")
    ok = await run_manager.abort_run(run_id)
    if not ok:
        raise HTTPException(status_code=409, detail="Run is not currently running (or doesn't exist)")
    return {"ok": True}


@app.post("/api/runs/{run_id}/resume")
async def resume_run(run_id: str):
    """The picker-style custom jobs' "Continue" toolbar action -- see
    JobRunManager.resume_run's own docstring. Restricted to jobs whose
    CUSTOM_JOB_DEFINITIONS entry sets is_picker (Manualpick/TomoManualPick/
    TomoExcludeTiltImages) here (not exposed generically): resuming a
    finished subprocess/compute job back to "running" has no real meaning --
    there is no process left to have stopped."""
    _reject_relion_run(run_id, "resumed")
    internal_name = run_manager.run_internal_name(run_id)
    if internal_name is None or not CUSTOM_JOB_DEFINITIONS.get(internal_name, {}).get("is_picker"):
        raise HTTPException(
            status_code=400,
            detail="Only a picker-style job (Manualpick/TomoManualPick/TomoExcludeTiltImages/PickFilter) can be resumed.",
        )
    try:
        updated = await run_manager.resume_run(run_id)
    except ValueError as exc:
        raise HTTPException(status_code=409, detail=str(exc))
    if updated is None:
        raise HTTPException(status_code=404, detail="Unknown run_id")
    return updated


class RunUpdateRequest(BaseModel):
    alias: str | None = None
    note: str | None = None
    status: str | None = None


@app.patch("/api/runs/{run_id}")
async def update_run(run_id: str, req: RunUpdateRequest):
    """Command Center 'Alias' / 'Edit Note' / 'Mark as finished'/'Mark as
    failed' actions, combined into one endpoint since they're all small,
    independent metadata edits. Any combination of fields may be given in
    one call; each is applied in turn.

    Everything is validated before anything is written, so a rejected status
    can't leave the alias/note edits from the same call partially applied.

    alias/note are exempt from the RELION-native read-only gate that status
    is not: both are purely this app's own local metadata
    (job_runner.JobRunManager.set_alias/set_note, "Real RELION 'X' job
    action" only in the sense of matching what that button does, not in
    writing anything into RELION's own pipeline file) -- renaming or
    annotating a job here can never leave RELION's record describing
    something untrue, because RELION's record never gets touched by it.
    status is different: RELION's own pipeline still considers itself the
    authority on THIS job's real completion state, so this app manually
    overriding it here would be exactly the kind of inconsistency the gate
    exists to prevent."""
    if req.alias is None and req.note is None and req.status is None:
        raise HTTPException(
            status_code=400,
            detail="Nothing to update -- provide alias, note, and/or status",
        )
    if req.status is not None and req.status not in MANUALLY_SETTABLE_STATUSES:
        raise HTTPException(
            status_code=400,
            detail=(
                f"status must be one of {sorted(MANUALLY_SETTABLE_STATUSES)} "
                f"(got {req.status!r})"
            ),
        )
    if req.status is not None:
        _reject_relion_run(run_id, "marked finished or failed")

    updated: dict | None = None
    if req.alias is not None:
        updated = run_manager.set_alias(run_id, req.alias)
        if updated is None:
            raise HTTPException(status_code=404, detail="Unknown run_id")
    if req.note is not None:
        updated = run_manager.set_note(run_id, req.note)
        if updated is None:
            raise HTTPException(status_code=404, detail="Unknown run_id")
    if req.status is not None:
        try:
            updated = await run_manager.set_status(run_id, req.status)
        except ValueError as exc:
            raise HTTPException(status_code=400, detail=str(exc))
        if updated is None:
            raise HTTPException(status_code=404, detail="Unknown run_id")
    return updated


@app.delete("/api/runs/{run_id}")
def delete_run(run_id: str, remove_files: bool = False):
    """Command Center 'Delete' action (real RELION 'Delete' job action).
    remove_files=true also removes the job's own output directory -- see
    job_runner.JobRunManager.delete_run's docstring for the safety checks."""
    _reject_relion_run(run_id, "deleted")
    ok, reason = run_manager.delete_run(run_id, remove_files=remove_files)
    if not ok:
        status_code = 404 if reason == "Unknown run_id" else 409
        raise HTTPException(status_code=status_code, detail=reason)
    return {"ok": True, "message": reason}


@app.get("/api/trash")
def list_trash():
    """Job Recovery (issue #2): every job Deleted with remove_files=true,
    still recoverable -- see project_manager.list_trash's own docstring."""
    return {"trash": project_manager.list_trash(run_manager.project_dir)}


@app.post("/api/trash/restore")
def restore_from_trash(trash_id: str):
    """"Restore" trash action -- moves the job back to its original
    <JobType>/jobNNN slot and re-adds its history entry. trash_id is a
    query param, not a path segment, since it's a Trash/-relative path
    containing slashes (same convention as the file-download/preview
    endpoints' own `path` query param, main.py's list_run_files/
    download_run_file)."""
    try:
        run = run_manager.restore_from_trash(trash_id)
    except FileExistsError as exc:
        raise HTTPException(status_code=409, detail=str(exc))
    if run is None:
        raise HTTPException(status_code=404, detail="Unknown trash_id")
    return run.to_summary()


@app.delete("/api/trash")
def permanently_delete_trash(trash_id: str | None = None):
    """"Permanently delete" (one job, trash_id given) / "Empty Trash" (the
    whole thing, trash_id omitted) -- the only genuinely irreversible path
    left once a job has been moved to Trash by Delete. Mirrors RELION's
    own separate, further-confirmed `File/Empty trash` action."""
    try:
        project_manager.permanently_delete_trash(run_manager.project_dir, trash_id)
    except ValueError as exc:
        raise HTTPException(status_code=400, detail=str(exc))
    except OSError as exc:
        # shutil.rmtree itself has no internal try/except (unlike delete_
        # run's own trash-move path) -- a permission error, a TOCTOU race
        # (something else already removed the target between the
        # exists() check and rmtree), etc. would otherwise 500 unhandled.
        raise HTTPException(status_code=500, detail=f"Could not permanently delete: {exc}")
    return {"ok": True}


@app.get("/api/runs/{run_id}/files")
def list_run_files(run_id: str, harsh: bool | None = None):
    """Outputs tab file listing. Pass `harsh` (true/false) to get the Clean
    / Harsh Clean review list instead (each file annotated with a
    `suggested` bool for the pre-checked selection -- see
    JobRunManager.cleanup_candidates' docstring for exactly what that
    means and why it's a suggestion, not RELION's own per-job-type rule)."""
    if harsh is None:
        files = run_manager.list_output_files(run_id)
    else:
        files = run_manager.cleanup_candidates(run_id, harsh=harsh)
    if files is None:
        raise HTTPException(status_code=404, detail="Unknown run_id")
    return {"files": files}


@app.get("/api/runs/{run_id}/files/download")
def download_run_file(run_id: str, path: str):
    """Single-file download for the Outputs tab (star/mrc/mrcs/etc -- any
    file actually present in the job's output directory)."""
    resolved = run_manager.resolve_output_file(run_id, path)
    if resolved is None:
        raise HTTPException(status_code=404, detail="File not found in this job's output directory")
    return FileResponse(resolved, filename=resolved.name)


PREVIEW_MAX_ROWS_CAP = 2000


@app.get("/api/runs/{run_id}/files/preview")
def preview_run_file(run_id: str, path: str, max_rows: int = 300):
    """Outputs tab: click a .star (or .coords / .csv table) filename (not its
    checkbox) to see its contents without downloading it. Parses every block in the file --
    RELION STAR files mix "list" blocks (single row of `_key value` pairs,
    e.g. model_general) with "loop_" blocks (multi-row tables, e.g.
    particles) -- and returns each in whatever shape it actually is, rather
    than assuming one or the other (see progress.py's
    _parse_model_star_cached for the bug that shape assumption caused
    elsewhere). Loop blocks are capped at max_rows: a data.star can have
    millions of particle rows, and this is a preview, not the download."""
    resolved = run_manager.resolve_output_file(run_id, path)
    if resolved is None:
        raise HTTPException(status_code=404, detail="File not found in this job's output directory")
    suffix = resolved.suffix.lower()
    if suffix != ".star" and suffix not in table_preview.TABLE_SUFFIXES:
        raise HTTPException(status_code=400, detail="Preview is only available for .star, .coords and .csv files")

    max_rows = max(1, min(max_rows, PREVIEW_MAX_ROWS_CAP))
    if suffix in table_preview.TABLE_SUFFIXES:
        try:
            return {"path": path, "blocks": table_preview.preview_table(resolved, max_rows)}
        except Exception as exc:  # noqa: BLE001 -- a malformed table is the user's file, not a server error
            raise HTTPException(status_code=400, detail=f"Could not read {resolved.name}: {exc}")

    import json as _json
    import starfile

    try:
        raw = starfile.read(resolved, always_dict=True)
    except Exception as exc:
        raise HTTPException(status_code=400, detail=f"Could not parse STAR file: {exc}")

    blocks = []
    for name, block in raw.items():
        if isinstance(block, dict):
            blocks.append({
                "name": name,
                "kind": "list",
                "fields": [{"key": k, "value": v} for k, v in block.items()],
            })
        else:
            total_rows = len(block)
            preview_df = block.head(max_rows)
            # Round-tripping through pandas' own to_json/loads (rather than
            # .values.tolist()) is what turns NaN into null and numpy
            # scalars (int64/float64) into plain JSON-safe types -- both of
            # which FastAPI's default encoder chokes on straight from a
            # DataFrame.
            split = _json.loads(preview_df.to_json(orient="split", date_format="iso"))
            blocks.append({
                "name": name,
                "kind": "loop",
                "columns": split["columns"],
                "rows": split["data"],
                "total_rows": total_rows,
                "truncated": total_rows > max_rows,
            })

    return {"path": path, "blocks": blocks}


class DeleteFilesRequest(BaseModel):
    relative_paths: list[str]


@app.post("/api/runs/{run_id}/files/delete")
def delete_run_files(run_id: str, req: DeleteFilesRequest):
    """Executes a user-confirmed Clean / Harsh Clean selection (or any
    manual file selection from the Outputs tab) -- see
    JobRunManager.delete_output_files' docstring."""
    if not req.relative_paths:
        raise HTTPException(status_code=400, detail="relative_paths is empty -- nothing to delete")
    return run_manager.delete_output_files(run_id, req.relative_paths)


@app.get("/api/runs/{run_id}/files/zip")
def download_run_files_zip(run_id: str, path: list[str] = Query(...)):
    """'Download selected as .zip' for the Outputs tab -- bounded to
    whatever the user checked (not a recursive zip of the whole output
    directory, which for cryo-EM/tomography outputs can be many GB): built
    to a temp file rather than in memory, and cleaned up after the response
    is sent via FastAPI's BackgroundTask."""
    # resolve_output_files, not resolve_output_file per path: the latter
    # re-reads the project's whole run_history.json for every entry in a
    # selection that can easily be hundreds of files (see its docstring).
    pairs = run_manager.resolve_output_files(run_id, path)
    if pairs is None:
        raise HTTPException(status_code=404, detail="Unknown run_id")
    resolved_paths = []
    for rel, resolved in pairs:
        if resolved is None:
            raise HTTPException(status_code=404, detail=f"File not found in this job's output directory: {rel}")
        resolved_paths.append((rel, resolved))

    tmp = tempfile.NamedTemporaryFile(suffix=".zip", delete=False)
    tmp.close()
    tmp_path = Path(tmp.name)
    try:
        with zipfile.ZipFile(tmp_path, "w", zipfile.ZIP_DEFLATED) as zf:
            for rel, resolved in resolved_paths:
                zf.write(resolved, arcname=rel)
    except Exception:
        # Only the success path gets a BackgroundTask cleanup, so without this
        # a failed zip (disk full, file removed mid-write) would leave the temp
        # file behind permanently -- and these are cryo-EM sized.
        tmp_path.unlink(missing_ok=True)
        raise

    def _cleanup():
        tmp_path.unlink(missing_ok=True)

    return FileResponse(
        tmp_path, filename=f"{run_id}_outputs.zip", media_type="application/zip",
        background=BackgroundTask(_cleanup),
    )


class ProjectPathRequest(BaseModel):
    path: str


@app.get("/api/project")
def get_project():
    return {
        "path": str(run_manager.project_dir),
        "is_relion_project": project_manager.is_relion_project(run_manager.project_dir),
        "history": run_manager.list_runs(),
        # 'tomo' | 'spa' | 'mixed' | 'unknown' — best-effort guess from which
        # job types this project has actually run (there's no single SPA/
        # Tomo flag in RELION's own STAR files; see
        # project_manager.detect_pipeline_hint()). The frontend uses this to
        # optionally auto-select the Jobs-list toggle; it never gates which
        # jobs are runnable.
        "pipeline_hint": project_manager.detect_pipeline_hint(run_manager.project_dir),
    }


@app.post("/api/project/browse")
def browse_project(req: ProjectPathRequest):
    target = Path(req.path).expanduser() if req.path.strip() else run_manager.project_dir
    try:
        target = target.resolve()
        return project_manager.list_dir(target)
    except FileNotFoundError:
        raise HTTPException(status_code=404, detail=f"No such directory: {target}")
    except NotADirectoryError:
        raise HTTPException(status_code=400, detail=f"Not a directory: {target}")


@app.get("/api/project/pipeline-sync")
def get_pipeline_sync():
    """Whether this project's jobs are recorded in RELION's own
    `default_pipeline.star`, so both GUIs see the same history.

    `available` is whether `relion_pipeliner` is installed at all — without it
    there is no safe way to touch that file, since RELION's own binary is what
    computes the node graph and honours the lock protocol.
    """
    pd = run_manager.project_dir
    return {
        "enabled": project_manager.pipeline_sync_setting(pd),
        "available": pipeline_bridge.is_available(),
        "pipeliner_path": pipeline_bridge.pipeliner_path(),
        "locked": pipeline_bridge.is_locked(pd),
        "project": str(pd),
    }


class PipelineSyncRequest(BaseModel):
    enabled: bool


@app.post("/api/project/pipeline-sync")
def set_pipeline_sync(req: PipelineSyncRequest):
    pd = run_manager.project_dir
    if req.enabled and not pipeline_bridge.is_available():
        raise HTTPException(
            status_code=409,
            detail=(
                f"{pipeline_bridge.PIPELINER_BINARY} is not on this machine's PATH. "
                "It ships with RELION, and RELION-US uses it rather than writing "
                "default_pipeline.star itself."
            ),
        )
    enabled = project_manager.set_pipeline_sync(pd, req.enabled)
    return {"enabled": enabled, "available": pipeline_bridge.is_available(),
            "locked": pipeline_bridge.is_locked(pd), "project": str(pd)}


@app.get("/api/project/recent")
def recent_projects():
    """Recently opened project directories, most recent first, for the Change
    Project dialog's quick-switch list. `exists`/`is_project` are recomputed on
    every call — a folder can be deleted, or become a real RELION project, with
    this app uninvolved."""
    return {"recent": project_manager.load_recent_projects()}


@app.post("/api/project/recent/remove")
def forget_recent_project(req: ProjectPathRequest):
    """Remove one entry from the recent list. Bookmark only — the directory
    itself is never touched."""
    project_manager.forget_project(req.path)
    return {"ok": True, "recent": project_manager.load_recent_projects()}


class GlobalSettingsRequest(BaseModel):
    values: dict[str, Any]


@app.get("/api/settings")
def get_settings():
    """Global (per-user) stored defaults for the Settings popup — job-run
    field defaults and a few app-behavior knobs. Not project-scoped, unlike
    pipeline-sync above."""
    return {"settings": project_manager.load_global_settings()}


@app.put("/api/settings")
def put_settings(req: GlobalSettingsRequest):
    """Partial update — only keys present in `values` change; see
    save_global_settings' own merge behavior. Unknown keys are silently
    dropped, not an error, so a stale frontend build can't wedge bad data in."""
    return {"settings": project_manager.save_global_settings(req.values)}


@app.post("/api/project/switch")
def switch_project(req: ProjectPathRequest):
    target = Path(req.path).expanduser().resolve()
    # A path that doesn't exist yet is treated the same as "exists but
    # isn't a RELION project" -- both land on the same "start a new
    # project here / pick a different folder" prompt, since starting a
    # new project (POST /api/project/init) creates the directory anyway.
    if not target.is_dir() or not project_manager.is_relion_project(target):
        reason = "does_not_exist" if not target.is_dir() else "not_a_relion_project"
        return {"ok": False, "reason": reason, "path": str(target)}
    run_manager.set_project_dir(target)
    project_manager.remember_project(target)
    return {"ok": True, "path": str(target), "history": run_manager.list_runs()}


@app.post("/api/project/init")
def init_project(req: ProjectPathRequest):
    target = Path(req.path).expanduser().resolve()
    try:
        project_manager.init_new_project(target)
    except project_manager.PermissionDeniedError as exc:
        return {"ok": False, "reason": "permission_denied", "message": str(exc)}
    run_manager.set_project_dir(target)
    project_manager.remember_project(target)
    return {"ok": True, "path": str(target), "history": run_manager.list_runs()}


@app.post("/api/project/create-folder")
def create_folder_endpoint(req: ProjectPathRequest):
    """Backs the Change Project browser's "Create Folder" button. Creates
    the folder, then returns a fresh listing of it (same shape as
    /api/project/browse) so the frontend can drop straight into it without
    a second round trip."""
    target = Path(req.path).expanduser().resolve()
    try:
        project_manager.create_folder(target)
    except project_manager.PermissionDeniedError as exc:
        return {"ok": False, "reason": "permission_denied", "message": str(exc)}
    except OSError as exc:
        return {"ok": False, "reason": "error", "message": f"Could not create folder: {exc}"}

    try:
        listing = project_manager.list_dir(target)
    except (FileNotFoundError, NotADirectoryError) as exc:
        return {"ok": False, "reason": "error", "message": str(exc)}
    return {"ok": True, "path": str(target), "listing": listing}


@app.get("/api/runs/{run_id}")
def get_run(run_id: str):
    if JobRunManager.is_relion_run(run_id):
        # A job RELION itself ran: no live output to stream, but its real
        # option values come out of the job's own job.star.
        detail = run_manager.relion_run_detail(run_id)
        if detail is None:
            raise HTTPException(status_code=404, detail="Unknown run_id")
        return {**detail, "stdout_lines": [], "stderr_lines": []}
    run = run_manager.get(run_id)
    if run is None:
        # Not live in this backend (started before a restart): the persisted
        # record plus whatever its run.out / run.err still hold.
        record = run_manager._resolve_run_record(run_id)
        if record is None:
            raise HTTPException(status_code=404, detail="Unknown run_id")
        out, err = _saved_output(record)
        return {**record, "stdout_lines": out, "stderr_lines": err}
    return {
        **run.to_summary(),
        "stdout_lines": run.stdout_lines,
        "stderr_lines": run.stderr_lines,
    }


def _log_followers(record: dict) -> tuple[LogFollower, LogFollower]:
    cwd = Path(record["cwd"]) if record.get("cwd") else Path("/nonexistent")
    return LogFollower(cwd / "run.out"), LogFollower(cwd / "run.err")


def _saved_output(record: dict) -> tuple[list[str], list[str]]:
    """The tail of a job's saved stdout/stderr (see LogFollower), with a first
    line saying so when earlier output was left out."""
    result = []
    for name, follower in zip(("run.out", "run.err"), _log_followers(record)):
        lines, truncated = follower.initial()
        if truncated:
            lines.insert(0, f"[RELION-US] Earlier output left out -- showing the last {len(lines)} lines "
                            f"of {name}; the whole file is in the job's directory.")
        result.append(lines)
    return result[0], result[1]


@app.websocket("/ws/events")
async def events_websocket(websocket: WebSocket):
    """Issue #79: one socket per browser tab that says "the job list changed"
    ({"type": "runs_changed", run_id, status}) the moment any job's state is
    recorded, so the Command Center updates without a page refresh. It carries
    no job data itself -- the tab just re-fetches /api/project -- which keeps
    this correct for every kind of change (status, alias, note, delete,
    restore) without enumerating them. Auth re-checked here for the same
    reason as run_websocket below."""
    cfg = auth.load_config()
    if auth.is_enabled(cfg) and not auth.session_is_valid(
        websocket.cookies.get(auth.COOKIE_NAME), cfg
    ):
        await websocket.close(code=4401)
        return
    await websocket.accept()
    queue: asyncio.Queue = asyncio.Queue(maxsize=100)
    run_manager.event_subscribers.append(queue)

    async def watch_for_disconnect() -> None:
        try:
            while True:
                await websocket.receive_text()
        except Exception:  # noqa: BLE001 - any disconnect/protocol error ends it
            pass

    reader = asyncio.create_task(watch_for_disconnect())
    try:
        await websocket.send_json({"type": "hello"})
        while True:
            get_next = asyncio.create_task(queue.get())
            done, _ = await asyncio.wait({get_next, reader}, return_when=asyncio.FIRST_COMPLETED)
            if reader in done:
                get_next.cancel()
                break
            await websocket.send_json(get_next.result())
    except (WebSocketDisconnect, RuntimeError):
        pass
    finally:
        reader.cancel()
        if queue in run_manager.event_subscribers:
            run_manager.event_subscribers.remove(queue)


@app.websocket("/ws/runs/{run_id}")
async def run_websocket(websocket: WebSocket, run_id: str):
    # @app.middleware("http") (the auth_gate above) only ever sees "http"
    # scope requests -- Starlette routes a websocket's ASGI scope around it
    # entirely, so the same check has to happen again here, before accept(),
    # or password protection would gate every page and every REST call except
    # the one carrying a job's live output.
    cfg = auth.load_config()
    if auth.is_enabled(cfg) and not auth.session_is_valid(
        websocket.cookies.get(auth.COOKIE_NAME), cfg
    ):
        await websocket.close(code=4401)
        return
    await websocket.accept()
    run = run_manager.get(run_id)
    if run is None:
        await _stream_saved_run(websocket, run_id)
        return

    # Replay what's already happened so a popup opened after the run
    # started (or reopened after a refresh) isn't missing history.
    for line in run.stdout_lines:
        await websocket.send_json({"type": "stdout", "line": line})
    for line in run.stderr_lines:
        await websocket.send_json({"type": "stderr", "line": line})
    await websocket.send_json({"type": "status", "status": run.status, "exit_code": run.exit_code})

    queue: asyncio.Queue = asyncio.Queue()
    run.subscribers.append(queue)

    async def watch_for_disconnect() -> None:
        # Starlette only raises WebSocketDisconnect from receive*(), never
        # from send*(). Without this reader the send loop below would park on
        # queue.get() forever once the run finished -- leaking a task, a queue
        # and a subscribers entry for every popup the user ever opened.
        try:
            while True:
                await websocket.receive_text()
        except Exception:  # noqa: BLE001 - any disconnect/protocol error ends it
            pass

    reader = asyncio.create_task(watch_for_disconnect())
    try:
        while True:
            get_next = asyncio.create_task(queue.get())
            done, _ = await asyncio.wait(
                {get_next, reader}, return_when=asyncio.FIRST_COMPLETED
            )
            if reader in done:          # client went away
                get_next.cancel()
                break
            await websocket.send_json(get_next.result())
    except (WebSocketDisconnect, RuntimeError):
        pass
    finally:
        reader.cancel()
        if queue in run.subscribers:
            run.subscribers.remove(queue)


FOLLOW_SAVED_POLL_S = 1.0


async def _stream_saved_run(websocket: WebSocket, run_id: str) -> None:
    """The live-output socket for a run this backend does not hold -- one
    started before the backend was last restarted (every job in the history
    after a restart), or one RELION itself ran. There is no in-memory stream
    to join, but every job's output is also in run.out / run.err in its job
    directory, so replay the tail of those and, if the job is still going,
    keep following them. (This used to answer a bare "Unknown run_id", which
    the popup then printed into the Alerts tab and live output of every
    reopened job.)"""
    record = run_manager._resolve_run_record(run_id)
    if record is None:
        await websocket.send_json({"type": "error", "line": "Unknown run_id"})
        await websocket.close()
        return

    async def watch_for_disconnect() -> None:
        try:
            while True:
                await websocket.receive_text()
        except Exception:  # noqa: BLE001 - any disconnect/protocol error ends it
            pass

    reader = asyncio.create_task(watch_for_disconnect())
    try:
        out_follow, err_follow = _log_followers(record)
        for follower, kind, name in ((out_follow, "stdout", "run.out"), (err_follow, "stderr", "run.err")):
            lines, truncated = follower.initial()
            if truncated:
                await websocket.send_json({"type": kind, "line": (
                    f"[RELION-US] Earlier output left out -- showing the last {len(lines)} lines of {name}; "
                    f"the whole file is in the job's directory.")})
            for line in lines:
                await websocket.send_json({"type": kind, "line": line})

        status = record.get("status")
        await websocket.send_json({"type": "status", "status": status, "exit_code": record.get("exit_code")})
        if status not in (STATUS_RUNNING, STATUS_QUEUED, STATUS_PENDING):
            return

        pid = record.get("pid")
        if pid and not JobRunManager._pid_matches_persisted_run(pid, record):
            await websocket.send_json({"type": "stdout", "line": (
                "[RELION-US] This job's process is no longer running. RELION-US was not running when it "
                "ended (restarting RELION-US can stop a running job), so its final status was never recorded. "
                "Abort it to clear the stale \"running\" state.")})
            return
        await websocket.send_json({"type": "stdout", "line": (
            "[RELION-US] This job was started before RELION-US was last restarted, so it is not tracked "
            "live. Its saved output (run.out / run.err) is shown and followed here while the job runs.")})

        while not reader.done():
            await asyncio.wait({reader}, timeout=FOLLOW_SAVED_POLL_S)
            if reader.done():
                break
            for follower, kind in ((out_follow, "stdout"), (err_follow, "stderr")):
                for text, replace in follower.new_entries():
                    message = {"type": kind, "line": text}
                    if replace:
                        message["replace"] = True       # a progress bar redrawn in place
                    await websocket.send_json(message)
            latest = run_manager._resolve_run_record(run_id) or record
            if latest.get("status") != status:
                status = latest.get("status")
                await websocket.send_json({"type": "status", "status": status, "exit_code": latest.get("exit_code")})
            if status not in (STATUS_RUNNING, STATUS_QUEUED, STATUS_PENDING):
                break
            if pid and not JobRunManager._pid_matches_persisted_run(pid, latest):
                await websocket.send_json({"type": "stdout", "line": (
                    "[RELION-US] This job's process has ended. Its final status was not recorded (RELION-US "
                    "was restarted while it ran, which can stop a running job); Abort clears the stale "
                    "\"running\" state.")})
                break
    except (WebSocketDisconnect, RuntimeError):
        pass
    finally:
        reader.cancel()
        try:
            await websocket.close()
        except RuntimeError:
            pass


@app.websocket("/ws/terminal")
async def terminal_websocket(websocket: WebSocket) -> None:
    # Same manual auth re-check as run_websocket above -- the HTTP
    # auth_gate middleware never sees websocket scope. This socket is a
    # real interactive shell, so it needs the exact same gate as
    # everything else, not a weaker one.
    cfg = auth.load_config()
    if auth.is_enabled(cfg) and not auth.session_is_valid(
        websocket.cookies.get(auth.COOKIE_NAME), cfg
    ):
        await websocket.close(code=4401)
        return
    await websocket.accept()

    session = terminal_session.TerminalSession()
    try:
        session.start(run_manager.project_dir)
    except OSError as exc:
        await websocket.send_json({"type": "error", "data": f"Could not start shell: {exc}"})
        await websocket.close()
        return

    async def pump_output() -> None:
        while True:
            data = await session.read()
            await websocket.send_json({"type": "output", "data": data.decode("utf-8", errors="replace")})

    async def pump_input() -> None:
        while True:
            msg = await websocket.receive_json()
            msg_type = msg.get("type")
            if msg_type == "input":
                data = msg.get("data")
                # msg.get("data", "") only substitutes when the key is
                # ABSENT, not when it's present as null/non-string --
                # {"data": null} would otherwise crash this task with
                # AttributeError on .encode(), same as it would above.
                if isinstance(data, str):
                    session.write(data.encode("utf-8", errors="replace"))
            elif msg_type == "resize":
                cols, rows = msg.get("cols"), msg.get("rows")
                # struct.pack's "H" fields are 0..65535 -- a client sending
                # a value outside that range would otherwise raise
                # struct.error inside session.resize(), which isn't an
                # OSError and so isn't caught by that method's own guard.
                if (
                    isinstance(cols, int) and isinstance(rows, int)
                    and 1 <= cols <= 65535 and 1 <= rows <= 65535
                ):
                    session.resize(cols, rows)

    # Two independent tasks (send loop, receive loop) raced against each
    # other, not one task quietly running alongside a while-loop: a send
    # failure (e.g. the client half-closed the connection) used to die
    # inside a fire-and-forget task with no one watching it, leaving the
    # receive loop parked on receive_json() forever with output silently
    # going nowhere. Whichever task ends first (clean disconnect or a real
    # error) now tears the other down too, via the same "race + inspect
    # exceptions" shape run_websocket above uses for its own queue/reader
    # race.
    output_task = asyncio.create_task(pump_output())
    input_task = asyncio.create_task(pump_input())
    try:
        done, _pending = await asyncio.wait(
            {output_task, input_task}, return_when=asyncio.FIRST_COMPLETED
        )
        for task in done:
            # Retrieve it (send/receive failing, e.g. a half-closed socket,
            # or a clean WebSocketDisconnect) so asyncio doesn't log a
            # "Task exception was never retrieved" warning -- either way
            # this connection is over; finally below tears down the other
            # task and the session regardless of which one ended or why.
            task.exception()
    finally:
        output_task.cancel()
        input_task.cancel()
        session.close()


# --------------------------------------------------------------------------
# Live progress for iterative jobs (Class2D/Class3D/Refine3D/InitialModel/...)
# Reads the per-iteration run_it###_model.star RELION writes itself; renders
# class thumbnails on demand from the MRCs it already wrote. Nothing is cached
# to disk. See progress.py.
# --------------------------------------------------------------------------


@app.get("/api/runs/{run_id}/progress")
def run_progress(run_id: str):
    cwd = run_manager._resolve_run_cwd(run_id)
    if cwd is None:
        raise HTTPException(status_code=404, detail="Unknown run_id")
    internal_name = run_manager.run_internal_name(run_id)
    if not internal_name or not progress.supports_progress(internal_name):
        return {"available": False, "supported": False, "iterations": [], "latest": None}
    try:
        data = progress.read_progress(Path(cwd))
    except progress.ProgressError as exc:
        raise HTTPException(status_code=400, detail=str(exc))
    data["supported"] = True
    return data


@app.get("/api/runs/{run_id}/progress/iteration/{iteration}")
def run_progress_iteration(run_id: str, iteration: int):
    """One specific iteration's full class breakdown (see
    progress.read_iteration) -- what lets the Progress tab show any past
    iteration's images, not just whichever was newest when the popup opened
    or the last poll landed."""
    cwd = run_manager._resolve_run_cwd(run_id)
    if cwd is None:
        raise HTTPException(status_code=404, detail="Unknown run_id")
    try:
        return progress.read_iteration(Path(cwd), iteration)
    except progress.ProgressError as exc:
        raise HTTPException(status_code=404, detail=str(exc))


@app.get("/api/runs/{run_id}/orientation-distribution")
def run_orientation_distribution(run_id: str):
    """Viewing-direction 2D histogram for the most recent completed
    iteration (see progress.read_orientation_distribution) -- ON DEMAND
    only, triggered by a button in the frontend, never auto-polled: unlike
    every other Progress tab read, this one parses a per-PARTICLE file that
    can run into the tens of millions of rows."""
    cwd = run_manager._resolve_run_cwd(run_id)
    if cwd is None:
        raise HTTPException(status_code=404, detail="Unknown run_id")
    internal_name = run_manager.run_internal_name(run_id)
    if not internal_name or not progress.supports_orientation_distribution(internal_name):
        return {"available": False, "supported": False}
    data = progress.read_orientation_distribution(Path(cwd))
    data["supported"] = True
    return data


@app.get("/api/runs/{run_id}/mask-preview")
def run_mask_preview(run_id: str):
    """The Make Mask Progress tab: a picture of the first mask the job has
    finished (see mask_preview.py), drawn the first time one exists. The PNG
    itself is then fetched through the ordinary run-file download."""
    cwd = run_manager._resolve_run_cwd(run_id)
    if cwd is None:
        raise HTTPException(status_code=404, detail="Unknown run_id")
    if run_manager.run_internal_name(run_id) != "IsonetMakeMask":
        return {"supported": False, "available": False}
    return mask_preview.mask_preview(
        Path(cwd), run_manager.project_dir, run_manager.run_field_values(run_id) or {},
        ISONET_JOB_DEFINITIONS["IsonetMakeMask"])


# --------------------------------------------------------------------------
# Filter Picks (pick_filter.py): the tuner's data. Every route reads the picks
# file named in the run's own fn_data field; only /apply writes, and only into
# this job's directory.
# --------------------------------------------------------------------------


def _pick_filter_context(run_id: str):
    cwd = run_manager._resolve_run_cwd(run_id)
    if cwd is None:
        raise HTTPException(status_code=404, detail="Unknown run_id")
    if run_manager.run_internal_name(run_id) != "PickFilter":
        raise HTTPException(status_code=400, detail="This is not a Filter Picks job")
    return Path(cwd), run_manager.run_field_values(run_id) or {}


def _pick_filter_table(run_id: str):
    cwd, values = _pick_filter_context(run_id)
    try:
        return cwd, values, pick_filter.load_table(run_manager.project_dir, str(values.get("fn_data") or ""))
    except (pick_filter.PickFilterError, viz.VizError) as exc:
        raise HTTPException(status_code=400, detail=str(exc))


@app.get("/api/pick-filter/{run_id}/info")
def pick_filter_info(run_id: str):
    """What the tuner opens with: the numeric columns (score-like first), the
    default one, and the selection the job currently holds."""
    _, values, table = _pick_filter_table(run_id)
    info = pick_filter.summary(table)
    info["current"] = {"column": values.get("select_label"), "min": values.get("select_minval"),
                       "max": values.get("select_maxval")}
    info["has_preview_source"] = table.image_column == "rlnMicrographName" or bool(values.get("fn_preview"))
    # which images can be drawn (null: all of them)
    info["previewable"] = pick_filter.previewable_images(run_manager.project_dir, table,
                                                         str(values.get("fn_preview") or ""))
    return info


@app.get("/api/pick-filter/{run_id}/histogram")
def pick_filter_histogram(run_id: str, column: str = Query(...), bins: int = Query(60, ge=2, le=200)):
    _, _, table = _pick_filter_table(run_id)
    try:
        return pick_filter.histogram(table, column, bins)
    except pick_filter.PickFilterError as exc:
        raise HTTPException(status_code=400, detail=str(exc))


@app.get("/api/pick-filter/{run_id}/counts")
def pick_filter_counts(run_id: str, column: str = Query(...), lo: float = Query(...), hi: float = Query(...)):
    _, _, table = _pick_filter_table(run_id)
    try:
        return pick_filter.counts(table, column, lo, hi)
    except pick_filter.PickFilterError as exc:
        raise HTTPException(status_code=400, detail=str(exc))


@app.get("/api/pick-filter/{run_id}/image")
def pick_filter_image(run_id: str, column: str = Query(...), image: str = Query(...)):
    """One image's picks (in its own voxels, each with the column's value) and the
    file to draw them on."""
    _, values, table = _pick_filter_table(run_id)
    try:
        return pick_filter.image_picks(run_manager.project_dir, table, column, image,
                                       str(values.get("fn_preview") or ""))
    except (pick_filter.PickFilterError, viz.VizError) as exc:
        raise HTTPException(status_code=400, detail=str(exc))


class PickFilterApplyRequest(BaseModel):
    column: str
    lo: float
    hi: float


@app.post("/api/pick-filter/{run_id}/apply")
def pick_filter_apply(run_id: str, req: PickFilterApplyRequest):
    """Write the job's particles.star for this selection (RELION's select on value)
    and make the job remember it. Only while the session is open: a finished job
    is re-opened with Continue first, as for the picking jobs."""
    cwd, values, table = _pick_filter_table(run_id)
    record = run_manager._resolve_run_record(run_id) or {}
    if record.get("status") != "running":
        raise HTTPException(status_code=409, detail="This job is not running: press Continue to reopen the session.")
    try:
        result = pick_filter.apply_filter(run_manager.project_dir, str(values.get("fn_data")), cwd,
                                          req.column, req.lo, req.hi)
    except (pick_filter.PickFilterError, viz.VizError) as exc:
        raise HTTPException(status_code=400, detail=str(exc))
    selection = pick_filter.record_selection(cwd, None, req.column, req.lo, req.hi)
    run_manager.update_field_values(run_id, selection)
    return {**result, "selection": selection}


# --------------------------------------------------------------------------
# Analyze popup (Menu > Tools > Analyze) -- reads across a run's whole
# iteration history rather than just the latest, for the classification/
# refinement convergence charts. See analyze.py. Not gated by
# progress.supports_progress() the way the endpoints above are: the
# frontend's own tab/run-picker already only ever calls these for a run of
# the right job type, and a mismatched call just gets available: False back
# (no optimiser.star/model.star found), same as an unstarted run would.
# --------------------------------------------------------------------------


@app.get("/api/runs/{run_id}/analyze/convergence")
def analyze_convergence(run_id: str):
    cwd = run_manager._resolve_run_cwd(run_id)
    if cwd is None:
        raise HTTPException(status_code=404, detail="Unknown run_id")
    return analyze.read_optimiser_series(Path(cwd))


@app.get("/api/runs/{run_id}/analyze/class-distribution")
def analyze_class_distribution(run_id: str):
    cwd = run_manager._resolve_run_cwd(run_id)
    if cwd is None:
        raise HTTPException(status_code=404, detail="Unknown run_id")
    return analyze.read_class_distribution_series(Path(cwd))


@app.get("/api/runs/{run_id}/analyze/class-fsc")
def analyze_class_fsc(run_id: str, iteration: int | None = Query(None)):
    cwd = run_manager._resolve_run_cwd(run_id)
    if cwd is None:
        raise HTTPException(status_code=404, detail="Unknown run_id")
    return analyze.read_class_fsc(Path(cwd), iteration)


class AnalyzeScatterRequest(BaseModel):
    path: str


@app.post("/api/analyze/particle-scatter")
def analyze_particle_scatter(req: AnalyzeScatterRequest):
    """Not tied to a run_id, unlike the endpoints above -- the Particles tab
    points this at any particles STAR directly (see analyze.py's own
    docstring on that section)."""
    try:
        return analyze.read_particle_scatter_columns(run_manager.project_dir, req.path)
    except analyze.AnalyzeError as exc:
        raise HTTPException(status_code=400, detail=str(exc))


@app.post("/api/analyze/micrograph-scatter")
def analyze_micrograph_scatter(req: AnalyzeScatterRequest):
    """Same request shape as particle-scatter above; see
    analyze.read_micrograph_scatter_columns for the corrected_micrographs.star
    merge this one does that the particle version doesn't need."""
    try:
        return analyze.read_micrograph_scatter_columns(run_manager.project_dir, req.path)
    except analyze.AnalyzeError as exc:
        raise HTTPException(status_code=400, detail=str(exc))


class AnalyzeExportRequest(BaseModel):
    path: str
    row_indices: list[int]
    complement: bool = False
    filename: str
    block: str = "particles"


@app.post("/api/analyze/export-star")
def analyze_export_star(req: AnalyzeExportRequest):
    """This app's first STAR-*writing* endpoint -- see
    analyze.export_star_subset's own docstring for why the destination is
    a bare filename, never a path. `block` is "particles" (default) or
    "micrographs" -- which loop_ table in the source file row_indices
    refer to."""
    if req.block not in ("particles", "micrographs"):
        raise HTTPException(status_code=400, detail="block must be 'particles' or 'micrographs'")
    try:
        return analyze.export_star_subset(
            run_manager.project_dir, req.path, req.row_indices, req.complement, req.filename, req.block,
        )
    except analyze.AnalyzeError as exc:
        raise HTTPException(status_code=400, detail=str(exc))


@app.get("/api/runs/{run_id}/progress/thumbnail")
def run_progress_thumbnail(run_id: str, reference: str = Query(...)):
    cwd = run_manager._resolve_run_cwd(run_id)
    if cwd is None:
        raise HTTPException(status_code=404, detail="Unknown run_id")
    try:
        png = progress.render_class_thumbnail(Path(cwd), reference)
    except progress.ProgressError as exc:
        raise HTTPException(status_code=400, detail=str(exc))
    # Immutable: RELION never rewrites a completed iteration's class images, so
    # the browser can keep these without re-fetching while the popup is open.
    return Response(
        content=png,
        media_type="image/png",
        headers={"Cache-Control": "private, max-age=3600"},
    )


@app.get("/api/runs/{run_id}/ctf-qc")
def run_ctf_qc(run_id: str):
    """Every micrograph/tilt-image's CTF fit numbers for a CTF Estimation
    job's QC charts (see ctf_qc.read_ctf_qc) -- end-of-job only, since
    RELION itself only writes this once, when the whole job finishes."""
    cwd = run_manager._resolve_run_cwd(run_id)
    if cwd is None:
        raise HTTPException(status_code=404, detail="Unknown run_id")
    internal_name = run_manager.run_internal_name(run_id)
    if not internal_name or not ctf_qc.supports_ctf_qc(internal_name):
        return {"available": False, "supported": False, "count": 0, "micrographs": []}
    data = ctf_qc.read_ctf_qc(Path(cwd))
    data["supported"] = True
    return data


@app.get("/api/runs/{run_id}/ctf-qc/thumbnail")
def run_ctf_qc_thumbnail(run_id: str, reference: str = Query(...)):
    cwd = run_manager._resolve_run_cwd(run_id)
    if cwd is None:
        raise HTTPException(status_code=404, detail="Unknown run_id")
    try:
        png = ctf_qc.render_ctf_thumbnail(Path(cwd), reference)
    except ctf_qc.ProgressError as exc:
        raise HTTPException(status_code=400, detail=str(exc))
    # Immutable: RELION never rewrites a finished job's CTF images, so the
    # browser can keep these without re-fetching while the popup is open.
    return Response(
        content=png,
        media_type="image/png",
        headers={"Cache-Control": "private, max-age=3600"},
    )


# --------------------------------------------------------------------------
# Tomogram / particle-pick visualizer (a plain tool, NOT a RELION job — it
# never appears in the Command Center and writes nothing). See viz.py.
# --------------------------------------------------------------------------


class VizInspectRequest(BaseModel):
    path: str
    particles_path: str | None = None


@app.post("/api/viz/inspect")
def viz_inspect(req: VizInspectRequest):
    try:
        return viz.inspect(run_manager.project_dir, req.path, req.particles_path)
    except viz.VizError as exc:
        raise HTTPException(status_code=400, detail=str(exc))


@app.get("/api/viz/volume-info")
def viz_volume_info(mrc_path: str = Query(...)):
    try:
        return viz.volume_info(run_manager.project_dir, mrc_path)
    except viz.VizError as exc:
        raise HTTPException(status_code=400, detail=str(exc))


@app.get("/api/viz/slice")
def viz_slice(
    mrc_path: str = Query(...),
    axis: str = Query("z"),
    index: int = Query(0),
    lo: float | None = Query(None),
    hi: float | None = Query(None),
    # The orthogonal viewer's left panel needs [y, z] rather than [z, y]; see
    # viz.render_slice_png().
    transpose: bool = Query(False),
    # Overridable so a caller rendering many small thumbnails at once (the
    # Exclude Tilt Images reviewer's per-image list, dozens of images per
    # tilt series) can ask for a genuinely small PNG instead of downloading
    # render_slice_png's full 1200px default and letting CSS scale it down
    # client-side.
    max_dim: int = Query(1200),
    # Gaussian smoothing in voxels, applied in 3-D (0 = off); see viz._gaussian_slice.
    sigma: float = Query(0.0),
):
    try:
        png = viz.render_slice_png(
            run_manager.project_dir, mrc_path, axis, index, lo, hi, max_dim=max_dim, transpose=transpose,
            sigma=sigma,
        )
    except viz.VizError as exc:
        raise HTTPException(status_code=400, detail=str(exc))
    return Response(content=png, media_type="image/png")


@app.get("/api/viz/volume3d/info")
def viz_volume3d_info(mrc_path: str = Query(...), max_dim: int = Query(volume3d.DEFAULT_MAX_DIM)):
    """What the 3D viewer needs to know about a volume: its shape, voxel size,
    the downsampling factor, and density statistics for choosing a contour.
    Builds (and caches) the downsampled copy `volume3d/file` then serves."""
    try:
        return volume3d.public_info(volume3d.prepare(run_manager.project_dir, mrc_path, max_dim))
    except viz.VizError as exc:
        raise HTTPException(status_code=400, detail=str(exc))


@app.get("/api/viz/volume3d/file")
def viz_volume3d_file(mrc_path: str = Query(...), max_dim: int = Query(volume3d.DEFAULT_MAX_DIM)):
    """The downsampled MRC itself, for Mol* to load."""
    try:
        info = volume3d.prepare(run_manager.project_dir, mrc_path, max_dim)
    except viz.VizError as exc:
        raise HTTPException(status_code=400, detail=str(exc))
    return FileResponse(info["file"], media_type="application/octet-stream", filename=info["name"])


class VizPicksRequest(BaseModel):
    particles_path: str
    tomo_name: str | None = None
    # volume dims + voxel size, needed only to place centred-Angstrom coords
    volume: dict | None = None


@app.post("/api/viz/picks")
def viz_picks(req: VizPicksRequest):
    try:
        return viz.load_picks(
            run_manager.project_dir, req.particles_path, req.tomo_name, req.volume
        )
    except viz.VizError as exc:
        raise HTTPException(status_code=400, detail=str(exc))


# --------------------------------------------------------------------------
# Manual picking (Manualpick / TomoManualPick) -- the in-browser picker
# (viz.py's viewer, with picking enabled) saves/loads into a specific job's
# own output directory, rather than the standalone Visualize tool's
# arbitrary-file read-only mode above. See manual_pick.py's module docstring
# for the STAR formats this writes.
# --------------------------------------------------------------------------


def _manual_pick_job_dir(run_id: str) -> Path:
    """The output directory of a manual-picking job, by run_id -- 404 if the
    run doesn't exist, matching every other run_id-scoped endpoint.

    _resolve_run_cwd (not run_manager.get) so a picking session started in
    an earlier backend session -- Continue, reached after a restart -- is
    still reachable: its picks and job directory are sitting right there
    in persisted history/RELION's own pipeline, same fix as issue #77."""
    cwd = run_manager._resolve_run_cwd(run_id)
    if cwd is None:
        raise HTTPException(status_code=404, detail="Unknown run_id")
    return cwd


class SpaPickSaveRequest(BaseModel):
    mic_path: str
    picks: list[dict]


@app.get("/api/manual-pick/{run_id}/spa/micrographs")
def manual_pick_spa_micrographs(run_id: str, fn_in: str = Query(...)):
    try:
        return {"micrographs": manual_pick.list_spa_micrographs(run_manager.project_dir, fn_in)}
    except manual_pick.ManualPickError as exc:
        raise HTTPException(status_code=400, detail=str(exc))


@app.get("/api/manual-pick/{run_id}/spa/load")
def manual_pick_spa_load(run_id: str, mic_path: str = Query(...)):
    job_dir = _manual_pick_job_dir(run_id)
    return {"picks": manual_pick.load_spa_picks(run_manager.project_dir, job_dir, mic_path)}


@app.post("/api/manual-pick/{run_id}/spa/save")
def manual_pick_spa_save(run_id: str, req: SpaPickSaveRequest):
    job_dir = _manual_pick_job_dir(run_id)
    try:
        return manual_pick.save_spa_picks(run_manager.project_dir, job_dir, req.mic_path, req.picks)
    except (manual_pick.ManualPickError, OSError) as exc:
        raise HTTPException(status_code=400, detail=str(exc))


class TomoPickSaveRequest(BaseModel):
    tomo_name: str
    picks: list[dict]
    tomograms_star_path: str


@app.get("/api/manual-pick/{run_id}/tomo/load")
def manual_pick_tomo_load(run_id: str, tomo_name: str = Query(...),
                          tomograms_star_path: str | None = Query(None)):
    job_dir = _manual_pick_job_dir(run_id)
    return manual_pick.load_tomo_picks_info(
        run_manager.project_dir, job_dir, tomo_name, tomograms_star_path)


@app.post("/api/manual-pick/{run_id}/tomo/save")
def manual_pick_tomo_save(run_id: str, req: TomoPickSaveRequest):
    job_dir = _manual_pick_job_dir(run_id)
    try:
        return manual_pick.save_tomo_picks(
            run_manager.project_dir, job_dir, req.tomo_name, req.picks, req.tomograms_star_path)
    except (manual_pick.ManualPickError, viz.VizError, OSError) as exc:
        raise HTTPException(status_code=400, detail=str(exc))


# --------------------------------------------------------------------------
# Exclude Tilt Images (TomoExcludeTiltImages) -- the in-browser tilt-image
# reviewer, replacing relion_tomo_exclude_tilt_images' own napari GUI (a
# desktop window with no headless flag at all -- see exclude_tilts.py's
# module docstring) the same way manual_pick.py replaces relion_manualpick's
# FLTK canvas above. Saves/loads into a specific job's own output directory
# -- see exclude_tilts.py for the STAR formats this writes.
# --------------------------------------------------------------------------


def _exclude_tilts_job(run_id: str) -> tuple[Path, str]:
    """This run's own output dir + its recorded `in_tiltseries` input -- 404
    if the run doesn't exist, 400 if it has no input recorded (shouldn't
    happen in practice: the runner requires it -- see custom_jobs.
    run_exclude_tilt_images -- but a hand-crafted/imported run could lack
    it).

    run_field_values/_resolve_run_cwd (not run_manager.get) so a review
    session started in an earlier backend session is still reachable after
    a restart -- see issue #77: this used to 404 the moment the backend
    that started the job was no longer the one running, even though the
    job's own directory and in_tiltseries are sitting right there in
    persisted history/RELION's own pipeline."""
    field_values = run_manager.run_field_values(run_id)
    if field_values is None:
        raise HTTPException(status_code=404, detail="Unknown run_id")
    in_tiltseries = field_values.get("in_tiltseries", "")
    if not in_tiltseries:
        raise HTTPException(status_code=400, detail="This job has no input tilt series STAR recorded.")
    cwd = run_manager._resolve_run_cwd(run_id)
    return cwd, in_tiltseries


@app.get("/api/exclude-tilts/{run_id}/series")
def exclude_tilts_series(run_id: str):
    job_dir, in_tiltseries = _exclude_tilts_job(run_id)
    try:
        return {"series": exclude_tilts.series_summary(run_manager.project_dir, job_dir, in_tiltseries)}
    except exclude_tilts.ExcludeTiltsError as exc:
        raise HTTPException(status_code=400, detail=str(exc))


@app.get("/api/exclude-tilts/{run_id}/images")
def exclude_tilts_images(run_id: str, tomo_name: str = Query(...)):
    job_dir, in_tiltseries = _exclude_tilts_job(run_id)
    try:
        return {"images": exclude_tilts.list_images(run_manager.project_dir, job_dir, in_tiltseries, tomo_name)}
    except exclude_tilts.ExcludeTiltsError as exc:
        raise HTTPException(status_code=400, detail=str(exc))


class ExcludeTiltsSaveRequest(BaseModel):
    tomo_name: str
    excluded_movie_names: list[str]


@app.post("/api/exclude-tilts/{run_id}/save")
def exclude_tilts_save(run_id: str, req: ExcludeTiltsSaveRequest):
    job_dir, in_tiltseries = _exclude_tilts_job(run_id)
    try:
        return exclude_tilts.save_tilt_series_exclusions(
            run_manager.project_dir, job_dir, in_tiltseries, req.tomo_name, req.excluded_movie_names,
        )
    except (exclude_tilts.ExcludeTiltsError, OSError) as exc:
        raise HTTPException(status_code=400, detail=str(exc))


# --------------------------------------------------------------------------
# Select (interactive selection) -- the in-browser replacement for
# relion_display's own --gui desktop window on the Select job's interactive
# branch (see job_catalog._select_program_override and
# select_interactive.py's module docstring). Covers all three real
# interactive input variants (fn_model class-average selection, fn_mic
# micrographs, fn_data particles) via select_interactive._select_mode's
# same fn_model-then-fn_mic-then-fn_data precedence as real RELION.
# --------------------------------------------------------------------------


def _select_job(run_id: str) -> tuple[Path, dict]:
    """This run's own output dir + its recorded field_values -- 404 if the
    run doesn't exist, 400 if none of fn_model/fn_mic/fn_data are recorded
    (shouldn't happen in practice: the runner requires one -- see
    select_interactive.run_select_interactive -- but a hand-crafted/
    imported run could lack it).

    run_field_values/_resolve_run_cwd (not run_manager.get) so a selection
    session started in an earlier backend session is still reachable after
    a restart -- see issue #77."""
    field_values = run_manager.run_field_values(run_id)
    if field_values is None:
        raise HTTPException(status_code=404, detail="Unknown run_id")
    if not (field_values.get("fn_model") or field_values.get("fn_mic") or field_values.get("fn_data")):
        raise HTTPException(status_code=400, detail="This job has no fn_model/fn_mic/fn_data recorded.")
    return run_manager._resolve_run_cwd(run_id), field_values


@app.get("/api/select/{run_id}/classes")
def select_classes(run_id: str):
    """Route name kept from the classes-only first pass (avoids a
    frontend/backend rename) -- the response's own "mode" field is what
    now distinguishes classes from micrographs/particles; see
    select_interactive.list_items."""
    _job_dir, field_values = _select_job(run_id)
    try:
        return select_interactive.list_items(run_manager.project_dir, field_values)
    except select_interactive.SelectInteractiveError as exc:
        raise HTTPException(status_code=400, detail=str(exc))


@app.get("/api/select/{run_id}/thumbnail")
def select_thumbnail(run_id: str, reference: str = Query(...)):
    _job_dir, field_values = _select_job(run_id)
    try:
        png = select_interactive.render_thumbnail(run_manager.project_dir, field_values, reference)
    except select_interactive.SelectInteractiveError as exc:
        raise HTTPException(status_code=400, detail=str(exc))
    # Immutable, same reasoning as /api/runs/{run_id}/progress/thumbnail:
    # RELION never rewrites a completed iteration's class images, and this
    # job never rewrites its own input STAR either.
    return Response(
        content=png,
        media_type="image/png",
        headers={"Cache-Control": "private, max-age=3600"},
    )


class SelectSaveRequest(BaseModel):
    selected: list[int]


@app.post("/api/select/{run_id}/save")
def select_save(run_id: str, req: SelectSaveRequest):
    job_dir, field_values = _select_job(run_id)
    try:
        return select_interactive.save(run_manager.project_dir, job_dir, field_values, req.selected)
    except (select_interactive.SelectInteractiveError, OSError) as exc:
        raise HTTPException(status_code=400, detail=str(exc))


@app.get("/favicon.ico", include_in_schema=False)
def favicon():
    """Browsers request this automatically on every page load; without a
    route it's a spurious 404 in server logs and in browser-automation
    error collectors (Playwright, etc.). No icon file yet, so just answer
    with an empty 204 instead of a 404."""
    return Response(status_code=204)


class _NoCacheStaticFiles(StaticFiles):
    """StaticFiles sends only ETag/Last-Modified by default, no
    Cache-Control -- browsers then apply their own heuristic freshness
    lifetime and can silently keep serving a stale app.js/style.css for a
    long time after a code change, with no failed request to notice. Forcing
    revalidation on every request costs a conditional GET (cheap, usually a
    304) but guarantees the browser never runs code/styles older than what's
    on disk, which matters for a tool developed and used on the same
    machine like this one.
    """

    def file_response(self, *args, **kwargs):
        response = super().file_response(*args, **kwargs)
        response.headers["Cache-Control"] = "no-cache"
        return response


# Serve the frontend last, so /api/* and /ws/* above take precedence.
app.mount("/", _NoCacheStaticFiles(directory=str(APP_DIR.parent / "frontend"), html=True), name="frontend")
