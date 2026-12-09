"""
HTTP-level tests for main.py's FastAPI routes (issue #39).

Before this file, every route in main.py was exercised only indirectly --
unit tests hit JobRunManager/project_manager/etc. directly, and the
Playwright suites at the repo root drive a real browser -- so a change that
broke an endpoint's status code, response shape, or request wiring (a typo
in a route decorator, a wrong status code, a field renamed on one side of
the fetch() call but not the other) could pass every existing test. This
file uses FastAPI's TestClient to call the real ASGI app in-process, no
mocks, covering the run lifecycle and the error-path status codes a browser
suite tends to never exercise (they mostly click through the happy path).

This is the first TestClient usage in the repo (see the module docstring
below for why `main.run_manager` -- a module-level singleton -- needs a
dedicated per-test wiring trick, not just `tmp_path` on its own).
"""
import asyncio
import os
import stat
import sys
import time
from pathlib import Path

import httpx2
import pytest
from fastapi.testclient import TestClient

pd = pytest.importorskip("pandas")
starfile = pytest.importorskip("starfile")
np = pytest.importorskip("numpy")
mrcfile = pytest.importorskip("mrcfile")

sys.path.insert(0, str(Path(__file__).resolve().parent.parent))

import main
import project_manager


# ---------------------------------------------------------------------------
# A RELION-native project, built by hand the same way
# test_relion_project_adoption.py's own `relion_project` fixture does --
# reused here (not imported) so this file's 409-on-a-RELION-run coverage
# doesn't depend on that file's fixture staying shaped the same way. Schema
# verified against RELION's own source, per that file's module docstring:
#   * default_pipeline.star -> PipeLine::write(), src/pipeliner.cpp
#   * status labels         -> procstatus_type2label, src/pipeline_jobs.h
# ---------------------------------------------------------------------------
RELION_PIPELINE_STAR = """
# version 30001

data_pipeline_general

_rlnPipeLineJobCounter                      2


# version 30001

data_pipeline_processes

loop_
_rlnPipeLineProcessName #1
_rlnPipeLineProcessAlias #2
_rlnPipeLineProcessTypeLabel #3
_rlnPipeLineProcessStatusLabel #4
Import/job001/           None            relion.import.movies     Succeeded
"""


@pytest.fixture
def client(tmp_path, monkeypatch):
    """A TestClient wired to a fresh, empty tmp_path project.

    Isolates every test from this dev machine's real
    ~/.config/relion_us -- which, on this box, has password protection
    turned ON (a real auth.json with "enabled": true) -- by redirecting
    XDG_CONFIG_HOME into tmp_path (project_manager.config_root() honours
    it; see its own docstring). Without this, main.py's auth_gate
    middleware would 401 every /api/ request a plain unauthenticated
    TestClient makes, since it reads that config fresh on every request.

    main.run_manager is a MODULE-LEVEL SINGLETON, built once at import
    time from the process's cwd (main.py:204, `run_manager =
    JobRunManager(PROJECT_DIR)`). Since `main` is only ever imported once
    per test process, per-test isolation can't come from cwd or env vars
    read at import time -- instead this calls set_project_dir() to repoint
    the already-constructed singleton at a fresh tmp_path project, exactly
    the mechanism POST /api/project/switch uses at runtime (main.py:868-869)
    to move the whole app to a different project without restarting it.
    """
    monkeypatch.setenv("XDG_CONFIG_HOME", str(tmp_path / "xdg_config"))
    project_dir = tmp_path / "project"
    project_manager.init_new_project(project_dir)
    main.run_manager.set_project_dir(project_dir)
    return TestClient(main.app)


@pytest.fixture
def picker_client(tmp_path, monkeypatch):
    """Same wiring as `client` above, but enters TestClient's own context
    manager so its blocking portal (and the event loop it owns) persists
    across requests within one test.

    Needed specifically for a picker-style custom job (TomoExcludeTiltImages
    here): start_custom_job schedules its work as a fire-and-forget
    `asyncio.create_task`. Against the plain `client` fixture (never
    entered as `with TestClient(...) as client:`), Starlette's TestClient
    spins up a FRESH portal+event loop for every individual request and
    tears it down as soon as that request returns -- which cancels any
    task still in flight. Confirmed for real: the run landed in "aborted"
    ("Aborted by user.") within about a millisecond of being started,
    every time. Real subprocess jobs elsewhere in this file don't hit
    this (their OS-level process runs/exits independent of asyncio task
    supervision), so `client` stays exactly as it was for them."""
    monkeypatch.setenv("XDG_CONFIG_HOME", str(tmp_path / "xdg_config"))
    project_dir = tmp_path / "project"
    project_manager.init_new_project(project_dir)
    main.run_manager.set_project_dir(project_dir)
    with TestClient(main.app) as test_client:
        yield test_client


@pytest.fixture
def relion_native_run_id(client):
    """Hand-writes a RELION-native project (pipeline file + job directory,
    no run ever started through this app) into the client's own project
    directory, then returns the run_id the Command Center assigns it
    ("relion:job001" -- see JobRunManager.is_relion_run). Used by the 409
    tests below: _reject_relion_run is exactly the gate that keeps this
    app from touching a job it never ran and has no safe way to describe
    consistently with RELION's own pipeline record."""
    project_dir = main.run_manager.project_dir
    (project_dir / "default_pipeline.star").write_text(RELION_PIPELINE_STAR)
    (project_dir / "Import" / "job001").mkdir(parents=True)
    return "relion:job001"


def _wait_for_status(client, run_id, statuses, timeout_s=5.0):
    deadline = time.monotonic() + timeout_s
    last = None
    while time.monotonic() < deadline:
        resp = client.get(f"/api/runs/{run_id}")
        last = resp.json()
        if last.get("status") in statuses:
            return last
        time.sleep(0.02)
    raise AssertionError(f"run {run_id} never reached {statuses}, last seen: {last}")


# ---------------------------------------------------------------------------
# Run lifecycle
# ---------------------------------------------------------------------------


def test_start_list_get_a_run(client):
    """POST /api/runs -> the run shows up in both GET /api/runs (the
    Command Center list) and GET /api/runs/{id} (its own detail view),
    with the exact command this app was asked to run -- the same
    field/command shape test_job_runner.py's own start_subprocess_job
    tests use directly against JobRunManager, just now over real HTTP."""
    resp = client.post("/api/runs", json={
        "internal_name": "Import",
        "command": "echo hello",
        "subdir": "Import/job001",
    })
    assert resp.status_code == 200
    run = resp.json()
    assert run["internal_name"] == "Import"
    assert run["command"] == "echo hello"
    run_id = run["run_id"]

    listed = client.get("/api/runs")
    assert listed.status_code == 200
    assert any(r["run_id"] == run_id for r in listed.json())

    detail = client.get(f"/api/runs/{run_id}")
    assert detail.status_code == 200
    assert detail.json()["run_id"] == run_id
    # GET .../{id} carries stdout/stderr lines the summary-only list
    # endpoint doesn't -- this is the field the Command Center's log
    # panel actually reads.
    assert "stdout_lines" in detail.json()

    _wait_for_status(client, run_id, {"completed", "failed"})


def test_abort_a_running_job(client):
    """POST .../abort against a job that's actually still running --
    unlike the 409 error-path test below, this exercises the success
    branch: a still-alive `sleep` gets killed and the run's own status
    flips to "aborted".

    This deliberately does NOT use the synchronous `client` fixture's
    TestClient for the actual calls (only for its project-directory setup):
    that TestClient drives each request through its own event-loop portal,
    which -- confirmed while writing this test -- forces the background
    `asyncio.create_task` started by POST /api/runs (job_runner.py's
    `_run_subprocess`) to run to full completion (all 30 real seconds of
    `sleep 30`) before the FIRST synchronous call even returns, so a
    second synchronous call always finds it already terminal, never
    "running". Driving both calls from one `asyncio.run()` on a single
    persistent event loop (the same pattern test_job_runner.py's own tests
    use directly against JobRunManager, see its module docstring) lets the
    launched task actually run concurrently with the test, the way it does
    for a real client talking to a real running server.
    """
    async def go():
        transport = httpx2.ASGITransport(app=main.app)
        async with httpx2.AsyncClient(transport=transport, base_url="http://testserver") as ac:
            resp = await ac.post("/api/runs", json={
                "internal_name": "Import",
                "command": "sleep 30",
                "subdir": "Import/job001",
            })
            run_id = resp.json()["run_id"]
            # Wait for the launcher to actually spawn the process -- there's
            # a real window, by design, between start_subprocess_job()
            # returning and run.proc existing (see abort_run's own PENDING
            # comment) -- so this exercises the "kill a live process" branch
            # specifically, not the earlier "cancel before spawn" one.
            for _ in range(150):
                run = main.run_manager.runs.get(run_id)
                if run is not None and run.proc is not None:
                    break
                await asyncio.sleep(0.02)
            assert run is not None and run.proc is not None, "process never spawned"

            abort_resp = await ac.post(f"/api/runs/{run_id}/abort")

            for _ in range(150):
                run = main.run_manager.runs.get(run_id)
                if run is not None and run.status == "aborted":
                    break
                await asyncio.sleep(0.02)
            return abort_resp, run

    abort_resp, run = asyncio.run(go())
    assert abort_resp.status_code == 200
    assert abort_resp.json() == {"ok": True}
    assert run.status == "aborted"


def test_delete_a_finished_run(client):
    """DELETE /api/runs/{id} removes a finished run from the Command
    Center list -- confirmed here by its own GET going 404 afterward, not
    just by the delete response's own "ok" flag."""
    resp = client.post("/api/runs", json={
        "internal_name": "Import",
        "command": "echo hello",
        "subdir": "Import/job001",
    })
    run_id = resp.json()["run_id"]
    _wait_for_status(client, run_id, {"completed", "failed"})

    delete_resp = client.delete(f"/api/runs/{run_id}")
    assert delete_resp.status_code == 200
    assert delete_resp.json()["ok"] is True

    assert client.get(f"/api/runs/{run_id}").status_code == 404


# ---------------------------------------------------------------------------
# Error-path status codes
# ---------------------------------------------------------------------------


def test_unknown_run_id_404s_on_get(client):
    resp = client.get("/api/runs/no-such-run")
    assert resp.status_code == 404


def test_unknown_run_id_409s_on_abort(client):
    """abort_run's own ValueError-free "not found" path returns False,
    which main.py maps to 409 (not 404) -- see abort_run's own comment
    "Run is not currently running (or doesn't exist)": an unknown id and
    an already-finished run are deliberately indistinguishable here,
    since neither is something the Abort button can act on."""
    resp = client.post("/api/runs/no-such-run/abort")
    assert resp.status_code == 409
    assert "not currently running" in resp.json()["detail"]


def test_unknown_run_id_404s_on_delete(client):
    resp = client.delete("/api/runs/no-such-run")
    assert resp.status_code == 404


def test_abort_an_already_finished_run_returns_409(client):
    """The exact message match matters here: this is the one case where an
    unknown run_id and an already-finished run share a status code and
    detail string on purpose (see abort_run's own docstring reasoning,
    tested separately above for the unknown-id case)."""
    resp = client.post("/api/runs", json={
        "internal_name": "Import",
        "command": "echo hello",
        "subdir": "Import/job001",
    })
    run_id = resp.json()["run_id"]
    _wait_for_status(client, run_id, {"completed", "failed"})

    abort_resp = client.post(f"/api/runs/{run_id}/abort")
    assert abort_resp.status_code == 409
    assert abort_resp.json()["detail"] == "Run is not currently running (or doesn't exist)"


def test_patch_with_no_fields_is_400(client):
    """update_run validates everything before writing anything -- an empty
    PATCH body (no alias, note, or status) is the one input that can't be
    partially applied, so it's rejected outright rather than silently
    succeeding as a no-op."""
    resp = client.post("/api/runs", json={
        "internal_name": "Import",
        "command": "echo hello",
        "subdir": "Import/job001",
    })
    run_id = resp.json()["run_id"]

    patch_resp = client.patch(f"/api/runs/{run_id}", json={})
    assert patch_resp.status_code == 400
    assert "Nothing to update" in patch_resp.json()["detail"]


def test_patch_with_invalid_status_is_400(client):
    resp = client.post("/api/runs", json={
        "internal_name": "Import",
        "command": "echo hello",
        "subdir": "Import/job001",
    })
    run_id = resp.json()["run_id"]

    patch_resp = client.patch(f"/api/runs/{run_id}", json={"status": "not-a-real-status"})
    assert patch_resp.status_code == 400
    assert "status must be one of" in patch_resp.json()["detail"]


def test_patch_status_on_a_relion_native_run_is_409(client, relion_native_run_id):
    """_reject_relion_run's whole reason to exist: this app has no safe way
    to make RELION's own pipeline record agree with a manually-forced
    "completed"/"failed" on a job RELION itself ran, so status edits on a
    "relion:jobNNN" id are blocked outright (unlike alias/note, which are
    this app's own local metadata -- see update_run's own docstring)."""
    resp = client.patch(f"/api/runs/{relion_native_run_id}", json={"status": "completed"})
    assert resp.status_code == 409
    assert "run in RELION itself" in resp.json()["detail"]


def test_abort_a_relion_native_run_is_409(client, relion_native_run_id):
    resp = client.post(f"/api/runs/{relion_native_run_id}/abort")
    assert resp.status_code == 409
    assert "run in RELION itself" in resp.json()["detail"]


def test_delete_a_relion_native_run_is_409(client, relion_native_run_id):
    resp = client.delete(f"/api/runs/{relion_native_run_id}")
    assert resp.status_code == 409
    assert "run in RELION itself" in resp.json()["detail"]


# ---------------------------------------------------------------------------
# Simple read-only endpoints
# ---------------------------------------------------------------------------


def test_get_project_reports_the_current_project_dir(client):
    """The Project panel's own source of truth: whatever set_project_dir
    last pointed the singleton at (this fixture's tmp_path project), not
    the module's original startup PROJECT_DIR."""
    resp = client.get("/api/project")
    assert resp.status_code == 200
    body = resp.json()
    assert body["path"] == str(main.run_manager.project_dir)
    assert body["is_relion_project"] is True
    assert body["history"] == []


def test_get_settings_returns_a_settings_dict(client):
    resp = client.get("/api/settings")
    assert resp.status_code == 200
    assert isinstance(resp.json()["settings"], dict)


def test_post_runs_with_slurm_payload_submits_via_sbatch(client, tmp_path, monkeypatch):
    """POST /api/runs with a `slurm` field must reach
    JobRunManager.start_subprocess_job's slurm_options path (issue #1) --
    end-to-end through the real HTTP layer, not just the job_runner unit
    tests. Uses a stub sbatch on PATH, same technique
    test_slurm_job_runner.py uses directly against JobRunManager.

    Deliberately does NOT use the synchronous `client` fixture's TestClient
    for the actual POST/GET calls (only for its project-directory setup) --
    confirmed while writing this test: TestClient's own event-loop portal
    doesn't let a background asyncio.create_task's asyncio.to_thread(...)
    subprocess call make progress between separate synchronous client
    calls (it hangs indefinitely, reproduced with a minimal FastAPI+
    TestClient repro outside this codebase entirely -- a TestClient
    threading limitation, not a bug in _run_slurm_job). Same
    httpx2.AsyncClient/ASGITransport-on-one-asyncio.run() workaround
    test_abort_a_running_job already uses above for the same class of
    problem with a genuinely-concurrent background task."""
    bindir = tmp_path / "slurm_bin"
    bindir.mkdir()
    sbatch = bindir / "sbatch"
    sbatch.write_text("#!/usr/bin/env bash\necho \"424242\"\n")
    sbatch.chmod(sbatch.stat().st_mode | stat.S_IEXEC | stat.S_IXGRP | stat.S_IXOTH)
    monkeypatch.setenv("PATH", str(bindir) + os.pathsep + os.environ.get("PATH", ""))

    import job_runner as job_runner_module
    monkeypatch.setattr(job_runner_module, "SLURM_POLL_INTERVAL_S", 3600)  # never poll during this test

    async def go():
        transport = httpx2.ASGITransport(app=main.app)
        async with httpx2.AsyncClient(transport=transport, base_url="http://testserver") as ac:
            resp = await ac.post("/api/runs", json={
                "internal_name": "Import",
                "command": "echo hello",
                "subdir": "Import/job001",
                "slurm": {"account": "mygroup", "partition": "batch"},
            })
            run_id = resp.json()["run_id"]
            for _ in range(250):
                run = main.run_manager.runs.get(run_id)
                if run is not None and run.status in ("queued", "completed", "failed"):
                    break
                await asyncio.sleep(0.02)
            detail_resp = await ac.get(f"/api/runs/{run_id}")
            return resp, detail_resp.json()

    post_resp, detail = asyncio.run(go())
    assert post_resp.status_code == 200
    assert detail["status"] == "queued"
    assert detail["slurm_job_id"] == "424242"


# ---------------------------------------------------------------------------
# Job Recovery / Trash (issue #2)
# ---------------------------------------------------------------------------


def _run_a_job_to_completion(client):
    resp = client.post("/api/runs", json={
        "internal_name": "Import", "command": "echo hello", "subdir": "Import/job001",
    })
    run_id = resp.json()["run_id"]
    _wait_for_status(client, run_id, {"completed", "failed"})
    return run_id


def test_delete_then_list_trash_shows_the_entry(client):
    run_id = _run_a_job_to_completion(client)
    del_resp = client.delete(f"/api/runs/{run_id}", params={"remove_files": "true"})
    assert del_resp.status_code == 200
    assert del_resp.json()["message"] == "Moved to Trash"

    trash_resp = client.get("/api/trash")
    assert trash_resp.status_code == 200
    entries = trash_resp.json()["trash"]
    assert len(entries) == 1
    assert entries[0]["run_id"] == run_id


def test_restore_from_trash_via_http(client):
    run_id = _run_a_job_to_completion(client)
    client.delete(f"/api/runs/{run_id}", params={"remove_files": "true"})
    trash_id = client.get("/api/trash").json()["trash"][0]["trash_id"]

    restore_resp = client.post("/api/trash/restore", params={"trash_id": trash_id})
    assert restore_resp.status_code == 200
    assert restore_resp.json()["run_id"] == run_id

    # Back in the Command Center, and gone from Trash.
    assert client.get(f"/api/runs/{run_id}").status_code == 200
    assert client.get("/api/trash").json()["trash"] == []


def test_restore_unknown_trash_id_404s(client):
    resp = client.post("/api/trash/restore", params={"trash_id": "NoSuchType/job999"})
    assert resp.status_code == 404


def test_permanently_delete_one_trash_entry_via_http(client):
    run_id = _run_a_job_to_completion(client)
    client.delete(f"/api/runs/{run_id}", params={"remove_files": "true"})
    trash_id = client.get("/api/trash").json()["trash"][0]["trash_id"]

    del_resp = client.delete("/api/trash", params={"trash_id": trash_id})
    assert del_resp.status_code == 200
    assert client.get("/api/trash").json()["trash"] == []
    # Genuinely gone -- not just untracked, unlike a plain Delete.
    assert client.post("/api/trash/restore", params={"trash_id": trash_id}).status_code == 404


def test_empty_trash_via_http(client):
    # Both jobs are created BEFORE either is deleted -- job numbering
    # reuses a freed slot once its history entry is gone (confirmed via
    # JobRunManager._next_job_number, which derives the next number from
    # remaining history + on-disk directories, both of which stop
    # accounting for a trashed job the instant it's moved away), so
    # deleting job1 first would make job2 land back in the SAME job001
    # slot job1's own trashed copy already occupies.
    run_ids = [_run_a_job_to_completion(client) for _ in range(2)]
    for run_id in run_ids:
        del_resp = client.delete(f"/api/runs/{run_id}", params={"remove_files": "true"})
        assert del_resp.status_code == 200
    assert len(client.get("/api/trash").json()["trash"]) == 2

    del_resp = client.delete("/api/trash")
    assert del_resp.status_code == 200
    assert client.get("/api/trash").json()["trash"] == []


# ---------------------------------------------------------------------------
# /ws/terminal (issue #3, Terminal popup) -- the interactive shell socket.
# TestClient's websocket_connect() drives the real ASGI websocket handler
# in-process, same as every other test in this file drives the real HTTP
# routes -- no mocking of terminal_session.TerminalSession.
# ---------------------------------------------------------------------------

def test_terminal_websocket_echoes_shell_output(client):
    with client.websocket_connect("/ws/terminal") as ws:
        ws.send_json({"type": "input", "data": "echo hello-ws-terminal\n"})
        seen = ""
        for _ in range(50):  # generous bound: shell startup + echo round trip
            msg = ws.receive_json()
            if msg["type"] == "output":
                seen += msg["data"]
            if "hello-ws-terminal" in seen:
                break
        assert "hello-ws-terminal" in seen


def test_terminal_websocket_resize_does_not_break_the_session(client):
    with client.websocket_connect("/ws/terminal") as ws:
        ws.send_json({"type": "resize", "cols": 120, "rows": 40})
        ws.send_json({"type": "input", "data": "echo still-here\n"})
        seen = ""
        for _ in range(50):
            msg = ws.receive_json()
            if msg["type"] == "output":
                seen += msg["data"]
            if "still-here" in seen:
                break
        assert "still-here" in seen


def test_terminal_websocket_survives_a_null_data_input_message(client):
    # msg.get("data", "") only substitutes the default when the key is
    # ABSENT -- {"type": "input", "data": null} sails past that and used
    # to crash the handler with AttributeError on None.encode(), killing
    # the connection with an unhandled server-side exception instead of
    # just ignoring the malformed message.
    with client.websocket_connect("/ws/terminal") as ws:
        ws.send_json({"type": "input", "data": None})
        ws.send_json({"type": "input", "data": "echo still-alive-after-null\n"})
        seen = ""
        for _ in range(50):
            msg = ws.receive_json()
            if msg["type"] == "output":
                seen += msg["data"]
            if "still-alive-after-null" in seen:
                break
        assert "still-alive-after-null" in seen


def test_terminal_websocket_survives_an_out_of_range_resize(client):
    # struct.pack's "H" fields only hold 0..65535 -- a resize message with
    # a value outside that range used to raise struct.error inside
    # session.resize() (not an OSError, so not caught by its own guard),
    # crashing the handler instead of just being ignored.
    with client.websocket_connect("/ws/terminal") as ws:
        ws.send_json({"type": "resize", "cols": 999999, "rows": 1})
        ws.send_json({"type": "input", "data": "echo still-alive-after-bad-resize\n"})
        seen = ""
        for _ in range(50):
            msg = ws.receive_json()
            if msg["type"] == "output":
                seen += msg["data"]
            if "still-alive-after-bad-resize" in seen:
                break
        assert "still-alive-after-bad-resize" in seen


def test_terminal_websocket_refuses_connection_when_auth_enabled_without_session(client):
    import auth

    auth.set_password("hunter22-terminal-test")
    auth.enable()
    try:
        from starlette.websockets import WebSocketDisconnect

        with pytest.raises(WebSocketDisconnect):
            with client.websocket_connect("/ws/terminal"):
                pass
    finally:
        auth.disable()


# ---------------------------------------------------------------------------
# Manual Picking (Manualpick) -- just the issue #77 restart-reachability
# regression; full CRUD coverage of /api/manual-pick/* lives at the module
# level in test_manual_pick.py (list_spa_micrographs/save_spa_picks/etc.
# called directly, no HTTP layer).
# ---------------------------------------------------------------------------


def test_manual_pick_reachable_after_a_simulated_backend_restart(picker_client):
    """Issue #77: _manual_pick_job_dir used to call run_manager.get(run_id),
    which only checks self.runs (in-memory, this backend process only) --
    so a picking session started in an EARLIER backend session 404'd the
    instant the backend restarted, even though the job's own directory
    (holding its already-saved picks) is sitting right there in persisted
    history. Dropping the run from self.runs here (never touching
    run_history.json, which _persist already wrote when the run started)
    is exactly what a real restart does to this process's state."""
    fn_in, names = _seed_micrographs_project(main.run_manager.project_dir, n=1)
    resp = picker_client.post("/api/runs", json={
        "internal_name": "Manualpick",
        "field_values": {"fn_in": fn_in},
    })
    assert resp.status_code == 200, resp.text
    run_id = resp.json()["run_id"]
    deadline = time.monotonic() + 5.0
    last = None
    while time.monotonic() < deadline:
        last = picker_client.get(f"/api/runs/{run_id}").json()
        if last.get("status") in ("running", "failed") and last.get("stdout_lines"):
            break
        time.sleep(0.02)
    assert last["status"] == "running", last
    del main.run_manager.runs[run_id]

    load = picker_client.get(f"/api/manual-pick/{run_id}/spa/load", params={"mic_path": names[0]})
    assert load.status_code == 200, load.text
    assert load.json() == {"picks": []}


# ---------------------------------------------------------------------------
# Exclude Tilt Images (TomoExcludeTiltImages) -- HTTP-level coverage for the
# /api/exclude-tilts/* routes the reviewer popup actually calls. Module-level
# STAR-writing coverage lives in test_exclude_tilts.py; this only exercises
# the route wiring (run_id -> job dir/input resolution, status codes).
# ---------------------------------------------------------------------------


def _seed_tilt_series_project(project_dir):
    """A CtfFind-shaped global tilt-series-set star + one per-series star,
    the same minimal shape test_exclude_tilts.py's own `_project` fixture
    uses -- built by hand here (not shared) since this file has its own
    `client` fixture wiring a different project_dir per test."""
    ctf_dir = project_dir / "CtfFind" / "job002" / "tilt_series"
    ctf_dir.mkdir(parents=True)
    series_df = pd.DataFrame({
        "rlnMicrographMovieName": ["a.mrc", "b.mrc"],
        "rlnTomoNominalStageTiltAngle": [0.0, 3.0],
        "rlnMicrographName": ["MotionCorr/job001/a.mrc", "MotionCorr/job001/b.mrc"],
    })
    starfile.write({"TS_01": series_df}, ctf_dir / "TS_01.star", overwrite=True)
    global_df = pd.DataFrame({
        "rlnTomoName": ["TS_01"],
        "rlnTomoTiltSeriesStarFile": ["CtfFind/job002/tilt_series/TS_01.star"],
        "rlnVoltage": [300.0],
    })
    starfile.write({"global": global_df}, project_dir / "CtfFind" / "job002" / "tilt_series_ctf.star", overwrite=True)
    return "CtfFind/job002/tilt_series_ctf.star"


def _start_exclude_tilts_run(client):
    in_tiltseries = _seed_tilt_series_project(main.run_manager.project_dir)
    resp = client.post("/api/runs", json={
        "internal_name": "TomoExcludeTiltImages",
        "field_values": {"in_tiltseries": in_tiltseries},
    })
    assert resp.status_code == 200, resp.text
    run_id = resp.json()["run_id"]
    # "running" fires the instant the run's background task starts (see
    # job_runner.JobRunManager._run_custom) -- BEFORE run_exclude_tilt_
    # images has actually written its initial pass-through output.
    # stdout_lines only gets its summary line once that coroutine returns,
    # so waiting for both means the pass-through write has genuinely
    # finished before this helper hands back a run_id to save/list against
    # -- otherwise a save() issued too early can race the still-in-flight
    # pass-through write and be silently clobbered by it.
    deadline = time.monotonic() + 5.0
    last = None
    while time.monotonic() < deadline:
        last = client.get(f"/api/runs/{run_id}").json()
        if last.get("status") in ("running", "failed") and last.get("stdout_lines"):
            break
        time.sleep(0.02)
    assert last["status"] == "running", last
    return run_id


def test_exclude_tilts_series_and_images_list_the_passthrough_default(picker_client):
    run_id = _start_exclude_tilts_run(picker_client)

    series = picker_client.get(f"/api/exclude-tilts/{run_id}/series")
    assert series.status_code == 200
    assert series.json() == {"series": [{"name": "TS_01", "n_images": 2, "n_excluded": 0}]}

    images = picker_client.get(f"/api/exclude-tilts/{run_id}/images", params={"tomo_name": "TS_01"})
    assert images.status_code == 200
    body = images.json()["images"]
    assert [i["movie_name"] for i in body] == ["a.mrc", "b.mrc"]
    assert all(not i["excluded"] for i in body)


def test_exclude_tilts_save_then_series_reflects_the_exclusion(picker_client):
    run_id = _start_exclude_tilts_run(picker_client)

    saved = picker_client.post(f"/api/exclude-tilts/{run_id}/save", json={
        "tomo_name": "TS_01", "excluded_movie_names": ["a.mrc"],
    })
    assert saved.status_code == 200, saved.text
    assert saved.json()["n_excluded"] == 1

    series = picker_client.get(f"/api/exclude-tilts/{run_id}/series").json()["series"]
    assert series == [{"name": "TS_01", "n_images": 2, "n_excluded": 1}]

    images = picker_client.get(f"/api/exclude-tilts/{run_id}/images", params={"tomo_name": "TS_01"}).json()["images"]
    assert [i["movie_name"] for i in images if i["excluded"]] == ["a.mrc"]


def test_exclude_tilts_images_unknown_tomogram_is_400(picker_client):
    run_id = _start_exclude_tilts_run(picker_client)
    resp = picker_client.get(f"/api/exclude-tilts/{run_id}/images", params={"tomo_name": "NOPE"})
    assert resp.status_code == 400


def test_exclude_tilts_unknown_run_id_404s(client):
    resp = client.get("/api/exclude-tilts/no-such-run/series")
    assert resp.status_code == 404


def test_exclude_tilts_reachable_after_a_simulated_backend_restart(picker_client):
    """Issue #77: _exclude_tilts_job used to call run_manager.get(run_id),
    which only checks self.runs (in-memory, this backend process only) --
    so a review session started in an EARLIER backend session 404'd the
    instant the backend restarted, even though the job's own directory and
    in_tiltseries are sitting right there in persisted history. Dropping
    the run from self.runs here (never touching run_history.json, which
    _persist already wrote when the run started) is exactly what a real
    restart does to this process's state."""
    run_id = _start_exclude_tilts_run(picker_client)
    del main.run_manager.runs[run_id]

    series = picker_client.get(f"/api/exclude-tilts/{run_id}/series")
    assert series.status_code == 200, series.text
    assert series.json() == {"series": [{"name": "TS_01", "n_images": 2, "n_excluded": 0}]}


def test_exclude_tilts_done_button_completes_it_like_a_picker_job(picker_client):
    """TomoExcludeTiltImages is is_picker=True, so it shares Manualpick's
    Done/Continue lifecycle (see test_custom_jobs.py for the STAR-writing
    side) -- this just confirms the SAME /api/runs/{id}/resume gate that
    used to say "only Manualpick/TomoManualPick" now also accepts it."""
    run_id = _start_exclude_tilts_run(picker_client)
    done = picker_client.patch(f"/api/runs/{run_id}", json={"status": "completed"})
    assert done.status_code == 200
    assert done.json()["status"] == "completed"

    resumed = picker_client.post(f"/api/runs/{run_id}/resume")
    assert resumed.status_code == 200
    assert resumed.json()["status"] == "running"


# ---------------------------------------------------------------------------
# Select (interactive class selection) -- HTTP-level coverage for the
# /api/select/* routes the class-selector popup calls, plus the /api/runs
# dispatch condition that routes an interactive Select run there instead of
# building a subprocess command. Module-level STAR-writing coverage lives in
# test_select_interactive.py; this exercises route wiring and the POST
# /api/runs branch condition.
# ---------------------------------------------------------------------------


def _seed_class2d_project(project_dir, nc=3, n_particles=6):
    """A Class2D/job010 directory shaped like a real completed run (model +
    optimiser + data STAR + a class-average stack) -- same fixture shape as
    test_select_interactive.py's own `_write_class2d_source`, built by hand
    here for the same reason _seed_tilt_series_project above is: this file
    wires its own project_dir per test."""
    job = project_dir / "Class2D" / "job010"
    job.mkdir(parents=True)
    prefix = "run_it025"

    stack = np.random.rand(nc, 8, 8).astype(np.float32)
    with mrcfile.new(job / f"{prefix}_classes.mrcs", overwrite=True) as m:
        m.set_data(stack)
    refs = [f"{k + 1:06d}@{prefix}_classes.mrcs" for k in range(nc)]

    starfile.write({
        "model_general": {"rlnCurrentResolution": 0.1, "rlnNrClasses": nc, "rlnReferenceDimensionality": 2, "rlnPixelSize": 1.4},
        "model_classes": pd.DataFrame({
            "rlnReferenceImage": refs,
            "rlnClassDistribution": [1.0 / nc] * nc,
            "rlnEstimatedResolution": [10.0] * nc,
            "rlnAccuracyRotations": [3.0] * nc,
            "rlnAccuracyTranslationsAngst": [1.1] * nc,
        }),
    }, job / f"{prefix}_model.star", overwrite=True)
    starfile.write(
        {"optimiser_general": {"rlnModelStarFile": f"Class2D/job010/{prefix}_model.star"}},
        job / f"{prefix}_optimiser.star", overwrite=True,
    )
    class_numbers = [(i % nc) + 1 for i in range(n_particles)]
    starfile.write({
        "optics": pd.DataFrame({"rlnOpticsGroup": [1], "rlnOpticsGroupName": ["opticsGroup1"], "rlnVoltage": [300.0]}),
        "particles": pd.DataFrame({
            "rlnImageName": [f"{i + 1:06d}@Extract/job005/particles.mrcs" for i in range(n_particles)],
            "rlnClassNumber": class_numbers,
            "rlnOpticsGroup": [1] * n_particles,
        }),
    }, job / f"{prefix}_data.star", overwrite=True)
    return "Class2D/job010/run_it025_optimiser.star"


def _start_select_run(client, field_values):
    resp = client.post("/api/runs", json={
        "internal_name": "Select",
        "field_values": field_values,
    })
    assert resp.status_code == 200, resp.text
    run_id = resp.json()["run_id"]
    deadline = time.monotonic() + 5.0
    last = None
    while time.monotonic() < deadline:
        last = client.get(f"/api/runs/{run_id}").json()
        if last.get("status") in ("running", "failed") and last.get("stdout_lines"):
            break
        time.sleep(0.02)
    assert last["status"] == "running", last
    return run_id


def _start_select_interactive_run(client, fn_model):
    return _start_select_run(client, {"fn_model": fn_model})


def _seed_micrographs_project(project_dir, n=4):
    ctf_dir = project_dir / "CtfFind" / "job002"
    ctf_dir.mkdir(parents=True)
    names = []
    for i in range(n):
        rel = f"MotionCorr/job001/mic_{i:03d}.mrc"
        p = project_dir / rel
        p.parent.mkdir(parents=True, exist_ok=True)
        with mrcfile.new(p, overwrite=True) as m:
            m.set_data(np.random.rand(8, 8).astype(np.float32))
        names.append(rel)
    starfile.write({
        "optics": pd.DataFrame({"rlnOpticsGroup": [1], "rlnOpticsGroupName": ["opticsGroup1"], "rlnVoltage": [300.0]}),
        "micrographs": pd.DataFrame({"rlnMicrographName": names}),
    }, ctf_dir / "micrographs_ctf.star", overwrite=True)
    return "CtfFind/job002/micrographs_ctf.star", names


def test_select_run_with_no_mode_flags_routes_to_the_interactive_picker(picker_client):
    """The core dispatch condition (main.py's job_catalog.select_is_
    interactive check): a Select run with no do_select_values/do_discard/
    etc. and an fn_model becomes a custom (in-process) job, not a
    subprocess -- confirmed via the command string prefix start_custom_job
    sets (job_runner.JobRun.is_custom_job)."""
    fn_model = _seed_class2d_project(main.run_manager.project_dir)
    run_id = _start_select_interactive_run(picker_client, fn_model)
    run = picker_client.get(f"/api/runs/{run_id}").json()
    assert run["command"].startswith("<in-process:")


def test_select_classes_lists_the_source_jobs_classes(picker_client):
    fn_model = _seed_class2d_project(main.run_manager.project_dir, nc=3, n_particles=6)
    run_id = _start_select_interactive_run(picker_client, fn_model)

    resp = picker_client.get(f"/api/select/{run_id}/classes")
    assert resp.status_code == 200
    body = resp.json()
    assert body["mode"] == "classes"
    assert body["class_averages_will_be_written"] is True
    assert [c["class_number"] for c in body["classes"]] == [1, 2, 3]
    assert sum(c["nr_particles"] for c in body["classes"]) == 6


def test_select_thumbnail_returns_a_png(picker_client):
    fn_model = _seed_class2d_project(main.run_manager.project_dir)
    run_id = _start_select_interactive_run(picker_client, fn_model)
    classes = picker_client.get(f"/api/select/{run_id}/classes").json()["classes"]

    resp = picker_client.get(f"/api/select/{run_id}/thumbnail", params={"reference": classes[0]["reference"]})
    assert resp.status_code == 200
    assert resp.headers["content-type"] == "image/png"
    assert resp.content[:8] == b"\x89PNG\r\n\x1a\n"


def test_select_save_writes_particles_and_class_averages(picker_client):
    fn_model = _seed_class2d_project(main.run_manager.project_dir, nc=3, n_particles=6)
    run_id = _start_select_interactive_run(picker_client, fn_model)

    saved = picker_client.post(f"/api/select/{run_id}/save", json={"selected": [1, 2]})
    assert saved.status_code == 200, saved.text
    body = saved.json()
    assert body["n_classes_selected"] == 2
    assert body["class_averages_written"] is True

    run = picker_client.get(f"/api/runs/{run_id}").json()
    job_dir = Path(run["cwd"])
    assert (job_dir / "particles.star").is_file()
    assert (job_dir / "class_averages.star").is_file()


def test_select_classes_unknown_run_id_404s(client):
    resp = client.get("/api/select/no-such-run/classes")
    assert resp.status_code == 404


def test_select_classes_reachable_after_a_simulated_backend_restart(picker_client):
    """Issue #77 -- same fix as exclude-tilts' own restart test above,
    for _select_job. Dropping the run from self.runs (never touching
    run_history.json) is exactly what a real backend restart does to this
    process's state."""
    fn_model = _seed_class2d_project(main.run_manager.project_dir, nc=3, n_particles=6)
    run_id = _start_select_run(picker_client, {"fn_model": fn_model})
    del main.run_manager.runs[run_id]

    resp = picker_client.get(f"/api/select/{run_id}/classes")
    assert resp.status_code == 200, resp.text
    assert resp.json()["mode"] == "classes"


def test_select_classes_missing_fn_model_is_400(picker_client):
    """A run with no fn_model recorded -- shouldn't happen via the normal
    Select Run flow (run_select_interactive requires it), but the endpoint
    should still fail cleanly rather than KeyError. Reuses an
    ExcludeTiltImages run (also a stays_running custom job, so the
    picker_client fixture is needed the same way) purely because it's an
    existing run whose field_values genuinely have no fn_model key."""
    run_id = _start_exclude_tilts_run(picker_client)
    resp = picker_client.get(f"/api/select/{run_id}/classes")
    assert resp.status_code == 400


def test_select_micrographs_mode_full_round_trip(picker_client):
    """#65: fn_mic routes through the SAME endpoints as the classes case,
    with mode="micrographs" and a flat "items" list instead of "classes"."""
    fn_mic, names = _seed_micrographs_project(main.run_manager.project_dir, n=4)
    run_id = _start_select_run(picker_client, {"fn_mic": fn_mic})

    listed = picker_client.get(f"/api/select/{run_id}/classes")
    assert listed.status_code == 200
    body = listed.json()
    assert body["mode"] == "micrographs"
    assert [it["reference"] for it in body["items"]] == names

    thumb = picker_client.get(f"/api/select/{run_id}/thumbnail", params={"reference": names[0]})
    assert thumb.status_code == 200
    assert thumb.content[:8] == b"\x89PNG\r\n\x1a\n"

    saved = picker_client.post(f"/api/select/{run_id}/save", json={"selected": [0, 2]})
    assert saved.status_code == 200, saved.text
    assert saved.json()["n_written"] == 2

    run = picker_client.get(f"/api/runs/{run_id}").json()
    assert (Path(run["cwd"]) / "micrographs.star").is_file()


def test_select_save_with_do_regroup_writes_group_names(picker_client):
    """#67: do_regroup/nr_groups are read from the run's own recorded
    field_values, no new request-body field needed."""
    fn_model = _seed_class2d_project(main.run_manager.project_dir, nc=1, n_particles=30)
    project_dir = main.run_manager.project_dir
    model_path = project_dir / "Class2D/job010/run_it025_model.star"
    blocks = starfile.read(model_path, always_dict=True)
    blocks["model_groups"] = pd.DataFrame({
        "rlnGroupNumber": list(range(1, 10)),
        "rlnGroupName": [f"group_{i}" for i in range(1, 10)],
        "rlnGroupNrParticles": [0] * 9,
        "rlnGroupScaleCorrection": [float(9 - i) for i in range(9)],
    })
    starfile.write(blocks, model_path, overwrite=True)
    data_path = project_dir / "Class2D/job010/run_it025_data.star"
    data_blocks = starfile.read(data_path, always_dict=True)
    data_blocks["particles"]["rlnGroupNumber"] = [(i % 9) + 1 for i in range(30)]
    starfile.write(data_blocks, data_path, overwrite=True)

    run_id = _start_select_run(picker_client, {"fn_model": fn_model, "do_regroup": True, "nr_groups": 3})
    saved = picker_client.post(f"/api/select/{run_id}/save", json={"selected": [1]})
    assert saved.status_code == 200, saved.text

    run = picker_client.get(f"/api/runs/{run_id}").json()
    written = starfile.read(Path(run["cwd"]) / "particles.star", always_dict=True)["particles"]
    assert "rlnGroupNumber" not in written.columns
    assert written["rlnGroupName"].notna().all()


# ---------------------------------------------------------------------------
# Job drafts (issue #73) -- save a job's inputs without running it, and come
# back to them later. Pure CRUD over project_manager.load_drafts/save_drafts;
# no job_runner/run_manager involvement at all, so the plain `client`
# fixture is enough (no fire-and-forget async task to keep alive).
# ---------------------------------------------------------------------------

def test_save_and_list_drafts(client):
    resp = client.post("/api/drafts", json={
        "internal_name": "Import", "display_name": "Import", "field_values": {"fn_in": "foo.star"},
    })
    assert resp.status_code == 200, resp.text
    draft = resp.json()
    assert draft["internal_name"] == "Import"
    assert draft["field_values"] == {"fn_in": "foo.star"}
    assert draft["draft_id"]
    assert draft["saved_at"]

    listed = client.get("/api/drafts")
    assert listed.status_code == 200
    assert listed.json() == [draft]


def test_save_draft_defaults_display_name_to_internal_name(client):
    resp = client.post("/api/drafts", json={"internal_name": "Import", "field_values": {}})
    assert resp.json()["display_name"] == "Import"


def test_update_draft_overwrites_field_values_in_place(client):
    created = client.post("/api/drafts", json={
        "internal_name": "Import", "field_values": {"fn_in": "foo.star"},
    }).json()

    updated = client.put(f"/api/drafts/{created['draft_id']}", json={"field_values": {"fn_in": "bar.star"}})
    assert updated.status_code == 200, updated.text
    assert updated.json()["field_values"] == {"fn_in": "bar.star"}
    assert updated.json()["draft_id"] == created["draft_id"]

    listed = client.get("/api/drafts").json()
    assert len(listed) == 1
    assert listed[0]["field_values"] == {"fn_in": "bar.star"}


def test_update_unknown_draft_id_404s(client):
    resp = client.put("/api/drafts/nonexistent", json={"field_values": {}})
    assert resp.status_code == 404


def test_delete_draft_removes_it(client):
    created = client.post("/api/drafts", json={"internal_name": "Import", "field_values": {}}).json()
    deleted = client.delete(f"/api/drafts/{created['draft_id']}")
    assert deleted.status_code == 200, deleted.text
    assert client.get("/api/drafts").json() == []


def test_delete_unknown_draft_id_404s(client):
    resp = client.delete("/api/drafts/nonexistent")
    assert resp.status_code == 404


def test_drafts_are_scoped_to_their_own_project(client, tmp_path):
    client.post("/api/drafts", json={"internal_name": "Import", "field_values": {}})
    assert len(client.get("/api/drafts").json()) == 1

    other_project = tmp_path / "other_project"
    project_manager.init_new_project(other_project)
    main.run_manager.set_project_dir(other_project)
    assert client.get("/api/drafts").json() == []


# ---------------------------------------------------------------------------
# Waiting for other jobs (issue #78) and live Command Center events (#79)
# ---------------------------------------------------------------------------


def _wait_for_status(client, run_id, wanted, timeout=8.0):
    deadline = time.monotonic() + timeout
    run = {}
    while time.monotonic() < deadline:
        run = client.get(f"/api/runs/{run_id}").json()
        if run["status"] in wanted:
            return run
        time.sleep(0.05)
    return run


def _post_import(client, command, **extra):
    return client.post("/api/runs", json={
        "internal_name": "Import", "command": command, "subdir": "Import/job001", **extra})


def test_wait_for_is_rejected_for_in_app_custom_jobs(client):
    resp = client.post("/api/runs", json={
        "internal_name": "DeepETPickerImport", "field_values": {}, "wait_for": ["abc"]})
    assert resp.status_code == 400 and "can wait" in resp.json()["detail"]


def test_bad_wait_mode_is_a_400(client):
    resp = _post_import(client, "true", wait_for=["abc"], wait_mode="whenever")
    assert resp.status_code == 400


def test_waiting_on_an_unknown_job_is_a_409_and_creates_nothing(client):
    resp = _post_import(client, "true", wait_for=["nope"])
    assert resp.status_code == 409 and "no such job" in resp.json()["detail"]
    assert client.get("/api/runs").json() == []


def test_job_waits_then_runs_over_http(picker_client):
    first = _post_import(picker_client, "sleep 0.6").json()
    second = _post_import(picker_client, "echo second", wait_for=[first["run_id"]])
    assert second.status_code == 200, second.text
    body = second.json()
    assert body["status"] == "queued" and body["waiting"] is True and body["wait_for"] == [first["run_id"]]
    done = _wait_for_status(picker_client, body["run_id"], ("completed", "failed", "aborted"), timeout=15)
    assert done["status"] == "completed", done
    assert _wait_for_status(picker_client, first["run_id"], ("completed",))["status"] == "completed"


def test_events_websocket_pushes_job_changes(picker_client):
    with picker_client.websocket_connect("/ws/events") as ws:
        assert ws.receive_json()["type"] == "hello"
        run = _post_import(picker_client, "true").json()
        seen = []
        for _ in range(30):
            msg = ws.receive_json()
            if msg["run_id"] == run["run_id"]:
                seen.append(msg["status"])
            if "completed" in seen:
                break
        assert msg["type"] == "runs_changed" and "completed" in seen


def test_events_websocket_refuses_connection_when_auth_enabled_without_session(client):
    import auth

    auth.set_password("hunter22-events-test")
    auth.enable()
    try:
        from starlette.websockets import WebSocketDisconnect

        with pytest.raises(WebSocketDisconnect):
            with client.websocket_connect("/ws/events"):
                pass
    finally:
        auth.disable()


def test_draft_endpoint_returns_notes_for_dropped_motioncor3_options(client):
    values = client.get("/api/jobs/TomoMotioncorr").json()["default_values"]
    values.update({"do_own_motioncor": False, "fn_motioncor2_exe": "/opt/MotionCor3/MotionCor3",
                   "do_float16": True, "do_save_ps": True, "input_star_mics": "x.star"})
    resp = client.post("/api/jobs/TomoMotioncorr/draft", json={"field_values": values})
    assert resp.status_code == 200, resp.text
    body = resp.json()
    assert "--use_motioncor2" in body["draft_command"] and "--float16" not in body["draft_command"]
    assert len(body["notes"]) == 2

    values["do_own_motioncor"] = True
    assert client.post("/api/jobs/TomoMotioncorr/draft", json={"field_values": values}).json()["notes"] == []


# ---------------------------------------------------------------------------
# Live output / errors for a run the backend is NOT holding in memory (one
# started before a restart). The socket used to answer a bare "Unknown run_id",
# which the popup printed into the Alerts tab and live output of every
# reopened job.
# ---------------------------------------------------------------------------


def _saved_run(project, job_number=7, status="completed", pid=None, out="", err=""):
    job_dir = project / "Train" / f"job{job_number:03d}"
    job_dir.mkdir(parents=True, exist_ok=True)
    (job_dir / "run.out").write_text(out)
    (job_dir / "run.err").write_text(err)
    project_manager.save_history(project, [{
        "run_id": f"saved{job_number}", "internal_name": "Import", "display_name": "Import",
        "command": "x", "status": status, "exit_code": 0 if status == "completed" else None,
        "job_number": job_number, "job_name": f"job{job_number:03d}", "cwd": str(job_dir),
        "project_dir": str(project), "pid": pid, "started_at": 1.0,
    }])
    return job_dir


def _drain(ws, limit=200):
    msgs = []
    for _ in range(limit):
        try:
            msgs.append(ws.receive_json())
        except Exception:  # noqa: BLE001 - socket closed by the server
            break
    return msgs


def test_a_finished_run_from_before_a_restart_replays_its_saved_output(client):
    project = main.run_manager.project_dir
    _saved_run(project, out="epoch 1\nepoch 2\n", err="warning: something\n")
    with client.websocket_connect("/ws/runs/saved7") as ws:
        msgs = _drain(ws)
    assert [m["line"] for m in msgs if m["type"] == "stdout"] == ["epoch 1", "epoch 2"]
    assert [m["line"] for m in msgs if m["type"] == "stderr"] == ["warning: something"]
    assert msgs[-1] == {"type": "status", "status": "completed", "exit_code": 0}
    assert not any(m["type"] == "error" for m in msgs)       # no more "Unknown run_id"


def test_a_truly_unknown_run_id_still_reports_it(client):
    with client.websocket_connect("/ws/runs/doesnotexist") as ws:
        assert ws.receive_json() == {"type": "error", "line": "Unknown run_id"}


def test_a_long_saved_log_is_cut_to_its_tail_with_a_note(client):
    project = main.run_manager.project_dir
    _saved_run(project, out="".join(f"line {i}\n" for i in range(2500)))
    with client.websocket_connect("/ws/runs/saved7") as ws:
        out = [m["line"] for m in _drain(ws, limit=5000) if m["type"] == "stdout"]
    assert out[0].startswith("[RELION-US] Earlier output left out")
    assert out[-1] == "line 2499" and len(out) == 1001


def test_get_run_for_a_run_from_before_a_restart_returns_its_record_and_output(client):
    project = main.run_manager.project_dir
    _saved_run(project, out="hello\n", err="oops\n")
    body = client.get("/api/runs/saved7").json()
    assert body["run_id"] == "saved7" and body["stdout_lines"] == ["hello"] and body["stderr_lines"] == ["oops"]
    assert client.get("/api/runs/nope").status_code == 404


def test_a_still_running_job_is_followed_after_a_restart(client, monkeypatch):
    import subprocess

    monkeypatch.setattr(main, "FOLLOW_SAVED_POLL_S", 0.1)
    project = main.run_manager.project_dir
    # a process whose command line carries the job's own directory, as a real job's does
    proc = subprocess.Popen([sys.executable, "-c", "import time; time.sleep(60)", "Train/job007/"])
    try:
        job_dir = _saved_run(project, status="running", pid=proc.pid, out="first\n")
        with client.websocket_connect("/ws/runs/saved7") as ws:
            first = []
            while not any(m["type"] == "stdout" and "not tracked live" in m["line"] for m in first):
                first.append(ws.receive_json())
            assert [m["line"] for m in first if m["type"] == "stdout"][0] == "first"
            assert {"type": "status", "status": "running", "exit_code": None} in first
            with open(job_dir / "run.out", "a") as f:
                f.write("second\n")
            with open(job_dir / "run.err", "a") as f:
                f.write("late error\n")
            got = {ws.receive_json()["line"], ws.receive_json()["line"]}
            assert got == {"second", "late error"}
            proc.kill()
            proc.wait()
            ended = ws.receive_json()
            assert ended["type"] == "stdout" and "process has ended" in ended["line"]
    finally:
        proc.kill()


def test_a_running_entry_whose_process_is_gone_says_so_instead_of_following(client):
    project = main.run_manager.project_dir
    _saved_run(project, status="running", pid=2_000_000_000, out="last words\n")
    with client.websocket_connect("/ws/runs/saved7") as ws:
        msgs = _drain(ws)
    lines = [m["line"] for m in msgs if m["type"] == "stdout"]
    assert lines[0] == "last words" and "no longer running" in lines[-1]


def test_a_redrawn_bar_in_a_followed_log_is_sent_as_a_replacement(client, monkeypatch):
    """After a restart the popup follows run.err; a progress bar redrawn in
    the file reaches it as ONE line plus replacements, not a line per redraw."""
    import subprocess

    monkeypatch.setattr(main, "FOLLOW_SAVED_POLL_S", 0.1)
    project = main.run_manager.project_dir
    proc = subprocess.Popen([sys.executable, "-c", "import time; time.sleep(60)", "Train/job007/"])
    try:
        job_dir = _saved_run(project, status="running", pid=proc.pid, err="INFO begin\nEpoch 1: 1%\r")
        with client.websocket_connect("/ws/runs/saved7") as ws:
            first = []
            while not any(m["type"] == "stdout" and "not tracked live" in m["line"] for m in first):
                first.append(ws.receive_json())
            assert [m["line"] for m in first if m["type"] == "stderr"] == ["INFO begin", "Epoch 1: 1%"]
            with open(job_dir / "run.err", "ab") as f:
                f.write(b"Epoch 1: 2%\rEpoch 1: 3%\r")
            assert ws.receive_json() == {"type": "stderr", "line": "Epoch 1: 3%", "replace": True}
            with open(job_dir / "run.err", "ab") as f:
                f.write(b"Epoch 1: 100%\nINFO done\n")
            assert ws.receive_json() == {"type": "stderr", "line": "Epoch 1: 100%", "replace": True}
            assert ws.receive_json() == {"type": "stderr", "line": "INFO done"}
    finally:
        proc.kill()


# ---------------------------------------------------------------------------
# A page showing one project must not change another (the server has a single
# active project and falls back to its default one when it restarts)
# ---------------------------------------------------------------------------


def _project_header(path):
    import urllib.parse
    return {main.PROJECT_HEADER: urllib.parse.quote(str(path))}


def test_a_change_from_a_page_showing_another_project_is_refused(client):
    active = main.run_manager.project_dir

    resp = client.post("/api/project/pipeline-sync", json={"enabled": True},
                       headers=_project_header("/somewhere/else"))

    assert resp.status_code == 409
    body = resp.json()
    assert body["code"] == "project_mismatch"
    assert body["active_project"] == str(active)


def test_a_job_start_from_a_page_showing_another_project_is_refused_and_runs_nothing(client):
    resp = client.post("/api/runs", json={"internal_name": "Import", "command": "echo hi", "field_values": {}},
                       headers=_project_header("/somewhere/else"))

    assert resp.status_code == 409
    assert main.run_manager.list_runs() == []


def test_a_change_from_a_page_showing_the_active_project_goes_through(client):
    resp = client.post("/api/project/pipeline-sync", json={"enabled": False},
                       headers=_project_header(main.run_manager.project_dir))

    assert resp.status_code != 409


def test_calls_without_the_header_and_reads_are_never_refused(client):
    assert client.get("/api/project", headers=_project_header("/somewhere/else")).status_code == 200
    assert client.post("/api/project/pipeline-sync", json={"enabled": False}).status_code != 409


def test_choosing_a_project_is_allowed_from_a_page_showing_another_one(client, tmp_path):
    target = tmp_path / "other"
    resp = client.post("/api/project/init", json={"path": str(target)},
                       headers=_project_header("/somewhere/else"))

    assert resp.status_code == 200 and resp.json()["ok"] is True
