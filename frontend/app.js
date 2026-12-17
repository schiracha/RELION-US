// app.js — RELION-US frontend. Vanilla JS, no build step.
// Each job opened from the sidebar (or reopened from the Command Center)
// becomes an independent WinBox popup — draggable, resizable, minimizable,
// nearly window-filling with rounded corners — mounted with a form built
// from the job definition the backend serves. See style.css for the popup's
// internal layout (standard fields on top, tabs, editable command box, live
// output at the bottom). Multiple job popups can be open at once -- each
// manages its own websocket/progress polling independently, so they can be
// minimized or dragged side by side to compare or copy parameters between
// jobs (see issue #74).


// Every change this page makes names the project the page is showing; the
// server refuses it when it is working in a different one (it has a single
// active project and falls back to its default on restart), rather than
// running a job somewhere the user is not looking. See project_guard in main.py.
let shownProjectPath = null;

async function api(path, opts) {
  const method = ((opts && opts.method) || "GET").toUpperCase();
  if (shownProjectPath && method !== "GET") {
    opts = { ...opts, headers: { ...(opts && opts.headers), "X-RELION-US-Project": encodeURIComponent(shownProjectPath) } };
  }
  const res = await fetch(path, opts);
  if (!res.ok) {
    const text = await res.text().catch(() => res.statusText);
    if (res.status === 409) {
      let body = null;
      try { body = JSON.parse(text); } catch (e) { /* not JSON */ }
      if (body && body.code === "project_mismatch") {
        shownProjectPath = body.active_project;
        refreshProjectLabel();
        refreshCommandCenter();
        throw new Error(`${body.detail} The page now shows ${body.active_project}; check it and try again.`);
      }
    }
    throw new Error(`${res.status} ${res.statusText}: ${text}`);
  }
  return res.json();
}

function escapeHtml(s) {
  return String(s).replace(/[&<>"']/g, (c) => ({
    "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;",
  }[c]));
}

function formatBytes(n) {
  if (n === undefined || n === null) return "";
  if (n < 1024) return `${n} B`;
  const units = ["KB", "MB", "GB", "TB"];
  let v = n / 1024;
  let i = 0;
  while (v >= 1024 && i < units.length - 1) { v /= 1024; i += 1; }
  return `${v.toFixed(1)} ${units[i]}`;
}

// estimated: true when this came from project_manager.estimate_job_timestamps
// (file mtimes) rather than being recorded by RELION-US itself -- RELION's
// own pipeline file records no timing at all, and a file's mtime reflects
// when it was last touched, which can be long after (or entirely unrelated
// to) when the job actually ran if the project was ever copied/migrated.
// Marked with "~" and a tooltip so it never reads as a recorded fact.
function formatTimestamp(t, estimated) {
  if (!t) return "—";
  const text = new Date(t * 1000).toLocaleString();
  if (!estimated) return escapeHtml(text);
  return `<span class="ts-estimated" title="Estimated from file timestamps, not recorded by RELION or RELION-US — may be off, especially if this project's files were copied from elsewhere after the job ran.">~ ${escapeHtml(text)}</span>`;
}

function formatDuration(startedAt, endedAt, estimated) {
  if (!startedAt) return "—";
  const end = endedAt || Date.now() / 1000;
  const secs = Math.max(0, Math.round(end - startedAt));
  let text;
  if (secs < 60) text = `${secs}s`;
  else {
    const mins = Math.floor(secs / 60);
    const remSecs = secs % 60;
    if (mins < 60) text = `${mins}m ${remSecs}s`;
    else {
      const hrs = Math.floor(mins / 60);
      const remMins = mins % 60;
      text = `${hrs}h ${remMins}m`;
    }
  }
  // Inherits the same uncertainty as the timestamps it's computed from --
  // see formatTimestamp's estimated handling.
  return estimated ? `<span class="ts-estimated" title="Computed from estimated timestamps — may be off.">~ ${text}</span>` : text;
}

// --- Lightweight custom confirm/prompt/error dialogs -----------------------
// Never the browser's native confirm()/prompt()/alert(): those are modal at
// the OS level and block the whole page, including anything driving it
// programmatically (e.g. Playwright). These build a throwaway overlay,
// resolve a promise, and remove themselves.

function statusLineClass(status) {
  if (status === "completed") return "status-line ok";
  if (status === "failed" || status === "aborted") return "status-line failed";
  return "status-line";
}

function errorDialog(message) {
  return confirmDialog(message, { confirmLabel: "OK", danger: false });
}

function confirmDialog(message, { confirmLabel = "OK", danger = false } = {}) {
  return new Promise((resolve) => {
    const overlay = document.createElement("div");
    overlay.className = "mini-dialog-overlay";
    overlay.innerHTML = `
      <div class="mini-dialog">
        <p></p>
        <div class="mini-dialog-actions">
          <button class="btn" data-role="cancel">Cancel</button>
          <button class="btn ${danger ? "danger" : "primary"}" data-role="confirm"></button>
        </div>
      </div>`;
    overlay.querySelector("p").textContent = message;
    overlay.querySelector('[data-role="confirm"]').textContent = confirmLabel;
    function done(result) {
      overlay.remove();
      resolve(result);
    }
    overlay.querySelector('[data-role="cancel"]').addEventListener("click", () => done(false));
    overlay.querySelector('[data-role="confirm"]').addEventListener("click", () => done(true));
    document.body.appendChild(overlay);
  });
}

function promptDialog(message, defaultValue = "") {
  return new Promise((resolve) => {
    const overlay = document.createElement("div");
    overlay.className = "mini-dialog-overlay";
    overlay.innerHTML = `
      <div class="mini-dialog">
        <p></p>
        <input type="text" data-role="value" />
        <div class="mini-dialog-actions">
          <button class="btn" data-role="cancel">Cancel</button>
          <button class="btn primary" data-role="confirm">OK</button>
        </div>
      </div>`;
    overlay.querySelector("p").textContent = message;
    const input = overlay.querySelector('[data-role="value"]');
    input.value = defaultValue;
    function done(result) {
      overlay.remove();
      resolve(result);
    }
    overlay.querySelector('[data-role="cancel"]').addEventListener("click", () => done(null));
    overlay.querySelector('[data-role="confirm"]').addEventListener("click", () => done(input.value));
    input.addEventListener("keydown", (e) => {
      if (e.key === "Enter") done(input.value);
      if (e.key === "Escape") done(null);
    });
    document.body.appendChild(overlay);
    input.focus();
    input.select();
  });
}

// --- Sidebar -------------------------------------------------------------

// Which category headers are collapsed, persisted the same way
// PIPELINE_STORAGE_KEY is below — a UI preference, not job data, so it
// survives reloads but never affects which jobs exist or are reachable.
const CATEGORY_COLLAPSE_STORAGE_KEY = "relion_us_collapsed_categories";
let collapsedCategories = new Set();
try {
  const saved = JSON.parse(localStorage.getItem(CATEGORY_COLLAPSE_STORAGE_KEY) || "[]");
  if (Array.isArray(saved)) collapsedCategories = new Set(saved);
} catch (e) {
  // Storage unavailable or corrupt — just start with nothing collapsed.
}

function persistCollapsedCategories() {
  try {
    localStorage.setItem(CATEGORY_COLLAPSE_STORAGE_KEY, JSON.stringify(Array.from(collapsedCategories)));
  } catch (e) {
    // Non-fatal — collapse state just won't be remembered across reloads.
  }
}

async function loadCatalog() {
  const data = await api("/api/catalog");
  const container = document.getElementById("jobCategories");
  container.innerHTML = "";

  for (const category of data.categories) {
    const jobsInCategory = data.jobs.filter((j) => j.category === category);
    if (jobsInCategory.length === 0) continue;

    const block = document.createElement("div");
    block.className = "category-block";
    block.dataset.category = category;
    if (collapsedCategories.has(category)) block.classList.add("collapsed");

    const title = document.createElement("button");
    title.type = "button";
    title.className = "category-title";
    title.setAttribute("aria-expanded", String(!collapsedCategories.has(category)));
    title.innerHTML = `<span class="category-chevron">▾</span><span class="category-name"></span>`;
    title.querySelector(".category-name").textContent = category;
    title.addEventListener("click", () => {
      const isCollapsed = block.classList.toggle("collapsed");
      title.setAttribute("aria-expanded", String(!isCollapsed));
      if (isCollapsed) collapsedCategories.add(category);
      else collapsedCategories.delete(category);
      persistCollapsedCategories();
    });
    block.appendChild(title);

    // A separate wrapper (not just individual .job-item elements) so
    // collapsing a category is one display:none on this one element,
    // independent of the per-item inline `style.display` applyJobFilters()
    // below sets for search/pipeline matching — the two mechanisms would
    // otherwise fight over the same property on the same elements.
    const jobsWrap = document.createElement("div");
    jobsWrap.className = "category-jobs";

    for (const job of jobsInCategory) {
      const item = document.createElement("div");
      item.className = "job-item" + (job.is_custom ? " custom" : "");
      item.dataset.search = (job.display_name + " " + job.description).toLowerCase();
      // 'spa' | 'tomo' | 'shared' — see backend/job_catalog.py's
      // pipeline_type() for how this is assigned. Used by applyJobFilters()
      // below for the SPA/Tomo/All toggle; never affects clickability.
      item.dataset.pipeline = job.pipeline_type || "shared";
      item.innerHTML = `<span class="job-name">${escapeHtml(job.display_name)}</span>
                         <span class="job-desc">${escapeHtml(job.description)}</span>`;
      item.addEventListener("click", () => openJobPopup(job.internal_name, job.display_name));
      jobsWrap.appendChild(item);
    }
    block.appendChild(jobsWrap);
    container.appendChild(block);
  }

  applyJobFilters();
}

// --- SPA / Tomo / All toggle ----------------------------------------------
// Pure display filter — it never restricts which jobs can be opened. Every
// job stays one search away no matter what's selected: a non-empty search
// bypasses the pipeline filter entirely (see matchesPipeline below), so
// there's always a way to reach every job type, exactly as requested.

const PIPELINE_STORAGE_KEY = "relion_us_pipeline_filter";
let pipelineFilter = "all";
try {
  const saved = localStorage.getItem(PIPELINE_STORAGE_KEY);
  if (saved === "all" || saved === "spa" || saved === "tomo") pipelineFilter = saved;
} catch (e) {
  // Storage unavailable (private browsing, locked-down profile, etc.) —
  // just fall back to "all" for this session, nothing to recover from.
}

function applyJobFilters() {
  const q = document.getElementById("jobSearch").value.trim().toLowerCase();
  document.querySelectorAll(".job-item").forEach((item) => {
    const matchesSearch = !q || item.dataset.search.includes(q);
    const matchesPipeline =
      !!q || // a search in progress always searches the full catalog
      pipelineFilter === "all" ||
      item.dataset.pipeline === "shared" ||
      item.dataset.pipeline === pipelineFilter;
    item.style.display = matchesSearch && matchesPipeline ? "" : "none";
  });
  document.querySelectorAll(".category-block").forEach((block) => {
    const anyVisible = Array.from(block.querySelectorAll(".job-item")).some(
      (i) => i.style.display !== "none"
    );
    block.style.display = anyVisible ? "" : "none";
  });
  // A search in progress bypasses a collapsed category too, same as it
  // already bypasses the SPA/Tomo pipeline filter above — collapsing a
  // category hides jobs you're not looking for right now, not ones you're
  // actively searching for. #jobCategories.searching's CSS override (not
  // touching collapsedCategories/localStorage) means this is purely visual
  // and reverts the instant the search box is cleared.
  document.getElementById("jobCategories").classList.toggle("searching", !!q);
}

function setPipelineFilter(value, { persist = true } = {}) {
  // persist=false is used for the project's auto-detected pipeline hint --
  // a convenience, not a preference, so it must never overwrite the user's
  // own deliberate choice in localStorage (they share the same key).
  pipelineFilter = value;
  if (persist) {
    try {
      localStorage.setItem(PIPELINE_STORAGE_KEY, value);
    } catch (e) {
      // Non-fatal — the toggle just won't be remembered across reloads.
    }
  }
  document.querySelectorAll(".pipeline-toggle-btn").forEach((btn) => {
    btn.classList.toggle("active", btn.dataset.pipeline === value);
  });
  applyJobFilters();
}

document.querySelectorAll(".pipeline-toggle-btn").forEach((btn) => {
  btn.addEventListener("click", () => setPipelineFilter(btn.dataset.pipeline));
});
setPipelineFilter(pipelineFilter); // reflect initial/restored state on the buttons

document.getElementById("jobSearch").addEventListener("input", applyJobFilters);

// --- Topbar controls -------------------------------------------------------

document.getElementById("toggleSidebarBtn").addEventListener("click", () => {
  document.getElementById("sidebar").classList.toggle("hidden");
  // Belt-and-suspenders alongside the ResizeObserver in ensureNetworkResizeObserver():
  // that observer covers this already (the network canvas resizes as the
  // sidebar's own CSS transition plays out), but re-rendering right away too
  // means the boxes and lines never visibly disagree, even for a frame.
  if (ccView === "network") renderNetwork();
});

// Password protection (backend/auth.py) is opt-in and managed from the
// terminal only (Run-RelionUS --set-password / --enable-auth /
// --disable-auth) -- there is no in-browser way to turn it on, set it, or
// change it, just this one button to end the current session. If we got far
// enough to run this script at all while it's enabled, the auth gate
// middleware already required a valid session cookie to serve this page, so
// "enabled" here just means "show the button", not a second auth check.
fetch("/api/auth/status")
  .then((r) => r.json())
  .then((data) => {
    if (!data.enabled) return;
    const btn = document.getElementById("menuLogoutBtn");
    btn.classList.remove("hidden");
    btn.addEventListener("click", async () => {
      await fetch("/api/auth/logout", { method: "POST", credentials: "same-origin" });
      window.location.replace("/login.html");
    });
  })
  .catch(() => { /* status check is best-effort; no button if it fails */ });

// --- Top bar Menu (Settings / Tools / Log out) ------------------------------
// The first dropdown in the app -- every other topbar control is a flat
// sibling button. Dismiss idioms are borrowed from the file/folder picker
// overlay (click-outside via containment check since a dropdown has no
// full-screen backdrop to click, and an Escape listener added on open /
// removed on close, app.js ~3564-3570) rather than invented fresh.
{
  const menuWrap = document.getElementById("menuWrap");
  const menuBtn = document.getElementById("menuBtn");
  const menuPanel = document.getElementById("menuPanel");
  const menuToolsBtn = document.getElementById("menuToolsBtn");
  const menuToolsSubmenu = document.getElementById("menuToolsSubmenu");
  const menuSettingsBtn = document.getElementById("menuSettingsBtn");
  const menuTrashBtn = document.getElementById("menuTrashBtn");
  const menuTerminalBtn = document.getElementById("menuTerminalBtn");
  const menuAnalyzeBtn = document.getElementById("menuAnalyzeBtn");

  let closeMenuListeners = null;

  function closeMenu() {
    menuPanel.classList.add("hidden");
    menuToolsSubmenu.classList.add("hidden");
    if (closeMenuListeners) { closeMenuListeners(); closeMenuListeners = null; }
  }

  function openMenu() {
    menuPanel.classList.remove("hidden");
    const onDocClick = (e) => { if (!menuWrap.contains(e.target)) closeMenu(); };
    const onEsc = (e) => { if (e.key === "Escape") closeMenu(); };
    document.addEventListener("click", onDocClick);
    document.addEventListener("keydown", onEsc);
    closeMenuListeners = () => {
      document.removeEventListener("click", onDocClick);
      document.removeEventListener("keydown", onEsc);
    };
  }

  menuBtn.addEventListener("click", (e) => {
    // Without this, the same click that opens the menu also reaches the
    // document listener openMenu() is about to attach, closing it again
    // in the same tick.
    e.stopPropagation();
    menuPanel.classList.contains("hidden") ? openMenu() : closeMenu();
  });
  menuToolsBtn.addEventListener("click", (e) => {
    e.stopPropagation();
    menuToolsSubmenu.classList.toggle("hidden");
  });
  menuSettingsBtn.addEventListener("click", () => { closeMenu(); openSettingsPopup(); });
  menuTrashBtn.addEventListener("click", () => { closeMenu(); openTrashPopup(); });
  menuTerminalBtn.addEventListener("click", () => { closeMenu(); openTerminalPopup(); });
  menuAnalyzeBtn.addEventListener("click", () => { closeMenu(); openAnalyzePopup(); });
}

// --- Field rendering -------------------------------------------------------

// RELION's field `pattern` (e.g. "Input micrographs (*.{star,mrc})",
// "Optimisation set STAR file (*optimisation_set.star)") names the
// extensions Qt's file dialog would filter to in RELION's own GUI --
// extracted here instead of hardcoding ".star", so a field that also takes
// e.g. an .mrc reference isn't limited to STAR files in the picker. Falls
// back to [".star"] if the pattern doesn't parse into anything (this is
// only called on patterns that already matched /star/i).
function extensionsFromPattern(pattern) {
  const exts = new Set();
  // Most patterns are "Label (glob)", e.g. "STAR Files (*.star)" or
  // "Image Files (*.{spi,vol,mrc})" -- but some of RELION's own patterns are
  // a bare glob with no label/parens at all (e.g. "*.{mrc,gain}", "*.*",
  // "ResMap*"), so fall back to treating the whole pattern as the glob.
  const groups = (pattern.match(/\(([^)]*)\)/g) || []).map((g) => g.slice(1, -1));
  (groups.length ? groups : [pattern]).forEach((g) => {
    const braceMatch = g.match(/\{([^}]*)\}/);
    if (braceMatch) {
      braceMatch[1].split(",").forEach((t) => {
        const ext = t.trim().toLowerCase().replace(/[^a-z0-9]/g, "");
        if (ext) exts.add("." + ext);
      });
    } else {
      const dot = g.lastIndexOf(".");
      if (dot >= 0 && dot < g.length - 1) {
        const ext = g.slice(dot + 1).toLowerCase().replace(/[^a-z0-9]/g, "");
        if (ext) exts.add("." + ext);
      }
    }
  });
  // Empty means "no extension filter" -- pickFileDialog already treats an
  // empty extensions list as "match everything", which is the right browse
  // behaviour for a pattern like "*" or "ResMap*" that names no extension.
  return Array.from(exts);
}

// A pattern is a real file pattern (as opposed to job_definitions_raw.json's
// occasional mis-extracted numeric "pattern" on slider-type options that got
// tagged filename/inputnode, e.g. Manualpick's blue_value with pattern
// "0.1") if it's blank (browse with no filter, e.g. External's fn_exe),
// names a wildcard glob (e.g. "*.mrc"), or names a specific file in
// parentheses even with no wildcard (e.g. "STAR files (postprocess.star)"
// -- a fixed filename produced by an earlier job, not a glob, but still one
// real file to browse for). The numeric artifacts have neither parens nor a
// wildcard, so this excludes them without needing to special-case them.
function isBrowsableFilePattern(pattern) {
  const p = pattern || "";
  return p === "" || p.includes("*") || p.includes("(");
}

function renderField(key, option, value) {
  const wrap = document.createElement("div");
  wrap.className = "field-input";
  wrap.dataset.fieldKey = key;

  switch (option.field_type) {
    case "boolean": {
      // A handful of booleans (job_catalog.BOOLEAN_SELECT_LABELS, e.g.
      // TomoImport's "Is dose rate per movie frame?") are easy to misread
      // as a plain Yes/No checkbox when the two states aren't obviously
      // opposite of each other -- those carry boolean_labels from the
      // backend and get an explicit two-way dropdown instead. The value is
      // still a plain bool either way; only the widget differs.
      if (option.boolean_labels) {
        const select = document.createElement("select");
        [["false", option.boolean_labels.false], ["true", option.boolean_labels.true]].forEach(
          ([v, label]) => {
            const o = document.createElement("option");
            o.value = v;
            o.textContent = label;
            if ((v === "true") === !!value) o.selected = true;
            select.appendChild(o);
          }
        );
        wrap.appendChild(select);
        break;
      }
      const input = document.createElement("input");
      input.type = "checkbox";
      input.checked = !!value;
      wrap.appendChild(input);
      break;
    }
    case "slider": {
      const input = document.createElement("input");
      input.type = "number";
      input.value = value;
      if (option.min !== undefined) input.min = option.min;
      if (option.max !== undefined) input.max = option.max;
      if (option.step !== undefined) input.step = option.step;
      wrap.appendChild(input);
      break;
    }
    case "radio": {
      const select = document.createElement("select");
      (option.options || []).forEach((opt) => {
        const o = document.createElement("option");
        o.value = opt;
        o.textContent = opt;
        if (opt === value) o.selected = true;
        select.appendChild(o);
      });
      wrap.appendChild(select);
      break;
    }
    case "directory": {
      // A folder-only field (e.g. IsoNet2's "full tomograms folder") --
      // distinct from filename/inputnode below, which only ever pick a
      // FILE. pickFileDialog's mode:"directory" lists subfolders only and
      // adds a "Select This Folder" action instead of picking on click.
      const input = document.createElement("input");
      input.type = "text";
      input.value = value || "";
      input.placeholder = "/path/to/folder";
      const row = document.createElement("span");
      row.className = "field-browse-row";
      input.classList.add("field-browse-input");
      row.appendChild(input);
      const browseBtn = document.createElement("button");
      browseBtn.type = "button";
      browseBtn.className = "btn btn-icon";
      browseBtn.title = "Browse for a folder on the machine running the backend";
      browseBtn.textContent = "…";
      browseBtn.addEventListener("click", async () => {
        // The field's own value, if any, IS a folder path already -- open
        // browsing there directly, not its parent (currentDirOf, used by
        // the file case below, is for a FILE path's containing folder).
        const picked = await pickFileDialog({
          title: option.label || "Select a folder",
          mode: "directory",
          startPath: input.value.trim() || null,
        });
        if (picked) {
          input.value = picked;
          input.dispatchEvent(new Event("input", { bubbles: true }));
        }
      });
      row.appendChild(browseBtn);
      wrap.appendChild(row);
      break;
    }
    case "filename":
    case "inputnode": {
      const input = document.createElement("input");
      input.type = "text";
      input.value = value || "";
      input.placeholder = option.pattern || "";
      // A filename/inputnode field is how RELION's own GUI marks "this is a
      // single file, offer a Browse button" -- job_definitions_raw.json's
      // pattern (e.g. "Particle STAR file (*.star)", "MRC map files
      // (*half1*.mrc)", extracted straight from RELION's JobOption
      // definitions) is only used here to filter the picker to the right
      // extension(s). The one exception is a handful of mis-extracted
      // slider options (e.g. Manualpick's blue_value) whose "pattern" is
      // actually just a numeric default -- isBrowsableFilePattern excludes
      // those since a real file pattern always names a glob or is blank.
      if (isBrowsableFilePattern(option.pattern)) {
        const row = document.createElement("span");
        row.className = "field-browse-row";
        input.classList.add("field-browse-input");
        row.appendChild(input);
        const browseBtn = document.createElement("button");
        browseBtn.type = "button";
        browseBtn.className = "btn btn-icon";
        browseBtn.title = option.pattern
          ? `Browse for a file on the machine running the backend (${option.pattern})`
          : "Browse for a file on the machine running the backend";
        browseBtn.textContent = "…";
        browseBtn.addEventListener("click", async () => {
          const picked = await pickFileDialog({
            title: option.label || "Select a file",
            extensions: extensionsFromPattern(option.pattern || ""),
            startPath: currentDirOf(input.value),
          });
          if (picked) {
            input.value = picked;
            input.dispatchEvent(new Event("input", { bubbles: true }));
          }
        });
        row.appendChild(browseBtn);
        wrap.appendChild(row);
        break;
      }
      wrap.appendChild(input);
      break;
    }
    default: { // text
      const input = document.createElement("input");
      input.type = "text";
      input.value = value || "";
      wrap.appendChild(input);
    }
  }
  return wrap;
}

function getFieldValue(fieldWrap, option) {
  const el = fieldWrap.querySelector("input, select, textarea");
  if (option.field_type === "boolean") {
    // boolean_labels fields render as <select>, not <input type=checkbox>
    // (see renderField) -- el.checked is undefined on a <select>.
    return option.boolean_labels ? el.value === "true" : el.checked;
  }
  if (option.field_type === "slider") return parseFloat(el.value);
  return el.value;
}

function buildFieldRow(key, option, value) {
  const row = document.createDocumentFragment();
  const label = document.createElement("div");
  label.className = "field-label";
  label.innerHTML = `${escapeHtml(option.label || key)}` +
    (option.help ? `<span class="req-help" title="${escapeHtml(option.help)}">ⓘ</span>` : "");
  row.appendChild(label);
  row.appendChild(renderField(key, option, value));
  return row;
}

// --- Job popup ---------------------------------------------------------
// One popup implementation for both cases:
//   - launching a NEW job from the sidebar (existingRun is null)
//   - reopening a job from the Command Center table/timeline (existingRun
//     is that run's summary dict from /api/runs)
// existingRun's own field_values (if the run recorded them — see
// backend/main.py's start_run, which now forwards field_values for RELION
// jobs too, not just custom ones) prefill the form instead of the job
// type's defaults, and the command box shows the command that was ACTUALLY
// run rather than a fresh draft, so reopening history shows history.

// Cached global settings (Menu > Settings), fetched once and reused across
// every job popup opened this session rather than re-fetched per popup;
// cleared whenever Settings successfully saves so the next popup opened
// picks up the change.
let cachedGlobalSettings = null;
async function ensureGlobalSettings() {
  if (!cachedGlobalSettings) {
    try {
      cachedGlobalSettings = (await api("/api/settings")).settings;
    } catch (err) {
      cachedGlobalSettings = {};
    }
  }
  return cachedGlobalSettings;
}
// A plain top-level `let` isn't reachable as window.cachedGlobalSettings
// (script tags don't hoist block-scoped bindings onto window the way `var`
// would) -- exposed here so the Settings popup's own Save handler, and
// anything else that writes /api/settings directly (e.g. browser tests),
// has one real way to invalidate the cache rather than duplicating the
// `cachedGlobalSettings = null` assignment at each call site.
window.invalidateGlobalSettingsCache = () => { cachedGlobalSettings = null; };

// Only includes a key when this job type actually HAS that field --
// gpu_ids is absent from many job types, and its tab-group placement varies
// by job (Motion/Compute/autopicking/I-O), so this keys off optionsByKey
// directly rather than any group name -- and only when the user actually
// set a non-null value for it. Applied to a FRESH job's prefill only (see
// openJobPopup below); reopening a historical run's real recorded values is
// never touched by this.
function applicableJobDefaults(optionsByKey, settings) {
  const map = {
    nr_mpi: settings["job_defaults.nr_mpi"],
    nr_threads: settings["job_defaults.nr_threads"],
    gpu_ids: settings["job_defaults.gpu_ids"],
    other_args: settings["job_defaults.other_args"],
  };
  const out = {};
  for (const [key, val] of Object.entries(map)) {
    if (val !== null && val !== undefined && optionsByKey[key]) out[key] = val;
  }
  return out;
}

async function openJobPopup(internalName, displayName, existingRun, opts = {}) {
  const isReopen = !!existingRun;
  // Clone (see cloneBtn's handler above): a genuinely NEW job -- isReopen
  // stays false, so this behaves exactly like opening this job type fresh
  // from the sidebar (fresh job number, Run button, no historical
  // websocket) -- with only the prefilled field values coming from
  // somewhere other than the job type's own defaults.
  const cloneFieldValues = opts.cloneFieldValues || null;
  // Reopening a saved draft (see Save Draft below): prefilled via
  // cloneFieldValues too (not existingRun -- a draft never ran, so none of
  // the run-only toolbar state below should treat it like one), but
  // mutable here so Save Draft updates the SAME draft in place on repeat
  // saves instead of piling up duplicates, and so a successful Run deletes
  // it (issue #73).
  let draftId = opts.draftId || null;

  let def;
  try {
    def = await api(`/api/jobs/${internalName}`);
  } catch (err) {
    errorDialog(`Could not load job definition for ${internalName}: ${err.message}`);
    return;
  }

  // What the interactive session of a picker-style job is called in its button texts.
  const pickerWord = def.picker_kind === "excludetilts" ? "review" : def.picker_kind === "pickfilter" ? "tuning" : "picking";

  const optionsByKey = {};
  (def.options || []).forEach((o) => (optionsByKey[o.key] = o));
  // Fetched once here and reused below for the Progress tab's own defaults
  // (PROGRESS_POLL_MS / progressState.everyN) -- both need it, one fetch.
  const globalSettings = await ensureGlobalSettings();
  // A job imported from RELION's pipeline carries the values RELION saved in
  // its job.star; merge them over the defaults so options RELION's job.star
  // doesn't mention (a newer RELION-US field, say) still get sane values.
  // Same reasoning applies to a clone source, RELION-native or not.
  const prefillValues = cloneFieldValues
    ? { ...(def.default_values || {}), ...cloneFieldValues }
    : isReopen && existingRun.field_values
      ? (existingRun.source === "relion"
          ? { ...(def.default_values || {}), ...existingRun.field_values }
          : existingRun.field_values)
      // Fresh job only -- see applicableJobDefaults' own docstring for why
      // reopening/cloning never reach this branch.
      : { ...(def.default_values || {}), ...applicableJobDefaults(optionsByKey, globalSettings) };

  // The RELION-style output dir (<JobDir>/jobNNN) this popup targets. For a
  // fresh job it's the prospective next dir from the job definition; passed
  // to /api/runs so the backend (running from the project root, like RELION)
  // creates and tracks that dir. The backend finalizes/renumbers at Run time.
  let popupOutputSubdir = def.output_subdir || "";

  // currentRun tracks whichever run this popup is currently showing —
  // starts as existingRun when reopening, or null until Run/Overwrite
  // gives it one. Actions (abort/rename/note/clean/delete/etc.) all key
  // off currentRun.run_id.
  let currentRun = existingRun ? { ...existingRun } : null;

  // Set by wireProgressSplitter (see below) once the Progress tab's shell
  // exists; declared up here, well before refreshToolbarState()'s first
  // call, since that call reaches renderProgressShell() synchronously and
  // immediately for a REOPENED job with progress support (currentRun is
  // already set above) -- referencing this before a `let` further down had
  // executed was a real bug (temporal dead zone ReferenceError, aborting
  // the whole popup before it opened) for exactly that case: Class3D/
  // Autorefine/etc. popups failing to open at all when reopening an
  // already-run job.
  let progressSplitCleanup = null;

  const body = document.createElement("div");
  body.className = "job-popup";
  body.innerHTML = `
    <div class="job-desc-bar">${escapeHtml(def.description || "")}</div>
    ${(isReopen && existingRun.source === "relion") ? `<div class="job-relion-bar">Run in RELION itself — read-only here. ${
      escapeHtml(existingRun.import_note || "Settings below are the ones this job ran with, from its job.star.")
    }</div>` : ""}
    <div class="job-actions-toolbar" data-role="actions-toolbar">
      <span class="job-name-display" data-role="job-name-display" title="Click to rename (RELION's 'Alias' job action)">${escapeHtml((currentRun && currentRun.job_name) || displayName)}</span>
      <button class="btn" data-action="collapse" title="Minimize this window">− Collapse</button>
      <button class="btn" data-action="close" title="Close this window">✕ Close</button>
      <button class="btn" data-action="note" title="Edit note">📝 Note</button>
      ${def.is_picker ? `<button class="btn primary" data-action="picker" hidden title="${
        def.picker_kind === "excludetilts"
          ? "Open the in-browser tilt-image reviewer for this job — check/uncheck images to exclude them"
          : def.picker_kind === "pickfilter"
            ? "Open the tuner for this job — choose a column and a range with a live histogram and an image preview, then apply it"
            : "Open the in-browser picker for this job — double-click to add a pick, right-click to delete one"
      }">${def.picker_kind === "excludetilts" ? "🔍 Open Reviewer" : def.picker_kind === "pickfilter" ? "🎚 Open Tuner" : "🔍 Open Picker"}</button>` : ""}
      ${def.is_picker ? `<button class="btn" data-action="continue-picking" hidden title="Resume this ${pickerWord} session — keeps everything already saved">▶ Continue</button>` : ""}
      ${internalName === "Select" ? `<button class="btn primary" data-action="select-picker" hidden title="Open the in-browser class selector — this job has no do_select_values/do_discard/do_split/do_class_ranker/do_filaments mode checked, so it ran as an interactive class-average selection instead of a subprocess command">🎯 Select Classes</button>` : ""}
      <button class="btn" data-action="overwrite" hidden title="${def.is_picker ? `Start a NEW ${pickerWord} session in this same job — discards everything already saved here. Use Continue instead to keep it.` : "Re-run into this SAME output directory, overwriting its files (RELION's 'Overwrite' job action)"}">⟳ Overwrite</button>
      <button class="btn" data-action="clone" hidden title="Open a new job of this type, pre-filled with these same settings — a fresh job with its own new number, not tied to this one">⎘ Clone</button>
      <button class="btn" data-action="abort" hidden title="Stop this running job">⏹ Abort</button>
      <button class="btn" data-action="mark-finished" hidden title="Manually mark as finished">✓ Mark Finished</button>
      <button class="btn" data-action="mark-failed" hidden title="Manually mark as failed">✗ Mark Failed</button>
      <button class="btn" data-action="delete" hidden title="Delete this job (and optionally its output files)">🗑 Delete</button>
    </div>
    <div class="job-note-row hidden" data-role="note-row"></div>
    <div class="tab-bar" data-role="tab-bar">
      <button class="tab-btn active" data-tab="inputs">Inputs</button>
      <button class="tab-btn" data-tab="progress" hidden>Progress</button>
      <button class="tab-btn" data-tab="ctfqc" hidden>CTF QC</button>
      <button class="tab-btn" data-tab="outputs" hidden>Outputs</button>
      <button class="tab-btn" data-tab="alerts">Alerts<span class="badge" data-role="alert-badge" style="display:none">0</span></button>
      ${def.is_custom ? "" : '<button class="tab-btn" data-tab="source">RELION Source</button>'}
    </div>
    <div class="tab-content-area" data-role="tab-content-area">
      <div class="tab-content active" data-tab-content="inputs">
        <div class="job-standard-form" data-role="standard-form"></div>
      </div>
      <div class="tab-content" data-tab-content="progress"></div>
      <div class="tab-content" data-tab-content="ctfqc"></div>
      <div class="tab-content" data-tab-content="outputs"></div>
      <div class="tab-content" data-tab-content="alerts"><pre class="alerts-pre" data-role="alerts-pre">(no alerts yet)</pre></div>
      ${def.is_custom ? "" : `<div class="tab-content" data-tab-content="source"><pre class="source-pre">${escapeHtml(def.commands_source || "(source unavailable)")}</pre></div>`}
    </div>
    ${def.is_custom ? `
    <div class="command-row active" data-role="command-row">
      <div class="command-actions">
        <button class="btn primary" data-role="run-btn">Run</button>
        <button class="btn" data-role="save-draft-btn" title="Save these inputs to come back to later without running">💾 Save Draft</button>
        ${def.is_picker ? `<button class="btn primary" data-role="done-btn" hidden title="Finish this ${pickerWord} session — marks the job complete, including in RELION's own pipeline">✓ Done</button>` : ""}
        <span class="status-line" data-role="status-line"></span>
      </div>
    </div>` : `
    <div class="command-row active" data-role="command-row">
      <label>Command (edit freely — this exact string runs, nothing added or removed under the hood)
        <button class="btn" data-role="recompute-btn" style="padding:2px 8px;">Recompute draft</button>
      </label>
      <textarea class="command-box" data-role="command-box"></textarea>
      <div class="draft-notes" data-role="draft-notes" hidden></div>
      <div class="draft-notes edited-note" data-role="edited-note" hidden></div>
      <div class="wait-row" data-role="wait-row">
        <label class="wait-toggle-label"><input type="checkbox" data-role="wait-toggle"> Wait for other job(s) before starting</label>
        <div class="wait-fields" data-role="wait-fields" hidden>
          <label>Job(s) to wait for (Ctrl/Cmd-click to pick several)
            <select multiple size="5" data-role="wait-jobs"></select>
          </label>
          <label>Start when
            <select data-role="wait-mode">
              <option value="success">they finish successfully (this job is cancelled if one fails)</option>
              <option value="any">they have finished, whether or not they succeeded</option>
            </select>
          </label>
          <p class="wait-help">This job is created now and shows as <b>queued</b>; it starts by itself once the
            others are done. If the RELION-US backend is restarted while it waits, it is marked aborted.</p>
        </div>
      </div>
      <div class="slurm-row" data-role="slurm-row">
        <label class="slurm-toggle-label"><input type="checkbox" data-role="slurm-toggle"> Submit to SLURM cluster</label>
        <div class="slurm-fields" data-role="slurm-fields" hidden>
          <label>Account <input type="text" placeholder="e.g. mygroup" data-role="slurm-account"></label>
          <label>Partition <input type="text" placeholder="e.g. gpu, standard" data-role="slurm-partition"></label>
          <label>Time limit <input type="text" placeholder="24:00:00" data-role="slurm-time"></label>
          <label>Memory <input type="text" placeholder="32G" data-role="slurm-mem"></label>
          <label>Depends on SLURM job ID (optional)
            <input type="text" placeholder="e.g. 12345" list="slurm-active-jobs" data-role="slurm-depends-on">
          </label>
          <datalist data-role="slurm-active-jobs-list" id="slurm-active-jobs"></datalist>
          <label class="slurm-array-toggle-label">
            <input type="checkbox" data-role="slurm-array-toggle"> Submit as SLURM array
          </label>
          <div class="slurm-array-fields" data-role="slurm-array-fields" hidden>
            <label>Array items, one per line
              <textarea class="slurm-array-items" data-role="slurm-array-items"
                        placeholder="TS_01&#10;TS_02&#10;TS_03"></textarea>
            </label>
            <label>Throttle — max simultaneous tasks (optional)
              <input type="number" min="1" placeholder="e.g. 4" data-role="slurm-array-throttle">
            </label>
            <p class="slurm-array-help">Each task runs this same command with its own item resolved into
              <code>$ARRAY_ITEM</code> (reference it in the command box above). Doesn't split a real RELION
              job's own input file per task — most directly useful for an External Job whose command can
              reference <code>$ARRAY_ITEM</code> directly.</p>
          </div>
        </div>
      </div>
      <div class="command-actions">
        <button class="btn primary" data-role="run-btn">Run</button>
        <button class="btn" data-role="save-draft-btn" title="Save these inputs to come back to later without running">💾 Save Draft</button>
        <span class="status-line" data-role="status-line"></span>
      </div>
    </div>`}
  `;

  // ---- Inputs tab: every option RELION's own GUI shows -------------------
  // Grouped and ordered by RELION's own tab names (I/O, CTF, ..., Running) as
  // collapsible sections, so a long job (Class3D has ~60 fields) stays
  // navigable without hiding anything behind a second tab. The Advanced
  // section (appended below, after this loop) is NOT for these -- it lists
  // command-line options the GUI never exposes, and sits last so it reads as
  // the "everything else" option past RELION's own Running/Other groups.
  const standardForm = body.querySelector('[data-role="standard-form"]');
  const groups = def.standard_groups || [];
  groups.forEach((group, index) => {
    const fields = (group.fields || []).filter((k) => optionsByKey[k]);
    if (!fields.length) return;

    const section = document.createElement("details");
    section.className = "opt-section";
    // The first group (RELION's I/O tab, for every job that has one) is the
    // one you always need; the rest open on click.
    section.open = index === 0 || !group.name;
    if (group.name) {
      const summary = document.createElement("summary");
      summary.className = "opt-section-head";
      summary.innerHTML =
        `<span class="opt-section-name">${escapeHtml(group.name)}</span>` +
        `<span class="opt-section-count">${fields.length}</span>`;
      section.appendChild(summary);
    }
    const grid = document.createElement("div");
    grid.className = "opt-section-grid";
    fields.forEach((key) => {
      grid.appendChild(buildFieldRow(key, optionsByKey[key], prefillValues[key]));
    });
    section.appendChild(grid);
    standardForm.appendChild(section);
  });

  // ---- Advanced: options the GUI does not expose -------------------------
  // Read from the installed binary's own --help output (GET .../cli-options),
  // not from the extracted definitions: the program accepts more than the GUI
  // offers, and those extras are exactly what you would otherwise dig out of
  // --help or the source. A collapsible section inside the Inputs tab, past
  // every one of RELION's own groups (I/O, ..., Running, Other) rather than
  // its own tab -- these are the options you reach for less often, so they
  // sit last, collapsed by default, and load lazily the first time this
  // section is actually opened (the "toggle" listener below) rather than on
  // every popup.
  const advancedSection = document.createElement("details");
  advancedSection.className = "opt-section";
  advancedSection.dataset.role = "advanced-section";
  const advancedSummary = document.createElement("summary");
  advancedSummary.className = "opt-section-head";
  advancedSummary.innerHTML = `<span class="opt-section-name">Advanced</span>`;
  advancedSection.appendChild(advancedSummary);
  const advancedContent = document.createElement("div");
  advancedContent.className = "cli-advanced-body";
  advancedSection.appendChild(advancedContent);
  standardForm.appendChild(advancedSection);
  let advancedLoaded = false;

  // The checked options: flag -> value ("" for a bare switch). Kept with the
  // job -- recorded in field_values.advanced_args, so a saved draft, a reopened
  // run and a Clone all have them again -- and turned into command-line text by
  // the draft (backend job_registry.advanced_arg_tokens), not typed into the
  // command box. Restored from the form's prefill values before any row exists.
  const advancedState = new Map();
  (Array.isArray(prefillValues.advanced_args) ? prefillValues.advanced_args : []).forEach((a) => {
    if (a && a.flag) advancedState.set(String(a.flag), String(a.value ?? ""));
  });
  let advancedTotal = null;       // how many options the program offers, once asked
  let advancedChipsHost = null;   // the "Set:" strip at the top of the opened section

  function advancedArgsList() {
    return Array.from(advancedState, ([flag, value]) => ({ flag, value }));
  }

  function updateAdvancedSummary() {
    advancedSummary.innerHTML =
      `<span class="opt-section-name">Advanced</span>` +
      (advancedTotal === null ? "" : `<span class="opt-section-count">${advancedTotal}</span>`) +
      (advancedState.size ? `<span class="opt-section-set">${advancedState.size} set</span>` : "");
  }
  updateAdvancedSummary();

  // A change to the checked options redraws the command when it is still the one
  // the form drew (it never overwrites a command edited by hand -- that stays
  // until Recompute is pressed, and says so).
  let advancedRecomputeTimer = null;
  function advancedChanged() {
    updateAdvancedSummary();
    renderAdvancedChips();
    clearTimeout(advancedRecomputeTimer);
    advancedRecomputeTimer = setTimeout(() => {
      const recomputeBtn = body.querySelector('[data-role="recompute-btn"]');
      const box = body.querySelector('[data-role="command-box"]');
      if (!recomputeBtn || !box) return;
      if (!inheritedEdited && box.value.trim() === autoCommand.trim()) {
        recomputeBtn.click();
      } else if (advancedChipsHost) {
        advancedChipsHost.dataset.stale = "1";
        renderAdvancedChips();
      }
    }, 250);
  }

  function renderAdvancedChips() {
    if (!advancedChipsHost) return;
    advancedChipsHost.innerHTML = "";
    if (!advancedState.size) return;
    const label = document.createElement("span");
    label.className = "cli-chips-label";
    label.textContent = "Set:";
    advancedChipsHost.appendChild(label);
    advancedState.forEach((value, flag) => {
      const chip = document.createElement("span");
      chip.className = "cli-chip";
      chip.innerHTML = `<code>${escapeHtml(flag)}${value ? " " + escapeHtml(value) : ""}</code>`;
      const remove = document.createElement("button");
      remove.type = "button";
      remove.className = "cli-chip-remove";
      remove.title = `Stop passing ${flag}`;
      remove.textContent = "✕";
      remove.addEventListener("click", () => {
        advancedState.delete(flag);
        const row = advancedContent.querySelector(`.cli-option[data-flag="${CSS.escape(flag)}"]`);
        if (row) {
          row.querySelector('[data-role="cli-check"]').checked = false;
          row.classList.remove("is-set");
        }
        advancedChanged();
      });
      chip.appendChild(remove);
      advancedChipsHost.appendChild(chip);
    });
    if (advancedChipsHost.dataset.stale) {
      const note = document.createElement("div");
      note.className = "cli-note";
      note.textContent = "The command box was edited by hand, so it was left alone — press Recompute draft to include these.";
      advancedChipsHost.appendChild(note);
    }
  }

  function renderAdvancedRows(host, options) {
    const list = document.createElement("div");
    list.className = "cli-option-list";
    options.forEach((opt) => {
      const row = document.createElement("div");
      row.className = "cli-option";
      row.dataset.flag = opt.flag;
      row.dataset.search = (opt.flag + " " + (opt.help || "")).toLowerCase();
      const kind = opt.value_kind || (opt.takes_value ? "text" : "none");
      row.innerHTML = `
        <label class="cli-option-main">
          <input type="checkbox" data-role="cli-check" title="Pass this option to the program" />
          <code class="cli-option-flag">${escapeHtml(opt.flag)}</code>
          ${opt.default ? `<span class="cli-option-default">(${escapeHtml(opt.default)})</span>` : ""}
          ${opt.section ? `<span class="cli-option-section">${escapeHtml(opt.section)}</span>` : ""}
        </label>
        <div class="cli-option-help">${escapeHtml(opt.help || "")}</div>
        <div class="cli-option-actions"></div>`;
      const check = row.querySelector('[data-role="cli-check"]');
      const actions = row.querySelector(".cli-option-actions");
      let input = null;
      if (opt.takes_value) {
        input = document.createElement("input");
        input.type = "text";
        input.className = "cli-option-value" + (kind === "file" || kind === "folder" ? " cli-option-path" : "");
        input.placeholder = opt.default || (kind === "folder" ? "/path/to/folder" : kind === "file" ? "/path/to/file" : "value");
        actions.appendChild(input);
        if (kind === "file" || kind === "folder") {
          const browse = document.createElement("button");
          browse.type = "button";
          browse.className = "btn btn-icon";
          browse.textContent = kind === "folder" ? "📁" : "…";
          browse.title = kind === "folder"
            ? "Browse for a folder on the machine running the backend"
            : "Browse for a file on the machine running the backend";
          browse.addEventListener("click", async () => {
            const picked = await pickFileDialog(kind === "folder"
              ? { title: opt.flag, mode: "directory", startPath: startFolderOf(input.value) }
              : { title: opt.flag, startPath: currentDirOf(input.value) });
            if (picked) {
              input.value = picked;
              commit(true);
            }
          });
          actions.appendChild(browse);
        }
      }
      function commit(valueTouched) {
        // typing (or browsing to) a value means the option is wanted
        if (valueTouched && input && input.value.trim() && !check.checked) check.checked = true;
        if (check.checked) advancedState.set(opt.flag, input ? input.value.trim() : "");
        else advancedState.delete(opt.flag);
        row.classList.toggle("is-set", check.checked);
        const missing = check.checked && opt.takes_value && !input.value.trim();
        if (input) input.classList.toggle("invalid", !!missing);
        if (input) input.title = missing ? "This option needs a value" : "";
        advancedChanged();
      }
      check.addEventListener("change", () => commit(false));
      if (input) input.addEventListener("input", () => commit(true));
      if (advancedState.has(opt.flag)) {
        check.checked = true;
        row.classList.add("is-set");
        if (input) input.value = advancedState.get(opt.flag);
      }
      list.appendChild(row);
    });
    host.appendChild(list);
  }

  async function loadAdvancedTab({ force = false } = {}) {
    if (advancedLoaded && !force) return;
    advancedLoaded = true;
    advancedContent.innerHTML = '<div class="cli-note">Asking the program for its options…</div>';
    const nrMpi = parseInt(collectValues().nr_mpi, 10) || 1;
    let data;
    try {
      data = await api(
        `/api/jobs/${encodeURIComponent(internalName)}/cli-options?nr_mpi=${nrMpi}`
      );
    } catch (err) {
      advancedContent.innerHTML =
        `<div class="cli-note">Could not list options: ${escapeHtml(err.message)}</div>`;
      return;
    }

    advancedContent.innerHTML = "";
    advancedChipsHost = document.createElement("div");
    advancedChipsHost.className = "cli-chips";
    advancedContent.appendChild(advancedChipsHost);
    renderAdvancedChips();
    const intro = document.createElement("div");
    intro.className = "cli-note";
    if (!data.available) {
      intro.innerHTML =
        `${escapeHtml(data.message || "No extra options available.")}` +
        `<br />Anything you need can still be typed straight into the command box, ` +
        `or into <em>Additional arguments</em> in the Running section above.`;
      advancedContent.appendChild(intro);
      return;
    }
    intro.innerHTML =
      `Options <code>${escapeHtml(data.path || data.program || "")}</code> accepts that ` +
      `RELION's own form does not show — the ones you would otherwise find by running it ` +
      `with <code>--help</code>. ` +
      `<strong>${data.options.length}</strong> of ${data.total_program_options} ` +
      `(${data.hidden_by_gui} are already fields above). ` +
      `Tick an option to pass it with this job; it is saved with the job and the command updates.`;
    advancedContent.appendChild(intro);
    // Matches the count badge every other section shows.
    advancedTotal = data.options.length;
    updateAdvancedSummary();

    if (!data.parsed) {
      const pre = document.createElement("pre");
      pre.className = "source-pre";
      pre.textContent = data.raw || "";
      advancedContent.appendChild(
        Object.assign(document.createElement("div"), {
          className: "cli-note",
          textContent:
            "This program's help isn't in RELION's own format, so it isn't broken " +
            "into individual options here — the raw output follows.",
        })
      );
      advancedContent.appendChild(pre);
      return;
    }

    const search = document.createElement("input");
    search.type = "text";
    search.className = "cli-search";
    search.placeholder = "Filter options…";
    search.addEventListener("input", () => {
      const q = search.value.trim().toLowerCase();
      advancedContent.querySelectorAll(".cli-option").forEach((row) => {
        row.hidden = q && !row.dataset.search.includes(q);
      });
    });
    advancedContent.appendChild(search);

    if (!data.options.length) {
      advancedContent.appendChild(
        Object.assign(document.createElement("div"), {
          className: "cli-note",
          textContent: "Every option this program accepts is already a field above.",
        })
      );
      return;
    }
    renderAdvancedRows(advancedContent, data.options);
  }

  // Tab switching. The command box lives outside the tab-content area (a
  // fixed strip pinned to the bottom of the popup, see the command-row CSS)
  // rather than inside the Inputs tab-content, so it needs its own
  // active-toggle here instead of just riding along with .tab-content.
  const commandRowEl = body.querySelector('[data-role="command-row"]');
  body.querySelectorAll(".tab-btn").forEach((btn) => {
    btn.addEventListener("click", () => {
      if (btn.hidden) return;
      body.querySelectorAll(".tab-btn").forEach((b) => b.classList.remove("active"));
      body.querySelectorAll(".tab-content").forEach((c) => c.classList.remove("active"));
      btn.classList.add("active");
      body.querySelector(`[data-tab-content="${btn.dataset.tab}"]`).classList.add("active");
      if (commandRowEl) commandRowEl.classList.toggle("active", btn.dataset.tab === "inputs");
      if (btn.dataset.tab === "outputs") loadOutputsTab();
      if (btn.dataset.tab === "progress") refreshProgress();
    });
  });

  // The Advanced section loads the first time it's actually opened, not on
  // every popup -- most jobs, most of the time, never need it. The backend
  // caches each binary's --help on (path, mtime, size) regardless, so this
  // costs at most one subprocess per program per backend lifetime.
  advancedSection.addEventListener("toggle", () => {
    if (advancedSection.open) loadAdvancedTab();
  });

  function collectValues() {
    const values = {};
    body.querySelectorAll("[data-field-key]").forEach((wrap) => {
      const key = wrap.dataset.fieldKey;
      const opt = optionsByKey[key];
      if (opt) values[key] = getFieldValue(wrap, opt);
    });
    if (advancedState.size) values.advanced_args = advancedArgsList();
    return values;
  }

  // Draft command recompute (RELION jobs only)
  const commandBox = body.querySelector('[data-role="command-box"]');
  // What the app last put in the command box, and the form it was drawn up
  // from. At Run time a box that no longer says that (edited by hand), or a
  // form that has moved on since, means the recorded field_values do not
  // describe what actually ran -- so Clone, which starts from them, would not
  // reproduce the job. The run is flagged (command_edited) and the job says so.
  // A reopened run that was already flagged stays flagged until the draft is
  // recomputed from the form.
  let autoCommand = "";
  let autoForm = "";
  let inheritedEdited = false;
  function commandIsFromForm() {
    if (!commandBox) return true;
    return !inheritedEdited && commandBox.value.trim() === autoCommand.trim()
      && JSON.stringify(collectValues()) === autoForm;
  }
  function renderEditedNote(run) {
    const el = body.querySelector('[data-role="edited-note"]');
    if (!el) return;
    const edited = !!(run && run.command_edited);
    el.hidden = !edited;
    el.innerHTML = edited
      ? "⚠ This command was edited after it was drawn up from the form (by hand, or the form was changed "
        + "afterwards), so the settings in the form above may not match what ran. The command above is what "
        + "ran. <b>Clone starts from the form's values, not from this command.</b>"
      : "";
  }
  if (commandBox) {
    commandBox.value = isReopen ? (currentRun.command || "") : (def.draft_command || "");
    autoCommand = commandBox.value;
    autoForm = JSON.stringify(collectValues());
    inheritedEdited = !!(isReopen && currentRun && currentRun.command_edited);
    const recomputeBtn = body.querySelector('[data-role="recompute-btn"]');
    function draftRequestBody() {
      return isReopen
        // Reopened job (e.g. re-editing a FAILED run before hitting
        // Overwrite): target THIS job's own existing output directory,
        // not a fresh number -- otherwise Recompute silently drifts the
        // command's --o onto job006 while the user meant to fix job005,
        // and Overwrite ends up creating a new job next to it instead of
        // overwriting it.
        ? { field_values: collectValues(), overwrite_run_id: currentRun.run_id }
        : { field_values: collectValues(), output_subdir: popupOutputSubdir };
    }
    // Options the draft deliberately left out for these settings (e.g. float16
    // with MotionCor2/3), or settings known to go wrong (e.g. Class2D with
    // image alignment off) -- said out loud rather than silently dropped.
    function showDraftNotes(notes) {
      const notesEl = body.querySelector('[data-role="draft-notes"]');
      if (!notesEl) return;
      notesEl.innerHTML = (notes || []).map((n) => `<div>⚠ ${escapeHtml(n)}</div>`).join("");
      notesEl.hidden = !(notes && notes.length);
    }
    // Keeps the warnings current as the form changes, without touching the
    // command box (which may have been edited by hand).
    let notesTimer = null;
    let notesSeq = 0;
    function refreshDraftNotes() {
      clearTimeout(notesTimer);
      notesTimer = setTimeout(async () => {
        if (!body.isConnected) return;
        const seq = ++notesSeq;
        try {
          const resp = await api(`/api/jobs/${internalName}/draft`, {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify(draftRequestBody()),
          });
          if (seq === notesSeq) showDraftNotes(resp.notes);
        } catch (err) { /* the notes are advisory; Recompute reports real errors */ }
      }, 300);
    }
    body.addEventListener("change", refreshDraftNotes);
    refreshDraftNotes();
    async function recomputeDraft() {
  try {
    const resp = await api(`/api/jobs/${internalName}/draft`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(draftRequestBody()),
    });
    commandBox.value = resp.draft_command;
    autoCommand = commandBox.value;
    autoForm = JSON.stringify(collectValues());
    inheritedEdited = false;
    showDraftNotes(resp.notes);
    if (resp.output_subdir) popupOutputSubdir = resp.output_subdir;
    if (resp.unmapped_fields && resp.unmapped_fields.length) {
      commandBox.title = "Not auto-mapped to a flag (add manually if needed): " +
        resp.unmapped_fields.join(", ");
    }
  } catch (err) {
    errorDialog("Could not recompute draft: " + err.message);
  }
    }
    recomputeBtn.addEventListener("click", recomputeDraft);
    // Clone (see cloneBtn's handler above) prefilled the FORM from another
    // job's field_values, but the command box above still shows this job
    // type's plain default draft -- recompute immediately so the two never
    // disagree. Run sends commandBox.value as the command AND
    // collectValues() as field_values together; leaving them mismatched
    // here would silently run a command built from the wrong values next
    // to a form that looks right.
    //
    // A reopened RELION-native job (source: "relion") usually DOES have a
    // real recorded `command` by now -- read straight from its own
    // note.txt (see project_manager.read_relion_last_command) -- so the
    // line above already shows the exact command that actually ran,
    // verbatim, unedited. Only fall back to a synthetic reconstruction
    // from the form's own (job.star-sourced) values when note.txt had
    // nothing to give (older RELION versions, a hand-created job, or a
    // directory missing its note.txt) -- recomputing unconditionally here
    // would silently replace that verbatim record with a rebuilt
    // approximation even when the real thing was sitting right there.
    if (cloneFieldValues || (isReopen && existingRun.source === "relion" && !currentRun.command)) {
      recomputeDraft();
    }
  }

  const statusLine = body.querySelector('[data-role="status-line"]');
  const alertsPre = body.querySelector('[data-role="alerts-pre"]');
  const alertBadge = body.querySelector('[data-role="alert-badge"]');
  let alertCount = 0;      // lines in the Alerts tab (the badge) -- more than are kept on the page
  // The line a progress-bar redraw (msg.replace) overwrites, per stream: the last
  // element written for it.
  const lastLine = { stdout: null, stderr: null, alert: null };
  // Lines kept on the page per pane. A long training can still produce many
  // distinct lines; the browser must not hold them all (the whole log is
  // run.out / run.err in the job folder).
  const OUTPUT_LINE_CAP = 2000;
  function addCapped(host, el) {
    host.appendChild(el);
    let dropped = 0;
    while (host.childElementCount > OUTPUT_LINE_CAP) { host.removeChild(host.firstElementChild); dropped++; }
    if (dropped) host.dataset.trimmed = String((Number(host.dataset.trimmed) || 0) + dropped);
  }
  let ws = null;

  // stderr always goes to the dedicated Alerts tab (alertsPre/alertBadge) -- named
  // for what is in it: warnings and INFO logging that tools write to stderr as
  // well as real errors, not only errors.
  // Full stdout+stderr also streams into the Progress tab's own live-output
  // pane (see renderProgressShell) for jobs that have one -- the classic
  // scrolling RELION console view, split under the charts rather than
  // duplicated as a separate always-visible block under every tab the way
  // an earlier version of this had it (that showed stderr twice: once
  // there, once in Alerts). Queried fresh each line rather than cached,
  // since the Progress tab's shell may not be built yet the first time a
  // line arrives.
  function appendOutputLine(text, isStderr, replace = false) {
    const kind = isStderr ? "stderr" : "stdout";
    const liveBody = progressContent.querySelector('[data-role="progress-live-output-body"]');
    if (liveBody) {
      const prior = replace ? lastLine[kind] : null;
      if (prior && prior.isConnected) {
        prior.textContent = text;                 // a progress bar redrawn in place
      } else {
        const line = document.createElement("div");
        line.className = "progress-live-line" + (isStderr ? " stderr" : "");
        line.textContent = text;
        addCapped(liveBody, line);
        lastLine[kind] = line;
      }
      liveBody.scrollTop = liveBody.scrollHeight;
    }
    if (isStderr) {
      const prior = replace ? lastLine.alert : null;
      if (prior && prior.isConnected) {
        prior.textContent = text;
      } else {
        if (alertCount === 0) alertsPre.textContent = "";   // the "(no alerts yet)" placeholder
        const line = document.createElement("div");
        line.textContent = text;
        addCapped(alertsPre, line);
        lastLine.alert = line;
        alertCount++;
      }
      alertsPre.classList.add("has-alerts");
      alertBadge.style.display = "";
      alertBadge.textContent = String(alertCount);
    }
  }

  // Declared here (before refreshToolbarState, defined just below, which
  // reads them) rather than down near the rest of the Run/live-status
  // wiring where they're USED -- referencing a `const` before its own
  // declaration line throws (temporal dead zone), the exact bug this app
  // already hit once with progressSplitCleanup (see that variable's own
  // comment): refreshToolbarState's first call (line ~946) happens well
  // before the Run/Done wiring section further down would otherwise
  // declare these.
  const runBtn = body.querySelector('[data-role="run-btn"]');
  const doneBtn = body.querySelector('[data-role="done-btn"]');
  const saveDraftBtn = body.querySelector('[data-role="save-draft-btn"]');

  // --- "Submit to SLURM cluster" (only present for a non-custom job --
  // see the command-row template above; def.is_custom jobs never render
  // slurm-row at all). Mirrors real RELION's own do_queue toggle: fields
  // are irrelevant/hidden until checked. Present (unchecked, prefilled
  // from Settings) for a fresh job OR a reopened run that was itself a
  // SLURM job (so Overwrite can consciously opt back in -- see the
  // isReopen block below, which fully hides this row instead for a
  // reopened LOCAL run, since offering it there would be meaningless).
  // Original per-run SLURM options aren't persisted/recorded anywhere, so
  // Settings' current defaults are the best available prefill either way
  // -- same "only override if actually set" rule applicableJobDefaults()
  // already uses for job_defaults.* above, just against raw DOM elements
  // here rather than a field-values map.
  let buildWaitOptions = () => undefined;   // replaced below once the wait row is wired
  const slurmRow = body.querySelector('[data-role="slurm-row"]');
  if (slurmRow) {
    const slurmToggle = slurmRow.querySelector('[data-role="slurm-toggle"]');
    const slurmFields = slurmRow.querySelector('[data-role="slurm-fields"]');
    const slurmAccount = slurmRow.querySelector('[data-role="slurm-account"]');
    const slurmPartition = slurmRow.querySelector('[data-role="slurm-partition"]');
    const slurmTime = slurmRow.querySelector('[data-role="slurm-time"]');
    const slurmMem = slurmRow.querySelector('[data-role="slurm-mem"]');
    const slurmActiveJobsList = slurmRow.querySelector('[data-role="slurm-active-jobs-list"]');
    const slurmArrayToggle = slurmRow.querySelector('[data-role="slurm-array-toggle"]');
    const slurmArrayFields = slurmRow.querySelector('[data-role="slurm-array-fields"]');
    if (!isReopen || currentRun.slurm_job_id) {
      if (globalSettings["slurm.account"]) slurmAccount.value = globalSettings["slurm.account"];
      if (globalSettings["slurm.partition"]) slurmPartition.value = globalSettings["slurm.partition"];
      if (globalSettings["slurm.default_time"]) slurmTime.value = globalSettings["slurm.default_time"];
      if (globalSettings["slurm.default_mem"]) slurmMem.value = globalSettings["slurm.default_mem"];
    }
    slurmToggle.addEventListener("change", () => {
      slurmFields.hidden = !slurmToggle.checked;
    });
    slurmArrayToggle.addEventListener("change", () => {
      slurmArrayFields.hidden = !slurmArrayToggle.checked;
    });
    // Convenience only (issue #53) -- a plain typed job ID always works
    // too. Populated from the Command Center's own already-fetched run
    // list (ccRuns), not a fresh request, so opening this popup never
    // waits on the network for it; a job submitted moments ago simply
    // won't appear until the next Command Center refresh, same
    // staleness every other ccRuns-derived display in this app already
    // accepts.
    (ccRuns || [])
      .filter((r) => r.slurm_job_id && (r.status === "queued" || r.status === "running"))
      .forEach((r) => {
        const opt = document.createElement("option");
        opt.value = r.slurm_job_id;
        opt.label = `job${String(r.job_number).padStart(3, "0")} — ${r.display_name || r.internal_name}`;
        slurmActiveJobsList.appendChild(opt);
      });
  }

  // --- "Wait for other job(s) before starting" (issue #78) ---------------
  // Lets a job queue behind others -- e.g. Reconstruct only once Align has
  // finished, or two heavy GPU jobs one after the other. The list comes from
  // the Command Center's run list (refreshed when the box is ticked, so a job
  // started a moment ago is there). Active jobs first, then the most recent
  // finished ones.
  const waitRow = body.querySelector('[data-role="wait-row"]');
  if (waitRow) {
    const waitToggle = waitRow.querySelector('[data-role="wait-toggle"]');
    const waitFields = waitRow.querySelector('[data-role="wait-fields"]');
    const waitJobs = waitRow.querySelector('[data-role="wait-jobs"]');
    const ACTIVE = ["running", "queued", "pending"];
    async function fillWaitJobs() {
      await refreshCommandCenter();
      const chosen = new Set(Array.from(waitJobs.selectedOptions).map((o) => o.value));
      const candidates = (ccRuns || []).filter((r) => !(currentRun && r.run_id === currentRun.run_id));
      const byNumberDesc = (a, b) => (b.job_number || 0) - (a.job_number || 0);
      const active = candidates.filter((r) => ACTIVE.includes(r.status)).sort(byNumberDesc);
      const finished = candidates.filter((r) => !ACTIVE.includes(r.status)).sort(byNumberDesc).slice(0, 8);
      waitJobs.innerHTML = "";
      [...active, ...finished].forEach((r) => {
        const opt = document.createElement("option");
        opt.value = r.run_id;
        opt.textContent = `${r.job_name || "job" + String(r.job_number).padStart(3, "0")} — `
          + `${r.display_name || r.internal_name} (${r.status})`;
        opt.selected = chosen.has(r.run_id);
        waitJobs.appendChild(opt);
      });
    }
    waitToggle.addEventListener("change", () => {
      waitFields.hidden = !waitToggle.checked;
      if (waitToggle.checked) fillWaitJobs();
    });
    buildWaitOptions = () => {
      if (!waitToggle.checked) return undefined;
      const ids = Array.from(waitJobs.selectedOptions).map((o) => o.value);
      if (!ids.length) throw new Error("Pick at least one job to wait for, or untick \"Wait for other job(s)\".");
      return { wait_for: ids, wait_mode: waitRow.querySelector('[data-role="wait-mode"]').value };
    };
  }

  // Shared by both submission paths below (Run and Overwrite) so the
  // growing set of SLURM options (issues #52/#53) is built in exactly
  // one place rather than drifting between two independent copies.
  // Returns undefined when the SLURM toggle itself isn't checked (or the
  // row doesn't exist for this job type) -- callers only set
  // payload.slurm when this returns a truthy value, same condition the
  // two inline blocks it replaces already checked.
  function buildSlurmOptions() {
    if (!slurmRow || !slurmRow.querySelector('[data-role="slurm-toggle"]').checked) return undefined;
    const options = {
      account: slurmRow.querySelector('[data-role="slurm-account"]').value.trim(),
      partition: slurmRow.querySelector('[data-role="slurm-partition"]').value.trim(),
      time_limit: slurmRow.querySelector('[data-role="slurm-time"]').value.trim(),
      mem: slurmRow.querySelector('[data-role="slurm-mem"]').value.trim(),
    };
    const dependsOn = slurmRow.querySelector('[data-role="slurm-depends-on"]').value.trim();
    if (dependsOn) options.depends_on = dependsOn;
    if (slurmRow.querySelector('[data-role="slurm-array-toggle"]').checked) {
      const items = slurmRow.querySelector('[data-role="slurm-array-items"]').value
        .split("\n").map((s) => s.trim()).filter(Boolean);
      options.array_items = items;
      const throttle = slurmRow.querySelector('[data-role="slurm-array-throttle"]').value.trim();
      if (throttle) options.array_throttle = throttle;
    }
    return options;
  }

  // --- Job actions toolbar --------------------------------------------
  const toolbar = body.querySelector('[data-role="actions-toolbar"]');
  const jobNameDisplay = toolbar.querySelector('[data-role="job-name-display"]');
  const noteRow = body.querySelector('[data-role="note-row"]');
  const overwriteBtn = toolbar.querySelector('[data-action="overwrite"]');
  const pickerBtn = toolbar.querySelector('[data-action="picker"]');
  const continueBtn = toolbar.querySelector('[data-action="continue-picking"]');
  const selectPickerBtn = toolbar.querySelector('[data-action="select-picker"]');
  const cloneBtn = toolbar.querySelector('[data-action="clone"]');
  const abortBtn = toolbar.querySelector('[data-action="abort"]');
  const markFinishedBtn = toolbar.querySelector('[data-action="mark-finished"]');
  const markFailedBtn = toolbar.querySelector('[data-action="mark-failed"]');
  const deleteBtn = toolbar.querySelector('[data-action="delete"]');
  const noteBtn = toolbar.querySelector('[data-action="note"]');
  const outputsTabBtn = body.querySelector('[data-tab="outputs"]');
  const progressContent = body.querySelector('[data-tab-content="progress"]');
  const progressTabBtn = body.querySelector('[data-tab="progress"]');
  const ctfQcContent = body.querySelector('[data-tab-content="ctfqc"]');
  const ctfQcTabBtn = body.querySelector('[data-tab="ctfqc"]');
  let ctfQcState = { data: null, worstN: 12 };
  let progressTimer = null;
  let progressState = {
    enabled: true,          // "Live progress" — on by default for supported jobs
    // Spacing of the iterations offered in the picker (1 = every). Settings'
    // "Images every N iterations (default)" overrides the built-in 1, when set.
    // Last value typed into the "Every N it" box wins over that default, and
    // is remembered across popups (reopening used to snap back to the default).
    everyN: storedProgressEveryN() || globalSettings["progress.images_every_n_default"] || 1,
    data: null,               // latest GET /progress response (iteration summaries + latest)
    selectedIteration: "latest",   // "latest" (auto-follows new polls) or a specific number
    iterationCache: {},      // iteration number -> its full {iteration, resolution_A, classes}
    orientationData: null,   // cached response from the on-demand viewing-direction button
    maskPreview: null,       // IsonetMakeMask only -- response of GET .../mask-preview
    isonetLossFiles: [],     // IsonetDenoise/IsonetRefine only -- {path,size,mtime} for whichever
                             // of loss_full.png/loss_top.png/loss_bottom.png exist right now
  };


  function storedProgressEveryN() {
    try {
      const n = parseInt(localStorage.getItem(PROGRESS_EVERY_N_KEY), 10);
      return n >= 1 ? n : 0;
    } catch (e) { return 0; }
  }

  // "Latest" with an Every-N spacing means the newest iteration on that grid
  // (5, 10, 15 …), so images and charts advance only every N iterations --
  // not the raw newest one. Falls back to the true latest while nothing on
  // the grid exists yet, and once the run has finished (so the final result
  // is never hidden behind the spacing).
  function effectiveLatestIteration(d) {
    const trueLatest = d.latest.iteration;
    const n = progressState.everyN;
    const finished = currentRun && ["completed", "failed", "aborted"].includes(currentRun.status);
    if (n <= 1 || finished) return trueLatest;
    const onGrid = d.iterations.map((p) => p.iteration).filter((it) => it % n === 0);
    return onGrid.length ? Math.max(...onGrid) : trueLatest;
  }

  function refreshNoteRow() {
    const note = (currentRun && currentRun.note) || "";
    if (note) {
      noteRow.textContent = "Note: " + note;
      noteRow.classList.remove("hidden");
    } else {
      noteRow.classList.add("hidden");
    }
  }

  function refreshToolbarState() {
    const hasRun = !!currentRun;
    const status = hasRun ? currentRun.status : null;
    // A job imported from RELION's own pipeline: this app didn't run it,
    // so abort/delete stay blocked outright (no safe way to keep RELION's
    // own record consistent with either), and Overwrite only works with
    // RELION sync on (see overwriteBlockedByRelion below). Rename/note are
    // NOT blocked -- both are a purely local overlay for these jobs (see
    // job_runner.set_alias/set_note), never written into RELION's own
    // files, so they can never leave its record describing something
    // untrue. Browsing outputs/settings is always fine regardless.
    const fromRelion = hasRun && currentRun.source === "relion";
    jobNameDisplay.textContent = hasRun ? currentRun.job_name : displayName;
    // Open Picker is always available once the job exists, regardless of
    // status -- you can review/add picks whether the session is still
    // "running" or already marked Done.
    if (pickerBtn) pickerBtn.hidden = !hasRun || fromRelion;
    // Select's interactive branch (see job_catalog.select_is_interactive)
    // isn't a static is_picker job type -- the SAME "Select" job popup can
    // run as a real subprocess (do_select_values/do_discard/etc. checked)
    // OR as this in-browser class selector, decided server-side per run
    // from field_values. Rather than duplicating that condition here, this
    // just checks what actually happened: start_custom_job stamps every
    // custom run's command as "<in-process: ...>" (job_runner.py's
    // IN_PROCESS_COMMAND_PREFIX) -- a real subprocess Select run never has
    // that prefix, so this only shows for a run that server-side dispatch
    // already routed into the picker.
    if (selectPickerBtn) {
      selectPickerBtn.hidden = !hasRun || fromRelion || !(currentRun.command || "").startsWith("<in-process:");
    }
    // Continue (resume "running" with existing picks kept -- job_runner.
    // resume_run) only makes sense once a picking session has actually been
    // marked Done/Failed; RESUMABLE_STATUSES on the backend is the same set.
    if (continueBtn) {
      continueBtn.hidden = !hasRun || fromRelion || !(status === "completed" || status === "failed");
    }
    // Overwrite blocks on "running" (or "queued" -- a SLURM job still
    // sitting in the scheduler is just as live) for a normal job (nothing
    // sensible to re-run into while it's still going) -- NOT for a
    // picking job, whose "running" is a steady, long-lived state with no
    // real computation to collide with (and which is never a SLURM job in
    // the first place); Overwrite there means "abandon these picks and
    // start a clean session in the same slot" (see custom_jobs.
    // run_manual_pick), meaningful at any point.
    const isActiveStatus = status === "running" || status === "queued";
    const overwriteBlockedByStatus = isActiveStatus && !def.is_picker;
    // A RELION-native job can be overwritten too, but only with sync on --
    // start_subprocess_job's overwrite branch (job_runner.py) re-uses the
    // SAME process row via pipeline_bridge.set_process_status, matched by
    // directory path regardless of who originally registered the row, the
    // same mechanism that already keeps this app's own jobs' RELION-
    // recorded status correct across an Overwrite. Without sync there's no
    // way to update RELION's own record, so it stays blocked (matches
    // main.py's start_run, which applies the identical gate server-side).
    // .enabled alone isn't enough -- it reflects the per-project SETTING,
    // which defaults to true regardless of whether relion_pipeliner is
    // even installed (see project_manager.pipeline_sync_setting); .available
    // is whether the binary genuinely exists. Both must hold, same as the
    // backend's own pipeline_sync_enabled() ANDs them (see
    // maybeWarnAboutOpenRelionGuis's identical fix, above).
    const overwriteBlockedByRelion = fromRelion
      && !(pipelineSyncState.enabled && pipelineSyncState.available);
    overwriteBtn.hidden = !hasRun || overwriteBlockedByRelion || overwriteBlockedByStatus;
    // Clone never touches the job it's cloning FROM -- it only reads its
    // field_values and opens a fresh, separately-numbered job -- so unlike
    // Overwrite it's safe even for a RELION-native (read-only) job or one
    // that's still running.
    cloneBtn.hidden = !hasRun;
    // Abort must cover "queued" too -- a SLURM job can sit queued in the
    // scheduler for hours (see job_runner.STATUS_QUEUED's own comment);
    // hiding Abort until it happens to start running would leave no way
    // to cancel it from the UI in the meantime.
    abortBtn.hidden = !hasRun || fromRelion || !isActiveStatus;
    // Mark Finished/Failed must ALSO block on "queued", not just
    // "running" -- set_status() has no current-status guard on the
    // backend at all (unlike Abort/Overwrite/Delete), so clicking either
    // on a still-queued SLURM job would desync this app's tracking from a
    // job that's actually still consuming allocation on the real cluster,
    // with nothing left to scancel it.
    markFinishedBtn.hidden = !hasRun || fromRelion || isActiveStatus || status === "completed";
    markFailedBtn.hidden = !hasRun || fromRelion || isActiveStatus || status === "failed";
    deleteBtn.hidden = !hasRun || fromRelion || isActiveStatus;
    // Alias/note are exempt from the RELION-native read-only treatment
    // everything else on this toolbar gets -- both are kept as a purely
    // local overlay for a RELION-native job (see job_runner.set_alias/
    // set_note, project_manager.set_relion_overlay), never written into
    // RELION's own files, so renaming or annotating one here can never
    // leave RELION's own record describing something untrue.
    noteBtn.hidden = false;
    jobNameDisplay.style.cursor = "";
    jobNameDisplay.title = fromRelion
      ? "Click to rename (RELION-US's own display name -- doesn't change RELION's own alias or job directory)"
      : "Click to rename (RELION's 'Alias' job action)";
    outputsTabBtn.hidden = !hasRun;
    // Run/Done (the bottom command-row) for a picking job: purely status
    // -driven, so it stays correct through every path that can change
    // currentRun.status -- a fresh Run, Continue, Done itself, Overwrite
    // (which closes and reopens this popup with the new run already
    // "running"), and a live "status" broadcast over the websocket (see
    // connectWebSocket's onmessage, which calls this same function).
    if (def.is_picker && runBtn) {
      runBtn.style.display = hasRun ? "none" : "";
      if (doneBtn) doneBtn.hidden = !hasRun || status !== "running";
    }
    refreshProgressTabVisibility();
    refreshCtfQcTabVisibility();
    refreshNoteRow();
  }
  refreshToolbarState();

  async function renameJob() {
    if (!currentRun) return;
    const newAlias = await promptDialog("Rename this job (leave blank to clear and revert to the plain job number):", currentRun.job_name);
    if (newAlias === null) return;
    try {
      const updated = await api(`/api/runs/${currentRun.run_id}`, {
        method: "PATCH",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ alias: newAlias }),
      });
      currentRun = { ...currentRun, ...updated };
      refreshToolbarState();
      refreshCommandCenter();
    } catch (err) {
      errorDialog("Could not rename job: " + err.message);
    }
  }
  jobNameDisplay.addEventListener("click", renameJob);

  noteBtn.addEventListener("click", async () => {
    if (!currentRun) {
      errorDialog("Run this job first, then add a note.");
      return;
    }
    const newNote = await promptDialog("Note for this job:", currentRun.note || "");
    if (newNote === null) return;
    try {
      const updated = await api(`/api/runs/${currentRun.run_id}`, {
        method: "PATCH",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ note: newNote }),
      });
      currentRun = { ...currentRun, ...updated };
      refreshNoteRow();
      refreshCommandCenter();
    } catch (err) {
      errorDialog("Could not save note: " + err.message);
    }
  });

  // Mark Finished / Mark Failed differ only in the status they set.
  async function markStatus(status) {
    if (!currentRun) return;
    try {
      const updated = await api(`/api/runs/${currentRun.run_id}`, {
        method: "PATCH",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ status }),
      });
      currentRun = { ...currentRun, ...updated };
      statusLine.textContent = `Status: ${status} (manually marked)`;
      statusLine.className = statusLineClass(status);
      refreshToolbarState();
      refreshCommandCenter();
    } catch (err) {
      errorDialog("Could not update status: " + err.message);
    }
  }
  markFinishedBtn.addEventListener("click", () => markStatus("completed"));
  markFailedBtn.addEventListener("click", () => markStatus("failed"));

  abortBtn.addEventListener("click", async () => {
    if (!currentRun) return;
    const ok = await confirmDialog(`Abort "${currentRun.job_name}"? The running process will be stopped.`, { confirmLabel: "Abort", danger: true });
    if (!ok) return;
    try {
      await api(`/api/runs/${currentRun.run_id}/abort`, { method: "POST" });
    } catch (err) {
      errorDialog("Could not abort: " + err.message);
    }
  });

  deleteBtn.addEventListener("click", async () => {
    if (!currentRun) return;
    const removeFiles = await confirmDialog(
      `Delete "${currentRun.job_name}"?\n\nThis removes it from the job history. Also move its output directory (${currentRun.cwd || "unknown path"}) to Trash? You can recover it later from Menu → 🗑 Trash, until it's permanently emptied from there.`,
      { confirmLabel: "Delete + move to Trash", danger: true }
    );
    // A single confirm covers both "delete the history entry" (always) and
    // "also move files to Trash" (what the danger-styled confirm button
    // means here, matching real RELION's own Delete-moves-to-Trash
    // behavior -- see project_manager.move_to_trash) -- Cancel aborts the
    // whole action rather than offering a third "delete history only"
    // click, keeping this to one dialog.
    if (!removeFiles) return;
    try {
      await api(`/api/runs/${currentRun.run_id}?remove_files=true`, { method: "DELETE" });
      if (ws) try { ws.close(); } catch (e) { /* noop */ }
      win.close();
      refreshCommandCenter();
    } catch (err) {
      errorDialog("Could not delete job: " + err.message);
    }
  });

  if (pickerBtn) {
    pickerBtn.addEventListener("click", () => {
      if (!currentRun) return;
      const kind = def.picker_kind;
      if (kind === "pickfilter") {
        openPickFilterTuner({ runId: currentRun.run_id, jobName: currentRun.job_name });
        return;
      }
      const sourceKey = kind === "spa" ? "fn_in" : kind === "excludetilts" ? "in_tiltseries" : "in_tomoset";
      const sourcePath = (currentRun.field_values || {})[sourceKey];
      if (!sourcePath) {
        const label = sourceKey === "fn_in" ? "input micrographs"
          : sourceKey === "in_tiltseries" ? "input tilt series STAR"
          : "input tomograms.star";
        errorDialog(`This job has no ${label} recorded to pick against.`);
        return;
      }
      if (kind === "excludetilts") {
        openExcludeTiltsEditor({ runId: currentRun.run_id, sourcePath });
      } else {
        openVisualizer({ runId: currentRun.run_id, kind, sourcePath });
      }
    });
  }

  if (selectPickerBtn) {
    selectPickerBtn.addEventListener("click", () => {
      if (!currentRun) return;
      openSelectClassPicker({ runId: currentRun.run_id });
    });
  }

  if (continueBtn) {
    continueBtn.addEventListener("click", async () => {
      if (!currentRun) return;
      continueBtn.disabled = true;
      try {
        const updated = await api(`/api/runs/${currentRun.run_id}/resume`, { method: "POST" });
        currentRun = updated;
        statusLine.textContent = `Status: ${updated.status}`;
        statusLine.className = statusLineClass(updated.status);
        refreshToolbarState();
        refreshCommandCenter();
      } catch (err) {
        errorDialog("Could not resume this picking session: " + err.message);
      } finally {
        continueBtn.disabled = false;
      }
    });
  }

  overwriteBtn.addEventListener("click", async () => {
    if (!currentRun) return;
    const cmdToRun = commandBox ? commandBox.value : "";
    // What happens to the old output is a Settings choice (read now, so a
    // change made since this popup opened is honoured).
    const toTrash = (await ensureGlobalSettings())["overwrite.old_job"] === "trash";
    const oldOutput = toTrash
      ? `This first moves everything in its output directory (${currentRun.cwd}) to Trash/ — restorable from the Trash window `
        + `once this job is deleted, or use "Clone as new job" there — and replaces any earlier trashed copy of this job number. It then re-runs into a fresh folder:`
      : `This first DELETES everything in its output directory (${currentRun.cwd}) `
        + `— results, iterations, logs, sub-folders — except job.star, note.txt and the pipeline files, then re-runs into it:`;
    const ok = await confirmDialog(
      `Overwrite "${currentRun.job_name}"? ${oldOutput}\n\n`
      + `${cmdToRun || "(custom job — reruns with the current field values)"}`,
      { confirmLabel: "Run (overwrite)", danger: !toTrash }
    );
    if (!ok) return;
    try {
      const payload = { internal_name: internalName, overwrite_run_id: currentRun.run_id };
      if (def.is_custom) payload.field_values = collectValues();
      else {
        payload.command = cmdToRun;
        payload.field_values = collectValues();
        payload.command_edited = !commandIsFromForm();
        // Lets the backend's own defensive rewrite (start_subprocess_job)
        // catch and fix a stale output dir in the command box -- e.g. left
        // over from before this popup's Recompute was fixed to track the
        // job being overwritten, or from a hand-edit -- rather than
        // silently running with whatever --o the text happens to say.
        payload.subdir = popupOutputSubdir;
        const slurmOptions = buildSlurmOptions();
        if (slurmOptions) payload.slurm = slurmOptions;
        Object.assign(payload, buildWaitOptions() || {});
      }
      const run = await api("/api/runs", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(payload),
      });
      // Close only after the run starts, so a failed overwrite leaves the
      // user's edited command and field values intact instead of destroyed.
      win.close();
      openJobPopup(internalName, displayName, run);
      refreshCommandCenter();
    } catch (err) {
      errorDialog("Could not start overwrite run: " + err.message);
    }
  });

  // Clone: a fresh job of this same type, pre-filled from this run's own
  // field_values, going through the normal Run path -- not Overwrite -- so
  // it gets its own newly-allocated job number and (if RELION sync is on)
  // actually registers in RELION's pipeline. Works for a RELION-native job
  // too (source: "relion"), which is the point: it's the supported way to
  // get an unregistered job's settings into a properly tracked, registrable
  // RELION-US run without touching the original.
  cloneBtn.addEventListener("click", async () => {
    if (!currentRun) return;
    if (currentRun.command_edited && !(await confirmDialog(
      `The command of "${currentRun.job_name}" was edited after it was drawn up from the form, so the form's `
      + `settings may differ from what actually ran. Clone starts from the form's values, not from the command `
      + `that ran. Check the settings in the new job against this job's command.`,
      { confirmLabel: "Clone anyway" }))) return;
    win.close();
    openJobPopup(internalName, displayName, null, { cloneFieldValues: currentRun.field_values || {} });
  });

  // --- Outputs tab: file listing, download, Clean / Harsh Clean --------
  const outputsContent = body.querySelector('[data-tab-content="outputs"]');

  // path -> "star" | "image" | "volume" | null (not previewable). Keyed off
  // extension only, same as the pre-existing .star check -- cheap and
  // matches every file this app or IsoNet2 actually produces (loss curves,
  // orthoslice/spectrum previews, predicted tomograms) without guessing at
  // file content. The volume extension set mirrors backend/viz.py's own
  // VOLUME_SUFFIXES exactly -- keep the two in sync if that set ever changes.
  function previewKindFor(path) {
    if (/\.(star|coords|csv)$/i.test(path)) return "star";    // tables: the same preview panel
    if (/\.(png|jpe?g|gif|webp)$/i.test(path)) return "image";
    if (/\.(mrc|mrcs|rec|st|ali)$/i.test(path)) return "volume";
    return null;
  }

  const PREVIEW_TITLES = { star: "Click to preview contents", image: "Click to preview image", volume: "Click to open in the tomogram viewer" };

  function renderOutputsList(files) {
    if (!files.length) {
      return '<div class="outputs-empty">No output files yet.</div>';
    }
    return `<div class="outputs-list">${files.map((f) => {
      const kind = previewKindFor(f.path);
      return `
      <div class="outputs-row" data-path="${escapeHtml(f.path)}" ${kind ? `data-preview-kind="${kind}"` : ""}
           ${f.reason ? `title="Pre-checked: ${escapeHtml(f.reason)}"` : ""}>
        <input type="checkbox" data-role="file-check" ${f.suggested ? "checked" : ""} />
        <span class="out-path${kind ? " out-path-previewable" : ""}"
              ${kind ? `data-role="preview" title="${PREVIEW_TITLES[kind]}"` : ""}
        >${escapeHtml(f.path)}</span>
        <span class="out-size">${formatBytes(f.size)}</span>
        ${/\.(mrc|rec|map)$/i.test(f.path)
          ? '<span class="out-3d" data-role="open3d" title="Open in the 3D volume viewer">🧊</span>' : ""}
        ${/\.coords$/i.test(f.path)
          ? '<span class="out-3d" data-role="open-picks" title="View these picks on their tomogram (the job\'s tomograms_std/) in the viewer; the other tomograms of the job are in its list">📍</span>' : ""}
        <span class="out-download" data-role="download" title="Download">⬇</span>
      </div>`;
    }).join("")}</div>`;
  }

  function wireOpen3dClicks(container) {
    container.querySelectorAll('[data-role="open3d"]').forEach((el) => {
      el.addEventListener("click", (e) => {
        e.stopPropagation();
        // an absolute path under the project, like the tomogram viewer gets
        openVolumeViewer(`${currentRun.cwd.replace(/\/+$/, "")}/${el.closest(".outputs-row").dataset.path}`);
      });
    });
  }

  // A DeepETPicker .coords file: show it on its tomogram, with the job's other tomograms and
  // their picks one pick away. Works while the job still runs (its coords/ gains a file per tomogram).
  function wireOpenPicksClicks(container) {
    container.querySelectorAll('[data-role="open-picks"]').forEach((el) => {
      el.addEventListener("click", (e) => {
        e.stopPropagation();
        const rel = el.closest(".outputs-row").dataset.path;            // e.g. coords/TS_001.coords
        const cut = rel.lastIndexOf("/");
        const dir = cut >= 0 ? rel.slice(0, cut) : "";
        const stem = rel.slice(cut + 1).replace(/\.coords$/i, "");
        const root = currentRun.cwd.replace(/\/+$/, "");
        openVisualizer(null, `${root}/tomograms_std`, { particles: dir ? `${root}/${dir}` : `${root}/${rel}`, tomo: stem });
      });
    });
  }

  function wireDownloadClicks(container) {
    container.querySelectorAll('[data-role="download"]').forEach((el) => {
      el.addEventListener("click", () => {
        const row = el.closest(".outputs-row");
        const url = `/api/runs/${currentRun.run_id}/files/download?path=${encodeURIComponent(row.dataset.path)}`;
        window.open(url, "_blank");
      });
    });
  }

  // Clicking a previewable filename (.star; an image like the loss curves /
  // orthoslice-spectrum PNGs IsoNet2's training/predict jobs write; or a
  // volume like a predicted tomogram -- not its checkbox, which is a
  // separate element and is never touched by this) opens/updates a preview
  // panel pinned to the bottom of the Outputs tab (star/image), or opens
  // the full tomogram viewer in its own window (volume -- an orthoslice
  // panel doesn't fit the same small bottom strip the way a single image
  // does, and the viewer already exists as its own popup).
  function wireStarPreviewClicks(container) {
    container.querySelectorAll('[data-role="preview"]').forEach((el) => {
      el.addEventListener("click", (e) => {
        e.stopPropagation();
        const row = el.closest(".outputs-row");
        const kind = row.dataset.previewKind;
        if (kind === "volume") {
          // currentRun.cwd is this job's own absolute output directory;
          // row.dataset.path is already relative to it (see
          // list_output_files/renderOutputsList) -- join them so
          // openVisualizer gets a path viz._safe can resolve regardless of
          // which project directory is currently open.
          openVisualizer(null, `${currentRun.cwd.replace(/\/+$/, "")}/${row.dataset.path}`);
        } else if (kind === "image") {
          openImagePreview(row.dataset.path);
        } else {
          openStarPreview(row.dataset.path);
        }
      });
    });
  }

  function starPreviewFieldRow(field) {
    const value = field.value === null || field.value === undefined ? "" : String(field.value);
    return `<tr><td class="star-kv-key">${escapeHtml(field.key)}</td><td class="star-kv-value">${escapeHtml(value)}</td></tr>`;
  }

  function starPreviewBlockHtml(block) {
    if (block.kind === "list") {
      return `
        <div class="star-block">
          <div class="star-block-name">${escapeHtml(block.name || "(unnamed block)")}</div>
          <table class="star-kv-table">${block.fields.map(starPreviewFieldRow).join("")}</table>
        </div>`;
    }
    const meta = block.total_rows === null || block.total_rows === undefined
      ? `first ${block.rows.length.toLocaleString()} rows (file too large to count)`
      : block.truncated
        ? `showing ${block.rows.length.toLocaleString()} of ${block.total_rows.toLocaleString()} rows`
        : `${block.total_rows.toLocaleString()} row${block.total_rows === 1 ? "" : "s"}`;
    return `
      <div class="star-block">
        <div class="star-block-name">${escapeHtml(block.name || "(unnamed block)")}<span class="star-block-meta">${meta}</span></div>
        <div class="star-table-scroll">
          <table class="star-loop-table">
            <thead><tr>${block.columns.map((c) => `<th>${escapeHtml(c)}</th>`).join("")}</tr></thead>
            <tbody>${block.rows.map((row) => `<tr>${row.map((v) => `<td>${v === null ? "" : escapeHtml(String(v))}</td>`).join("")}</tr>`).join("")}</tbody>
          </table>
        </div>
      </div>`;
  }

  async function openStarPreview(path) {
    const panel = outputsContent.querySelector('[data-role="star-preview-panel"]');
    if (!panel) return;
    const title = panel.querySelector('[data-role="star-preview-title"]');
    const bodyEl = panel.querySelector('[data-role="star-preview-body"]');
    panel.hidden = false;
    panel.classList.remove("collapsed");
    title.textContent = path;
    bodyEl.innerHTML = '<div class="outputs-empty">Loading…</div>';
    try {
      const data = await api(`/api/runs/${currentRun.run_id}/files/preview?path=${encodeURIComponent(path)}`);
      bodyEl.innerHTML = data.blocks.map(starPreviewBlockHtml).join("") || '<div class="outputs-empty">Empty file.</div>';
    } catch (err) {
      bodyEl.innerHTML = `<div class="outputs-empty">Could not preview file: ${escapeHtml(err.message)}</div>`;
    }
  }

  // Same panel as openStarPreview above, just an <img> instead of parsed
  // STAR tables -- no separate preview endpoint needed, the existing
  // download route already serves the right Content-Type for the browser
  // to render inline (an <img> tag doesn't honor Content-Disposition the
  // way a top-level navigation would, so "download" vs "inline" here is
  // purely which element is pointed at the same URL).
  function openImagePreview(path) {
    const panel = outputsContent.querySelector('[data-role="star-preview-panel"]');
    if (!panel) return;
    const title = panel.querySelector('[data-role="star-preview-title"]');
    const bodyEl = panel.querySelector('[data-role="star-preview-body"]');
    panel.hidden = false;
    panel.classList.remove("collapsed");
    title.textContent = path;
    const url = `/api/runs/${currentRun.run_id}/files/download?path=${encodeURIComponent(path)}`;
    bodyEl.innerHTML =
      `<div class="output-preview-image-wrap"><img class="output-preview-image" src="${escapeHtml(url)}" alt="${escapeHtml(path)}" /></div>`;
  }

  function wireStarPreviewPanel(container) {
    const panel = container.querySelector('[data-role="star-preview-panel"]');
    if (!panel) return;
    panel.querySelector('[data-role="star-preview-collapse-btn"]').addEventListener("click", () => {
      panel.classList.toggle("collapsed");
    });
    panel.querySelector('[data-role="star-preview-close-btn"]').addEventListener("click", () => {
      panel.hidden = true;
    });
  }

  const starPreviewPanelHtml = `
    <div class="star-preview-panel collapsed" data-role="star-preview-panel" hidden>
      <div class="star-preview-header">
        <span class="star-preview-title" data-role="star-preview-title"></span>
        <button class="btn" data-role="star-preview-collapse-btn" title="Collapse/expand">⇕</button>
        <button class="btn" data-role="star-preview-close-btn" title="Close preview">✕</button>
      </div>
      <div class="star-preview-body" data-role="star-preview-body"></div>
    </div>`;

  // ---- Progress tab (iterative jobs only) --------------------------------
  // Charts + class thumbnails from the run_it###_model.star files RELION
  // writes each iteration. Nothing is stored server-side; thumbnails are
  // rendered on demand from the MRCs RELION already wrote. Per the user's
  // request this is per-job togglable, with a user-defined thumbnail interval.
  const PROGRESS_POLL_MS = (globalSettings["progress.refresh_interval_s"] || 4) * 1000;

  function progressSupported() {
    return currentRun && (PROGRESS_JOB_TYPES.has(internalName) || isonetLossSupported() || isonetMaskSupported());
  }

  // IsoNet2's Denoise/Refine training jobs have no RELION iteration-STAR
  // scheme for progress.py's own PROGRESS_JOBS/supports_progress() to read
  // at all -- confirmed reading IsoNet2's own train.py: loss history lives
  // only in memory and is rendered straight to a PNG (loss_full.png for
  // Denoise's n2n, loss_top.png + loss_bottom.png for Refine's two-half
  // DuoNet), overwritten in place every "Checkpoint save interval" epochs;
  // no numeric log is ever written to disk for a real line chart. So this
  // is deliberately NOT added to PROGRESS_JOB_TYPES / backend PROGRESS_JOBS
  // (GET .../progress would just report supported:false forever for these,
  // and refreshProgress's own supported===false branch below would hide
  // the tab again the instant it tried) -- it's a wholly separate,
  // additive path that re-fetches and re-displays whichever loss PNG(s)
  // currently exist, using the Outputs tab's own file-listing/download
  // endpoints (no backend changes needed).
  function isonetLossSupported() {
    return currentRun && ISONET_LOSS_JOB_TYPES.has(internalName);
  }

  // Make Mask's Progress tab: a picture of the FIRST mask the job finishes,
  // over its tomogram, so a wrong patch size / density / std / z-crop can be
  // spotted and the job aborted while the other masks are still being made.
  // The backend draws it (mask_preview.py); like the loss curves it is shown
  // through the run's own file download, in the same split view with the
  // live output underneath.
  function isonetMaskSupported() {
    return currentRun && ISONET_MASK_JOB_TYPES.has(internalName);
  }

  // The Progress tab is a top/bottom split: charts/thumbnails above, the
  // classic scrolling RELION console (full stdout+stderr, see
  // appendOutputLine) below, divided by a drag-to-resize handle. Only this
  // one tab gets a live-output pane -- other tabs don't have anywhere this
  // naturally belongs, and duplicating it under all of them is exactly what
  // an earlier version of this did and was removed for (see the commit
  // removing the old always-visible output block).
  const PROGRESS_LIVE_OUTPUT_MIN_PX = 40;

  function wireProgressSplitter() {
    if (progressSplitCleanup) { progressSplitCleanup(); progressSplitCleanup = null; }
    const handle = progressContent.querySelector('[data-role="progress-split-handle"]');
    const bottom = progressContent.querySelector('[data-role="progress-live-output"]');
    const wrap = progressContent.querySelector('[data-role="progress-split-wrap"]');
    if (!handle || !bottom || !wrap) return;
    let dragging = false;
    let startY = 0;
    let startHeight = 0;
    function onMove(e) {
      if (!dragging) return;
      const delta = startY - e.clientY;   // dragging up grows the bottom pane
      const maxHeight = Math.max(PROGRESS_LIVE_OUTPUT_MIN_PX, wrap.clientHeight - 80);
      const next = Math.min(maxHeight, Math.max(PROGRESS_LIVE_OUTPUT_MIN_PX, startHeight + delta));
      bottom.style.height = `${next}px`;
    }
    function onUp() {
      if (!dragging) return;
      dragging = false;
      handle.classList.remove("dragging");
      document.body.style.userSelect = "";
    }
    function onDown(e) {
      dragging = true;
      startY = e.clientY;
      startHeight = bottom.getBoundingClientRect().height;
      handle.classList.add("dragging");
      document.body.style.userSelect = "none";
      e.preventDefault();
    }
    handle.addEventListener("mousedown", onDown);
    window.addEventListener("mousemove", onMove);
    window.addEventListener("mouseup", onUp);
    progressSplitCleanup = () => {
      handle.removeEventListener("mousedown", onDown);
      window.removeEventListener("mousemove", onMove);
      window.removeEventListener("mouseup", onUp);
    };
  }

  // IsoNet2's Denoise/Refine loss-curve view: the same top/bottom split +
  // live-output pane + drag handle as the RELION shell below (still useful
  // here -- you generally want to watch training stdout alongside the
  // curve), just without the RELION-specific "every N iterations"/
  // iteration-picker controls, which have no meaning for a single
  // continuously-overwritten PNG.
  function renderIsonetLossShell() {
    progressContent.innerHTML = `
      <div class="progress-split-wrap" data-role="progress-split-wrap">
        <div class="progress-split-top">
          <div class="progress-controls">
            <label class="progress-check" title="Turn off to stop polling this job entirely.">
              <input type="checkbox" data-role="prog-enabled" ${progressState.enabled ? "checked" : ""} /> Live progress
            </label>
            <span class="progress-status" data-role="prog-status"></span>
          </div>
          <div data-role="prog-body"></div>
        </div>
        <div class="progress-split-handle" data-role="progress-split-handle" title="Drag to resize"></div>
        <div class="progress-live-output" data-role="progress-live-output">
          <div class="progress-live-output-header">Live output</div>
          <div class="progress-live-output-body" data-role="progress-live-output-body"></div>
        </div>
      </div>
    `;
    progressContent.querySelector('[data-role="prog-enabled"]').addEventListener("change", (e) => {
      progressState.enabled = e.target.checked;
      if (progressState.enabled) refreshProgress();
      else { stopProgressPolling(); renderProgressBody(); }
    });
    wireProgressSplitter();
  }

  function renderProgressShell() {
    if (isonetLossSupported() || isonetMaskSupported()) { renderIsonetLossShell(); return; }
    progressContent.innerHTML = `
      <div class="progress-split-wrap" data-role="progress-split-wrap">
        <div class="progress-split-top">
          <div class="progress-controls">
            <label class="progress-check" title="Turn off to stop polling this job entirely — no charts, no thumbnails, no extra work.">
              <input type="checkbox" data-role="prog-enabled" ${progressState.enabled ? "checked" : ""} /> Live progress
            </label>
            <label class="progress-num" title="Spacing of the iterations offered below, e.g. 5 lists iteration 1, 5, 10, 15… (the latest iteration is always included too).">
              Every
              <input type="number" data-role="prog-every" min="1" max="99" value="${progressState.everyN}" /> it
            </label>
            <label class="progress-select" title="Which iteration's class images to show below. Pick an earlier one to compare against the latest — while a run keeps going, your pick stays put unless you switch it back to Latest.">
              Iteration
              <select data-role="prog-iter-select"></select>
            </label>
            <span class="progress-status" data-role="prog-status"></span>
          </div>
          <div data-role="prog-body"></div>
        </div>
        <div class="progress-split-handle" data-role="progress-split-handle" title="Drag to resize"></div>
        <div class="progress-live-output" data-role="progress-live-output">
          <div class="progress-live-output-header">Live output</div>
          <div class="progress-live-output-body" data-role="progress-live-output-body"></div>
        </div>
      </div>
    `;
    progressContent.querySelector('[data-role="prog-enabled"]').addEventListener("change", (e) => {
      progressState.enabled = e.target.checked;
      if (progressState.enabled) refreshProgress();
      else { stopProgressPolling(); renderProgressBody(); }
    });
    progressContent.querySelector('[data-role="prog-every"]').addEventListener("change", (e) => {
      progressState.everyN = Math.max(1, parseInt(e.target.value, 10) || 1);
      e.target.value = progressState.everyN;
      try { localStorage.setItem(PROGRESS_EVERY_N_KEY, String(progressState.everyN)); } catch (err) { /* noop */ }
      renderProgressBody();
    });
    progressContent.querySelector('[data-role="prog-iter-select"]').addEventListener("change", (e) => {
      progressState.selectedIteration = e.target.value === "latest" ? "latest" : parseInt(e.target.value, 10);
      renderProgressBody();
    });
    wireProgressSplitter();
  }

  // Populates the iteration <select> from the current d.iterations (already
  // fetched with the summary poll — no extra request just to list them),
  // spaced by "Every N it" but always keeping the true latest as an option
  // regardless of N, so a fresh iteration is never filtered out of reach.
  function renderIterationOptions(d) {
    const select = progressContent.querySelector('[data-role="prog-iter-select"]');
    if (!select) return;
    const latestIt = effectiveLatestIteration(d);
    const shown = d.iterations
      .map((p) => p.iteration)
      .filter((it) => it === latestIt || (it % progressState.everyN === 0 && it <= latestIt))
      .sort((a, b) => b - a);
    select.innerHTML = [`<option value="latest">Latest (iteration ${latestIt})</option>`]
      .concat(shown.filter((it) => it !== latestIt).map((it) => `<option value="${it}">iteration ${it}</option>`))
      .join("");
    const wanted = progressState.selectedIteration === "latest" ? "latest" : String(progressState.selectedIteration);
    // The previously picked iteration may have fallen out of the (re-spaced)
    // list -- fall back to Latest rather than leave the picker showing
    // nothing selected.
    select.value = wanted;
    if (select.value !== wanted) {
      progressState.selectedIteration = "latest";
      select.value = "latest";
    }
  }

  function thumbGridHtml(iteration, classes) {
    return `<div class="thumb-grid">` + classes.map((k) => `
      <figure class="thumb">
        <img loading="lazy" alt="Class ${k.index}, iteration ${iteration}"
             src="/api/runs/${encodeURIComponent(currentRun.run_id)}/progress/thumbnail?reference=${encodeURIComponent(k.reference)}" />
        <figcaption>#${k.index} · ${(k.distribution * 100).toFixed(0)}%${
          k.resolution_A != null ? ` · ${k.resolution_A.toFixed(1)} Å` : ""}</figcaption>
      </figure>`).join("") + `</div>`;
  }

  // Fetches (and caches) one specific iteration's full class breakdown --
  // the latest iteration never needs this, its classes already came along
  // with the summary poll (d.latest).
  async function fetchIterationClasses(iteration) {
    if (progressState.iterationCache[iteration]) return progressState.iterationCache[iteration];
    const data = await api(`/api/runs/${currentRun.run_id}/progress/iteration/${iteration}`);
    progressState.iterationCache[iteration] = data;
    return data;
  }

  // Cache-busting matters here specifically: the filename never changes
  // between checkpoints (IsoNet2 overwrites loss_full.png/loss_top.png/
  // loss_bottom.png in place every save interval), and the download
  // endpoint sets no Cache-Control (main.py's download_run_file is a plain
  // FileResponse) -- without ?t=mtime a poll that finds a newer file on
  // disk would still show the browser's cached copy of the old one.
  function renderIsonetLossBody(host, statusEl) {
    if (!progressState.enabled) {
      host.innerHTML = '<div class="progress-empty">Live progress is off for this job.</div>';
      if (statusEl) statusEl.textContent = "";
      return;
    }
    const files = progressState.isonetLossFiles || [];
    if (!files.length) {
      host.innerHTML = '<div class="progress-empty">Waiting for the first loss curve — written every '
        + '"Checkpoint save interval" epochs, once training has completed at least one.</div>';
      if (statusEl) statusEl.textContent = "";
      return;
    }
    if (statusEl) {
      const newest = files.reduce((a, b) => (b.mtime > a.mtime ? b : a));
      statusEl.textContent = `updated ${new Date(newest.mtime * 1000).toLocaleTimeString()}`;
    }
    host.innerHTML = files.map((f) => `
      <div class="progress-section">
        <h4>${escapeHtml(f.path)}</h4>
        <img class="isonet-loss-image"
             src="/api/runs/${currentRun.run_id}/files/download?path=${encodeURIComponent(f.path)}&t=${f.mtime}"
             alt="${escapeHtml(f.path)}" />
      </div>`).join("");
  }

  function renderMaskPreviewBody(host, statusEl) {
    if (!progressState.enabled) {
      host.innerHTML = '<div class="progress-empty">Live progress is off for this job.</div>';
      if (statusEl) statusEl.textContent = "";
      return;
    }
    const d = progressState.maskPreview;
    if (statusEl) statusEl.textContent = "";
    if (d && d.error) {
      host.innerHTML = `<div class="progress-empty">${escapeHtml(d.error)}</div>`;
      return;
    }
    if (!d || !d.available) {
      host.innerHTML = '<div class="progress-empty">Waiting for the first mask — each one takes a while. '
        + 'It will appear here as soon as it is finished, so you can check the settings and abort if it looks wrong.</div>';
      return;
    }
    const total = d.masks_total ? ` of ${d.masks_total}` : "";
    if (statusEl) statusEl.textContent = `${d.masks_done}${total} masks finished`;
    const facts = [`mask covers ${d.mask_percent}% of the volume`, ...(d.settings || [])].map(escapeHtml).join(" · ");
    host.innerHTML = `
      <div class="progress-section">
        <h4>First mask — ${escapeHtml(d.mask)}</h4>
        <div class="progress-empty" style="font-style:normal;padding:2px 0 6px">${facts}</div>
        <img class="isonet-loss-image"
             src="/api/runs/${currentRun.run_id}/files/download?path=${encodeURIComponent(d.file)}&t=${d.mtime}"
             alt="First mask over its tomogram" />
        <div class="progress-empty">Green: kept by the mask, outlined in yellow. If it keeps too much, too little or the
          wrong parts, <b>Abort</b>, change the settings (patch size, density %, std %, z-crop) and run again.
          ${d.note ? "<br>" + escapeHtml(d.note) : ""}</div>
      </div>`;
  }

  async function renderProgressBody() {
    const host = progressContent.querySelector('[data-role="prog-body"]');
    const statusEl = progressContent.querySelector('[data-role="prog-status"]');
    if (!host) return;
    if (isonetMaskSupported()) { renderMaskPreviewBody(host, statusEl); return; }
    if (isonetLossSupported()) { renderIsonetLossBody(host, statusEl); return; }
    if (!progressState.enabled) {
      host.innerHTML = '<div class="progress-empty">Live progress is off for this job.</div>';
      if (statusEl) statusEl.textContent = "";
      return;
    }
    const d = progressState.data;
    if (!d || !d.available) {
      host.innerHTML = '<div class="progress-empty">Waiting for the first iteration…</div>';
      return;
    }
    renderIterationOptions(d);

    const targetIteration = progressState.selectedIteration === "latest"
      ? effectiveLatestIteration(d) : progressState.selectedIteration;
    let shown;
    if (targetIteration === d.latest.iteration) {
      shown = d.latest;
    } else {
      // Only flash "Loading…" for an iteration not fetched yet; a cached one
      // (the usual case while polling an Every-N grid) swaps in instantly.
      if (!progressState.iterationCache[targetIteration]) {
        host.innerHTML = '<div class="progress-empty">Loading iteration…</div>';
      }
      try {
        shown = await fetchIterationClasses(targetIteration);
      } catch (err) {
        host.innerHTML = `<div class="progress-empty">Could not load iteration ${targetIteration}: ${escapeHtml(err.message)}</div>`;
        return;
      }
    }

    if (statusEl) {
      statusEl.textContent = `iteration ${shown.iteration}` +
        (d.dimensionality ? ` · ${d.dimensionality}D` : "") +
        (d.nr_classes ? ` · ${d.nr_classes} class${d.nr_classes === 1 ? "" : "es"}` : "");
    }
    const is3D = d.dimensionality === 3;
    const showOrientation = ORIENTATION_JOB_TYPES.has(internalName);
    host.innerHTML = `
      <div class="progress-chart-grid">
        <div class="progress-section"><h4>Resolution by iteration</h4><div data-role="chart-res"></div></div>
        <div class="progress-section"><h4>Angular sampling accuracy by iteration</h4><div data-role="chart-acc-rot"></div></div>
        <div class="progress-section"><h4>Translational sampling accuracy by iteration</h4><div data-role="chart-acc-trans"></div></div>
        <div class="progress-section"><h4>Particles per class (iteration ${shown.iteration})</h4><div data-role="chart-dist"></div></div>
      </div>
      <div class="progress-section"><h4>${is3D ? "Class volumes (central slice)" : "Class averages"}</h4><div data-role="thumbs"></div></div>
      ${showOrientation ? `
      <div class="progress-section">
        <h4>Viewing-direction distribution</h4>
        <div class="progress-controls" style="border-bottom:none;margin-bottom:4px;padding:0 0 6px;">
          <button class="btn" data-role="orient-btn">Generate from most recent completed iteration</button>
          <span class="progress-status" data-role="orient-status"></span>
        </div>
        <div data-role="orient-body"></div>
      </div>` : ""}
    `;
    drawResolutionChart(host.querySelector('[data-role="chart-res"]'), d.iterations);
    drawAccuracyChart(host.querySelector('[data-role="chart-acc-rot"]'), d.iterations, {
      key: "accuracy_rotation_deg", label: "Rotational accuracy", unit: "°", color: "s1",
    });
    drawAccuracyChart(host.querySelector('[data-role="chart-acc-trans"]'), d.iterations, {
      key: "accuracy_translation_A", label: "Translational accuracy", unit: " Å", color: "s2",
    });
    drawClassDistributionChart(host.querySelector('[data-role="chart-dist"]'), shown.classes);
    host.querySelector('[data-role="thumbs"]').innerHTML = thumbGridHtml(shown.iteration, shown.classes);

    if (showOrientation) {
      const orientBody = host.querySelector('[data-role="orient-body"]');
      const orientStatus = host.querySelector('[data-role="orient-status"]');
      const orientBtn = host.querySelector('[data-role="orient-btn"]');
      // Already fetched once this popup session (e.g. switching tabs and
      // back) -- show it again without another expensive parse; the button
      // still works to re-fetch (a still-running job may have moved on to
      // a newer completed iteration since).
      if (progressState.orientationData) {
        renderOrientationPlot(orientBody, orientStatus, progressState.orientationData);
      }
      orientBtn.addEventListener("click", async () => {
        orientBtn.disabled = true;
        orientStatus.textContent = "Reading particle orientations…";
        orientBody.innerHTML = "";
        try {
          const data = await api(`/api/runs/${currentRun.run_id}/orientation-distribution`);
          progressState.orientationData = data;
          renderOrientationPlot(orientBody, orientStatus, data);
        } catch (err) {
          orientStatus.textContent = "";
          orientBody.innerHTML = `<div class="progress-empty">Could not read orientations: ${escapeHtml(err.message)}</div>`;
        } finally {
          orientBtn.disabled = false;
        }
      });
    }
  }

  function renderOrientationPlot(body, statusEl, data) {
    if (!data.available) {
      statusEl.textContent = "";
      body.innerHTML = orientationUnavailableHtml(data);
      return;
    }
    statusEl.textContent = orientationStatusText(data);
    drawOrientationHeatmap(body, data);
  }

  function stopProgressPolling() {
    if (progressTimer) { clearTimeout(progressTimer); progressTimer = null; }
  }

  async function refreshProgress() {
    stopProgressPolling();
    if (!progressSupported() || !progressState.enabled) { await renderProgressBody(); return; }
    if (isonetMaskSupported()) {
      try {
        progressState.maskPreview = await api(`/api/runs/${currentRun.run_id}/mask-preview`);
        await renderProgressBody();
      } catch (err) {
        const host = progressContent.querySelector('[data-role="prog-body"]');
        if (host) host.innerHTML = `<div class="progress-empty">Could not read progress: ${escapeHtml(err.message)}</div>`;
      }
      if (currentRun && !["completed", "failed", "aborted"].includes(currentRun.status)
          && progressState.enabled) {
        progressTimer = setTimeout(refreshProgress, PROGRESS_POLL_MS);
      }
      return;
    }
    if (isonetLossSupported()) {
      // No .../progress call here on purpose -- that endpoint's own
      // supported===false branch below would hide this tab right back,
      // since progress.py's PROGRESS_JOBS deliberately doesn't (and
      // shouldn't) know about these job types. Reuses the plain file
      // listing the Outputs tab already uses; no dedicated endpoint needed.
      try {
        const listing = await api(`/api/runs/${currentRun.run_id}/files`);
        progressState.isonetLossFiles = (listing.files || []).filter((f) => ISONET_LOSS_FILES.has(f.path));
        await renderProgressBody();
      } catch (err) {
        const host = progressContent.querySelector('[data-role="prog-body"]');
        if (host) host.innerHTML = `<div class="progress-empty">Could not read progress: ${escapeHtml(err.message)}</div>`;
      }
      if (currentRun && !["completed", "failed", "aborted"].includes(currentRun.status)
          && progressState.enabled) {
        progressTimer = setTimeout(refreshProgress, PROGRESS_POLL_MS);
      }
      return;
    }
    try {
      const d = await api(`/api/runs/${currentRun.run_id}/progress`);
      progressState.data = d;
      if (d.supported === false) {
        progressTabBtn.hidden = true;
        return;
      }
      await renderProgressBody();
    } catch (err) {
      const host = progressContent.querySelector('[data-role="prog-body"]');
      if (host) host.innerHTML = `<div class="progress-empty">Could not read progress: ${escapeHtml(err.message)}</div>`;
    }
    // Keep polling until the job reaches a terminal status. Checking only
    // for "running" here used to stall polling for good: a fresh run's
    // very first poll can land while currentRun.status is still "pending"
    // -- start_subprocess_job returns (and this poll fires right after)
    // before its asyncio.create_task(_run_subprocess(...)) gets to flip
    // status to "running" (job_runner.py) -- and that one poll (0 files
    // yet) would render empty and never get scheduled again. "pending" is
    // just as much "still going" as "running" for polling purposes.
    if (currentRun && !["completed", "failed", "aborted"].includes(currentRun.status)
        && progressState.enabled) {
      progressTimer = setTimeout(refreshProgress, PROGRESS_POLL_MS);
    }
  }

  function refreshProgressTabVisibility() {
    const supported = progressSupported();
    progressTabBtn.hidden = !supported;
    if (supported && !progressContent.dataset.built) {
      progressContent.dataset.built = "1";
      renderProgressShell();
      refreshProgress();
    }
  }

  // Charts are drawn with resolved theme colours, so repaint them on a switch.
  const onThemeChange = () => {
    if (progressContent.dataset.built) renderProgressBody();
    if (ctfQcContent.dataset.built) renderCtfQcBody();
  };
  document.addEventListener("relion-us-theme-changed", onThemeChange);

  // --- CTF QC tab (Ctffind only) ------------------------------------------
  // End-of-job only, unlike the Progress tab's live polling: RELION itself
  // only writes micrographs_ctf.star/power_spectra_fits.star once, when the
  // whole job finishes (see backend/ctf_qc.py's module docstring) -- so this
  // is a single fetch, not a poll loop.
  function ctfQcSupported() {
    return currentRun && CTF_QC_JOB_TYPES.has(internalName);
  }

  function renderCtfQcShell() {
    ctfQcContent.innerHTML = `
      <div class="progress-controls">
        <label class="progress-num" title="How many of the worst-fitting micrographs to show thumbnails for. Keeps the grid usable on a project with thousands of micrographs.">
          Show worst
          <input type="number" data-role="ctfqc-worst-n" min="1" max="200" value="${ctfQcState.worstN}" /> of them
        </label>
        <span class="progress-status" data-role="ctfqc-status"></span>
      </div>
      <div data-role="ctfqc-body"><div class="progress-empty">Loading…</div></div>
    `;
    ctfQcContent.querySelector('[data-role="ctfqc-worst-n"]').addEventListener("change", (e) => {
      ctfQcState.worstN = Math.max(1, parseInt(e.target.value, 10) || 12);
      e.target.value = ctfQcState.worstN;
      renderCtfQcBody();
    });
  }

  function ctfThumbGridHtml(micrographs) {
    return `<div class="thumb-grid">` + micrographs.map((m) => `
      <figure class="thumb">
        <img loading="lazy" alt="${escapeHtml(m.name)}"
             src="/api/runs/${encodeURIComponent(currentRun.run_id)}/ctf-qc/thumbnail?reference=${encodeURIComponent(m.ctf_image)}" />
        <figcaption title="${escapeHtml(m.name)}">${
          m.max_resolution_A != null ? `${m.max_resolution_A.toFixed(1)} Å` : "?"}${
          m.defocus_u != null ? ` · ${(m.defocus_u / 10000).toFixed(2)} µm` : ""}</figcaption>
      </figure>`).join("") + `</div>`;
  }

  function renderCtfQcBody() {
    const host = ctfQcContent.querySelector('[data-role="ctfqc-body"]');
    const statusEl = ctfQcContent.querySelector('[data-role="ctfqc-status"]');
    if (!host) return;
    const d = ctfQcState.data;
    if (!d || !d.available) {
      host.innerHTML = '<div class="progress-empty">Not available until the job finishes — RELION only writes its CTF summary once, at the end of the run.</div>';
      if (statusEl) statusEl.textContent = "";
      return;
    }
    if (statusEl) statusEl.textContent = `${d.count} micrograph${d.count === 1 ? "" : "s"}`;

    host.innerHTML = `
      <div class="progress-chart-grid">
        <div class="progress-section"><h4>Defocus by micrograph</h4><div data-role="chart-defocus"></div></div>
        <div class="progress-section"><h4>Max resolution (CTF fit)</h4><div data-role="chart-maxres"></div></div>
        <div class="progress-section"><h4>Astigmatism</h4><div data-role="chart-astig"></div></div>
        <div class="progress-section"><h4>Figure of merit</h4><div data-role="chart-fom"></div></div>
      </div>
      <div class="progress-section"><h4 data-role="worst-title"></h4><div data-role="ctfqc-thumbs"></div></div>
    `;
    const mics = d.micrographs;
    drawDefocusTrendChart(host.querySelector('[data-role="chart-defocus"]'), mics);
    drawHistogramChart(host.querySelector('[data-role="chart-maxres"]'), mics.map((m) => m.max_resolution_A), { unit: "Å", color: "s1" });
    drawHistogramChart(host.querySelector('[data-role="chart-astig"]'), mics.map((m) => m.astigmatism), { unit: "Å", color: "s2" });
    drawHistogramChart(host.querySelector('[data-role="chart-fom"]'), mics.map((m) => m.fom), { unit: "", color: "s1" });

    const n = Math.min(ctfQcState.worstN, mics.length);
    host.querySelector('[data-role="worst-title"]').textContent =
      `Worst ${n} of ${mics.length} by CTF fit resolution`;
    const worst = mics
      .filter((m) => m.max_resolution_A != null)
      .slice()
      .sort((a, b) => b.max_resolution_A - a.max_resolution_A)
      .slice(0, n);
    host.querySelector('[data-role="ctfqc-thumbs"]').innerHTML = worst.length
      ? ctfThumbGridHtml(worst)
      : '<div class="progress-empty">No CTF fit resolution reported.</div>';
  }

  async function refreshCtfQc() {
    if (!ctfQcSupported()) { renderCtfQcBody(); return; }
    try {
      ctfQcState.data = await api(`/api/runs/${currentRun.run_id}/ctf-qc`);
      if (ctfQcState.data.supported === false) { ctfQcTabBtn.hidden = true; return; }
      renderCtfQcBody();
    } catch (err) {
      const host = ctfQcContent.querySelector('[data-role="ctfqc-body"]');
      if (host) host.innerHTML = `<div class="progress-empty">Could not read CTF QC data: ${escapeHtml(err.message)}</div>`;
    }
  }

  function refreshCtfQcTabVisibility() {
    const supported = ctfQcSupported();
    ctfQcTabBtn.hidden = !supported;
    if (!supported) return;
    if (!ctfQcContent.dataset.built) {
      ctfQcContent.dataset.built = "1";
      renderCtfQcShell();
      refreshCtfQc();
    } else if (!(ctfQcState.data && ctfQcState.data.available)) {
      // RELION only writes its CTF summary once, at the very end (see
      // ctf_qc.py's module docstring) -- there's no live polling loop here
      // the way Progress has. If this tab first built while the job was
      // still running (or hadn't started), the one-time build above never
      // checks again on its own. refreshToolbarState() calls this on every
      // status transition, including the websocket's "completed" message --
      // that's a cheap opportunity to look again, since read_ctf_qc's
      // not-yet-available path is just two Path.is_file() checks, not a
      // real read.
      refreshCtfQc();
    }
  }

  async function loadOutputsTab() {
    if (!currentRun) return;
    outputsContent.innerHTML = '<div class="outputs-empty">Loading…</div>';
    try {
      const { files } = await api(`/api/runs/${currentRun.run_id}/files`);
      outputsContent.innerHTML = `
        <div class="outputs-toolbar">
          <button class="btn" data-role="clean-btn">🧹 Clean</button>
          <button class="btn danger" data-role="harsh-clean-btn">🔥 Harsh Clean</button>
          <button class="btn" data-role="download-selected-btn">⬇ Download selected as .zip</button>
        </div>
        ${renderOutputsList(files)}
        ${starPreviewPanelHtml}
      `;
      wireDownloadClicks(outputsContent);
      wireOpen3dClicks(outputsContent);
      wireOpenPicksClicks(outputsContent);
      wireStarPreviewClicks(outputsContent);
      wireStarPreviewPanel(outputsContent);

      outputsContent.querySelector('[data-role="download-selected-btn"]').addEventListener("click", () => {
        const paths = Array.from(outputsContent.querySelectorAll('[data-role="file-check"]:checked'))
          .map((cb) => cb.closest(".outputs-row").dataset.path);
        if (!paths.length) { errorDialog("Check at least one file first."); return; }
        const qs = paths.map((p) => `path=${encodeURIComponent(p)}`).join("&");
        window.open(`/api/runs/${currentRun.run_id}/files/zip?${qs}`, "_blank");
      });

      async function runClean(harsh) {
        const { files: candidates } = await api(`/api/runs/${currentRun.run_id}/files?harsh=${harsh}`);
        outputsContent.innerHTML = `
          <p style="color:var(--text-dim);font-size:11px;">
            ${harsh ? "Harsh" : "Gentle"} clean review — a suggested selection is pre-checked
            (generic housekeeping patterns${harsh ? " + files over 100 MB" : ""}; see the Outputs
            tab docs). Nothing is deleted until you review and confirm below.
          </p>
          ${renderOutputsList(candidates)}
          <div class="outputs-toolbar" style="margin-top:8px;">
            <button class="btn danger" data-role="confirm-delete-btn">Delete checked files</button>
            <button class="btn" data-role="cancel-clean-btn">Cancel</button>
          </div>
          ${starPreviewPanelHtml}
        `;
        wireDownloadClicks(outputsContent);   // the review list has ⬇ links too
        wireOpen3dClicks(outputsContent);
        wireOpenPicksClicks(outputsContent);
        wireStarPreviewClicks(outputsContent);
        wireStarPreviewPanel(outputsContent);
        outputsContent.querySelector('[data-role="cancel-clean-btn"]').addEventListener("click", loadOutputsTab);
        outputsContent.querySelector('[data-role="confirm-delete-btn"]').addEventListener("click", async () => {
          const paths = Array.from(outputsContent.querySelectorAll('[data-role="file-check"]:checked'))
            .map((cb) => cb.closest(".outputs-row").dataset.path);
          if (!paths.length) { errorDialog("Nothing checked — nothing to delete."); return; }
          const ok = await confirmDialog(`Delete ${paths.length} file(s)? This cannot be undone.`, { confirmLabel: "Delete", danger: true });
          if (!ok) return;
          try {
            await api(`/api/runs/${currentRun.run_id}/files/delete`, {
              method: "POST",
              headers: { "Content-Type": "application/json" },
              body: JSON.stringify({ relative_paths: paths }),
            });
          } catch (err) {
            errorDialog("Could not delete files: " + err.message);
          }
          loadOutputsTab();
        });
      }

      outputsContent.querySelector('[data-role="clean-btn"]').addEventListener("click", () => runClean(false));
      outputsContent.querySelector('[data-role="harsh-clean-btn"]').addEventListener("click", () => runClean(true));
    } catch (err) {
      outputsContent.innerHTML = `<div class="outputs-empty">Could not load output files: ${escapeHtml(err.message)}</div>`;
    }
  }

  // --- Collapse / Close ------------------------------------------------
  toolbar.querySelector('[data-action="collapse"]').addEventListener("click", () => win.minimize());
  toolbar.querySelector('[data-action="close"]').addEventListener("click", () => win.close());

  // --- Run / live status -------------------------------------------------

  function connectWebSocket(runId) {
    // Close any socket already attached to this popup before opening another.
    if (ws) { try { ws.close(); } catch (e) { /* already closed */ } ws = null; }
    const proto = location.protocol === "https:" ? "wss" : "ws";
    ws = new WebSocket(`${proto}://${location.host}/ws/runs/${runId}`);
    ws.onmessage = (evt) => {
      const msg = JSON.parse(evt.data);
      if (msg.type === "stdout") {
        // The backend says this once a waiting job's dependencies are done.
        if (currentRun && msg.line.startsWith("[RELION-US] Waited for")) currentRun.waiting = false;
        appendOutputLine(msg.line, false, !!msg.replace);
      } else if (msg.type === "stderr") appendOutputLine(msg.line, true, !!msg.replace);
      else if (msg.type === "status") {
        if (currentRun && msg.status !== "queued") currentRun.waiting = false;
        statusLine.textContent = `Status: ${msg.status}` +
          (msg.status === "queued" && waitingOn(currentRun) ? ` — waiting for ${waitingOn(currentRun)}` : "") +
          (msg.exit_code !== undefined && msg.exit_code !== null ? ` (exit ${msg.exit_code})` : "");
        statusLine.className = statusLineClass(msg.status);
        if (currentRun) currentRun.status = msg.status;
        refreshToolbarState();
        refreshCommandCenter();
      } else if (msg.type === "error") {
        appendOutputLine(msg.line, true);
      } else if (msg.type === "slurm_array_progress") {
        // SLURM array runs (issue #52) poll all N tasks and broadcast
        // this every interval regardless of whether the OVERALL status
        // changed -- keeps the popup's own status line showing live
        // per-task progress ("3/5 tasks done") between the real "status"
        // transitions (queued -> running -> completed/failed).
        if (currentRun) currentRun.slurm_array_task_states = msg.slurm_array_task_states;
        const states = Object.values(msg.slurm_array_task_states || {});
        const done = states.filter((s) => s === "completed" || s === "failed" || s === "aborted").length;
        statusLine.textContent = `Status: ${currentRun ? currentRun.status : "running"} (${done}/${states.length} tasks done)`;
        statusLine.className = statusLineClass(currentRun ? currentRun.status : "running");
      }
    };
    ws.onerror = () => appendOutputLine("[websocket error]", true);
  }

  if (isReopen) {
    // Reopening history: don't offer a bare "Run" (that's what Overwrite,
    // in the toolbar, is for — re-running into the SAME job explicitly).
    // Show status/output immediately instead.
    const commandRow = body.querySelector('[data-role="command-row"]');
    if (commandRow) {
      commandRow.querySelector('[data-role="run-btn"]').style.display = "none";
      // Already a real run -- nothing left to "save for later" (issue #73).
      if (saveDraftBtn) saveDraftBtn.style.display = "none";
    }
    // Keep the SLURM row available (unchecked, same as a fresh job) only
    // if THIS run was originally submitted to SLURM -- otherwise Overwrite
    // would offer an option that never applied to this job. Fully hide it
    // for a run that ran locally. Without this, Overwrite (below) would
    // silently rerun a SLURM job as a plain local subprocess with no
    // indication the execution target changed.
    if (slurmRow && !currentRun.slurm_job_id) slurmRow.style.display = "none";
    statusLine.textContent = `Status: ${currentRun.status}`
      + (waitingOn(currentRun) ? ` — waiting for ${waitingOn(currentRun)}` : "");
    statusLine.className = statusLineClass(currentRun.status);
    renderEditedNote(currentRun);
    connectWebSocket(currentRun.run_id);
  } else {
    runBtn.addEventListener("click", async () => {
      if (currentRun) return;   // already started; re-running is Overwrite's job
      runBtn.disabled = true;
      statusLine.textContent = "Starting…";
      statusLine.className = "status-line";
      try {
        const payload = { internal_name: internalName };
        if (def.is_custom) {
          payload.field_values = collectValues();
        } else {
          payload.command = commandBox.value;
          payload.field_values = collectValues();
          payload.command_edited = !commandIsFromForm();
          // Tell the backend which <JobDir>/jobNNN this command's --o targets,
          // so it creates/tracks that dir and can renumber if it was taken.
          payload.subdir = popupOutputSubdir;
          const slurmOptions = buildSlurmOptions();
          if (slurmOptions) payload.slurm = slurmOptions;
          Object.assign(payload, buildWaitOptions() || {});
        }
        const run = await api("/api/runs", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify(payload),
        });
        currentRun = run;
        refreshToolbarState();
        renderEditedNote(run);
        connectWebSocket(run.run_id);
        refreshCommandCenter();
        if (saveDraftBtn) saveDraftBtn.style.display = "none";
        // This job actually ran now -- the draft it came from (if any) is
        // spent. Best-effort: a failed delete just leaves a stale draft
        // behind, which is harmless (and still editable/removable later),
        // never worth blocking or re-reporting a successful Run over.
        if (draftId) {
          const spentDraftId = draftId;
          draftId = null;
          api(`/api/drafts/${spentDraftId}`, { method: "DELETE" })
            .then(refreshDrafts)
            .catch(() => { /* noop */ });
        }
      } catch (err) {
        appendOutputLine("Failed to start run: " + err.message, true);
        // Re-enable only on failure, so a successful start can't be double
        // clicked into launching a second job and orphaning the first
        // job's websocket.
        runBtn.disabled = false;
      }
    });
  }

  if (saveDraftBtn) {
    saveDraftBtn.addEventListener("click", async () => {
      if (currentRun) return;   // already a real run -- button is hidden by now anyway
      saveDraftBtn.disabled = true;
      try {
        const field_values = collectValues();
        const saved = draftId
          ? await api(`/api/drafts/${draftId}`, {
              method: "PUT",
              headers: { "Content-Type": "application/json" },
              body: JSON.stringify({ field_values }),
            })
          : await api("/api/drafts", {
              method: "POST",
              headers: { "Content-Type": "application/json" },
              body: JSON.stringify({ internal_name: internalName, display_name: displayName, field_values }),
            });
        draftId = saved.draft_id;
        statusLine.textContent = "Draft saved";
        statusLine.className = "status-line";
        refreshDrafts();
      } catch (err) {
        errorDialog("Could not save draft: " + err.message);
      } finally {
        saveDraftBtn.disabled = false;
      }
    });
  }

  if (doneBtn) {
    doneBtn.addEventListener("click", async () => {
      if (!currentRun) return;
      const ok = await confirmDialog(
        `Mark "${currentRun.job_name}" as finished? This ends the ${pickerWord} session -- `
        + `you can still reopen the ${def.picker_kind === "pickfilter" ? "tuner" : "picker"} afterward, or use Continue to resume it.`,
        { confirmLabel: "Done" }
      );
      if (!ok) return;
      doneBtn.disabled = true;
      try {
        const updated = await api(`/api/runs/${currentRun.run_id}`, {
          method: "PATCH",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ status: "completed" }),
        });
        currentRun = updated;
        statusLine.textContent = `Status: ${updated.status}`;
        statusLine.className = statusLineClass(updated.status);
        refreshToolbarState();
        refreshCommandCenter();
      } catch (err) {
        errorDialog("Could not mark this job done: " + err.message);
      } finally {
        doneBtn.disabled = false;
      }
    });
  }

  const win = new WinBox({
    title: displayName,
    width: "94%",
    height: "92%",
    x: "center",
    y: "center",
    mount: body,
    class: ["no-full", "job-popup-window"],
    onclose: () => {
      stopProgressPolling();
      if (progressSplitCleanup) { progressSplitCleanup(); progressSplitCleanup = null; }
      document.removeEventListener("relion-us-theme-changed", onThemeChange);
      if (ws) try { ws.close(); } catch (e) { /* noop */ }
      return false;
    },
  });
}

loadCatalog().catch((err) => {
  document.getElementById("ccHint").textContent = `Failed to load job catalog: ${err.message}`;
});

// --- Command Center (job history: table / timeline) -----------------------

const CC_VIEW_KEY = "relion_us_cc_view";
const CC_DIRECTION_KEY = "relion_us_cc_direction";
const CC_NETWORK_DIRECTION_KEY = "relion_us_cc_network_direction";
let ccRuns = [];
let ccView = "table";
let ccSort = { key: "started_at", dir: "desc" };
let ccDirection = "desc"; // timeline: 'desc' = newest first, 'asc' = oldest first
// Network's own direction, kept separate from the timeline's: the network
// view's whole point was oldest-at-top, branching down to what used it (see
// the "network view of the job history" feature), so it defaults the other
// way round from the timeline above -- 'asc' (oldest first, at the top).
let ccNetworkDirection = "asc";
try {
  const savedView = localStorage.getItem(CC_VIEW_KEY);
  if (savedView === "table" || savedView === "timeline" || savedView === "network") ccView = savedView;
  const savedDir = localStorage.getItem(CC_DIRECTION_KEY);
  if (savedDir === "asc" || savedDir === "desc") ccDirection = savedDir;
  const savedNetDir = localStorage.getItem(CC_NETWORK_DIRECTION_KEY);
  if (savedNetDir === "asc" || savedNetDir === "desc") ccNetworkDirection = savedNetDir;
} catch (e) { /* fall back to defaults */ }

// Job names a queued job is waiting on (issue #78), from the Command Center's
// own run list; the raw id if that job isn't in it. "" when not waiting.
function waitingOn(run) {
  if (!run || !run.waiting || !(run.wait_for || []).length) return "";
  return run.wait_for.map((id) => {
    const r = (ccRuns || []).find((x) => x.run_id === id);
    return r ? (r.job_name || id) : id;
  }).join(", ");
}

// Marks a running job's duration cell so the 1s ticker above keeps it moving.
function liveDurationAttr(run) {
  return run && run.status === "running" && run.started_at && !run.ended_at && !run.timestamp_estimated
    ? ` data-live-start="${run.started_at}"` : "";
}

function statusBadge(status, run) {
  let badge = `<span class="cc-status-badge status-${escapeHtml(status || "pending")}">${escapeHtml(status || "pending")}</span>`;
  const waiting = waitingOn(run);
  if (waiting) {
    badge += ` <span class="cc-array-progress" title="Starts automatically once ${escapeHtml(waiting)} has finished${
      run.wait_mode === "success" ? " successfully (cancelled if it fails)" : ""}.">⏳ waiting for ${escapeHtml(waiting)}</span>`;
  }
  // SLURM array runs (issue #52) get a live "K/N tasks" count alongside
  // the overall status badge -- there's no per-task tailing (see GitHub
  // issue #63), so this progress summary is the only live signal the
  // Command Center has for an array run beyond its single overall status.
  if (run && run.slurm_array_size) {
    const states = run.slurm_array_task_states || {};
    const done = Object.values(states).filter(
      (s) => s === "completed" || s === "failed" || s === "aborted"
    ).length;
    return `${badge} <span class="cc-array-progress">${done}/${run.slurm_array_size} tasks</span>`;
  }
  return badge;
}

// A job that is queued/pending hasn't started, so it has no start time -- but
// it is the NEWEST thing in the project, not the oldest. Without this a job
// waiting on another one (issue #78) sank to the bottom of the newest-first
// table (and the top of the timeline), looking like it had vanished.
// One that was cancelled before it ever started has only an end time, which
// is where it belongs chronologically.
function startedSortKey(run) {
  if (run.started_at) return run.started_at;
  if (run.status === "queued" || run.status === "pending") return Number.MAX_SAFE_INTEGER;
  return run.ended_at || 0;
}

function sortedRuns() {
  const rows = ccRuns.slice();
  const { key, dir } = ccSort;
  rows.sort((a, b) => {
    let av = key === "started_at" ? startedSortKey(a) : a[key];
    let bv = key === "started_at" ? startedSortKey(b) : b[key];
    if (key === "job_name") { av = (av || "").toLowerCase(); bv = (bv || "").toLowerCase(); }
    if (av === undefined || av === null) av = "";
    if (bv === undefined || bv === null) bv = "";
    if (av < bv) return dir === "asc" ? -1 : 1;
    if (av > bv) return dir === "asc" ? 1 : -1;
    return 0;
  });
  return rows;
}

function renderTable() {
  const tbody = document.getElementById("ccTableBody");
  const empty = document.getElementById("ccTableEmpty");
  tbody.innerHTML = "";
  const rows = sortedRuns();
  empty.classList.toggle("hidden", rows.length > 0);
  for (const run of rows) {
    const tr = document.createElement("tr");
    tr.innerHTML = `
      <td>${escapeHtml(run.job_name || "job???")}${run.note ? '<span class="cc-job-note-icon" title="' + escapeHtml(run.note) + '">📝</span>' : ""}${
        run.source === "relion"
          ? '<span class="cc-relion-tag" title="Run in RELION itself, read from this project\'s default_pipeline.star. Read-only here.">RELION</span>'
          : ""}</td>
      <td>${escapeHtml(run.display_name || run.internal_name)}</td>
      <td>${statusBadge(run.status, run)}</td>
      <td>${formatTimestamp(run.started_at, run.timestamp_estimated)}</td>
      <td${liveDurationAttr(run)}>${formatDuration(run.started_at, run.ended_at, run.timestamp_estimated)}</td>
    `;
    tr.addEventListener("click", () => reopenRun(run));
    tbody.appendChild(tr);
  }
  document.querySelectorAll("#ccTable th[data-sort]").forEach((th) => {
    const arrow = th.querySelector(".sort-arrow");
    arrow.textContent = th.dataset.sort === ccSort.key ? (ccSort.dir === "asc" ? "▲" : "▼") : "";
  });
}

function renderTimeline() {
  const list = document.getElementById("ccTimelineList");
  const empty = document.getElementById("ccTimelineEmpty");
  list.innerHTML = "";
  let rows = ccRuns.slice().sort((a, b) => startedSortKey(a) - startedSortKey(b));
  if (ccDirection === "desc") rows = rows.reverse();
  empty.classList.toggle("hidden", rows.length > 0);
  for (const run of rows) {
    const card = document.createElement("div");
    card.className = "cc-card";
    // Lineage: inputs that came from another job's output are shown as a
    // clickable "from: jobNNN" chip (see backend list_runs input_links);
    // any remaining detected input files are listed plainly.
    const links = run.input_links || [];
    const linkedPaths = new Set(links.map((l) => l.path));
    let inputsLine = "";
    if (links.length) {
      const uniqueJobs = {};
      links.forEach((l) => { uniqueJobs[l.run_id] = l.job_name; });
      const chips = Object.entries(uniqueJobs)
        .map(([rid, name]) => `<span class="cc-input-job" data-run-id="${escapeHtml(rid)}" title="Open ${escapeHtml(name)}">↳ from ${escapeHtml(name)}</span>`)
        .join(" ");
      inputsLine += `<div class="cc-card-inputs"><span class="cc-inputs-label">Inputs from:</span> ${chips}</div>`;
    }
    const looseInputs = (run.detected_inputs || []).filter((p) => !linkedPaths.has(p));
    if (looseInputs.length) {
      inputsLine += `<div class="cc-card-inputs"><span class="cc-inputs-label">Detected inputs:</span> ${looseInputs.map(escapeHtml).join(", ")}</div>`;
    }
    const noteLine = run.note ? `<div class="cc-card-note">📝 ${escapeHtml(run.note)}</div>` : "";
    card.innerHTML = `
      <div class="cc-card-top">
        <span class="cc-card-name">${escapeHtml(run.job_name || "job???")}</span>
        <span class="cc-card-type">${escapeHtml(run.display_name || run.internal_name)}</span>
        ${statusBadge(run.status, run)}
        ${run.source === "relion" ? '<span class="cc-relion-tag" title="Run in RELION itself. Read-only here.">RELION</span>' : ""}
      </div>
      <div class="cc-card-meta">${
        run.source === "relion" && !run.started_at
          // RELION's own pipeline file records no timestamps, and this
          // particular job's directory had nothing to estimate from either
          // (missing, or none of the expected marker files) -- saying so
          // beats showing a made-up one.
          ? "from RELION's pipeline" + (run.exists_on_disk === false ? " · directory missing" : "")
          : formatTimestamp(run.started_at, run.timestamp_estimated) + " · " +
            formatDuration(run.started_at, run.ended_at, run.timestamp_estimated)
      }</div>
      ${inputsLine}
      ${noteLine}
    `;
    card.addEventListener("click", () => reopenRun(run));
    // Clicking a lineage chip opens the PRODUCING job, not this card's job.
    card.querySelectorAll(".cc-input-job").forEach((chip) => {
      chip.addEventListener("click", (e) => {
        e.stopPropagation();
        const producer = ccRuns.find((r) => r.run_id === chip.dataset.runId);
        if (producer) reopenRun(producer);
      });
    });
    list.appendChild(card);
  }
}

// --- Command Center: Network view ------------------------------------
//
// A lineage graph built from run.input_links (see backend job_runner.py's
// _attach_input_lineage for this app's own runs, and project_manager.py's
// read_relion_pipeline "producers" for jobs RELION itself ran — both land in
// the same {path, run_id, job_name} shape). Oldest jobs sit at the top;
// every job that used another job's output hangs directly below it,
// side-by-side with any siblings that used the same input, connected by a
// curved branch line — e.g. job010 above, job011 and job012 side by side
// beneath it, each with their own line back up to job010.
//
// Layout is two passes: (1) each run's row = 1 + the deepest row among its
// parents (roots at row 0), so a branch's row always sits directly under
// every one of its parents; (2) within a row, runs are ordered by the
// average column of their already-placed parents, so branches stay visually
// near their source instead of jumping around. Pixel positions for the SVG
// connectors are read back from the DOM after layout (offsetLeft/Top
// relative to #ccNetworkRows) rather than computed by hand, so it stays
// correct regardless of how wide any job's name/type text renders.

function buildLineageGraph(runs) {
  const byId = new Map(runs.map((r) => [r.run_id, r]));
  const parentsOf = new Map();
  runs.forEach((r) => parentsOf.set(r.run_id, new Set()));
  runs.forEach((r) => {
    (r.input_links || []).forEach((link) => {
      if (byId.has(link.run_id) && link.run_id !== r.run_id) {
        parentsOf.get(r.run_id).add(link.run_id);
      }
    });
  });
  return { byId, parentsOf };
}

function computeLineageRows(runs, parentsOf) {
  const row = new Map();
  const visiting = new Set();
  function rowOf(id) {
    if (row.has(id)) return row.get(id);
    if (visiting.has(id)) return 0; // shouldn't happen (no cycles in a real pipeline)
    visiting.add(id);
    const parents = Array.from(parentsOf.get(id) || []);
    const r = parents.length ? 1 + Math.max(...parents.map(rowOf)) : 0;
    visiting.delete(id);
    row.set(id, r);
    return r;
  }
  runs.forEach((r) => rowOf(r.run_id));
  return row;
}

// The node template Command Center's Network view uses -- factored out so
// the Analyze popup's Pipeline tab (see openAnalyzePopup) can render an
// identical-looking DAG without duplicating this markup.
function lineageNodeInnerHtml(run) {
  return `
        <div class="cc-network-node-top">
          <span class="cc-network-node-name">${escapeHtml(run.job_name || "job???")}</span>
          ${run.source === "relion" ? '<span class="cc-relion-tag" title="Run in RELION itself. Read-only here.">RELION</span>' : ""}
        </div>
        <div class="cc-network-node-type">${escapeHtml(run.display_name || run.internal_name)}</div>
        ${statusBadge(run.status, run)}
      `;
}

// Layered layout of the lineage DAG, as plain data (no DOM) so it can be
// tested on its own. Rows come from computeLineageRows, with two changes
// that keep a big project readable:
//   * a job with no parents (an import, a mask made on its own) is moved down
//     to sit directly above its first child, instead of at the top with a
//     line running the whole height of the graph;
//   * an edge that spans more than one row gets an invisible "lane" entry in
//     each row it passes through, so it takes its own column between the
//     boxes instead of running behind them.
// Order within a row is then improved by barycenter sweeps (each entry goes
// to the average position of its neighbours in the adjacent row, down then
// up), keeping the ordering with the fewest edge crossings.
let lineageLayoutMemo = { key: null, layout: null };
function computeLineageLayout(runs) {
  // The layout only depends on which jobs exist and how they link, and this is
  // re-run on every refresh of the jobs list: keep the last one.
  const key = runs.map((r) => `${r.run_id}:${r.job_number || 0}:${(r.input_links || []).map((l) => l.run_id).join(",")}`).join("|");
  if (lineageLayoutMemo.key === key) return lineageLayoutMemo.layout;
  const layout = computeLineageLayoutUncached(runs);
  lineageLayoutMemo = { key, layout };
  return layout;
}

// Jobs that share no lineage (separate tilt series, an unrelated side project)
// are laid out on their own and then set side by side, oldest first, so each
// stays compact and none gets stranded far from the rest.
function computeLineageLayoutUncached(runs) {
  const { byId, parentsOf } = buildLineageGraph(runs);
  const childrenOf = new Map();
  runs.forEach((r) => childrenOf.set(r.run_id, []));
  runs.forEach((r) => parentsOf.get(r.run_id).forEach((pid) => childrenOf.get(pid).push(r.run_id)));
  const seen = new Set();
  const groups = [];
  runs.forEach((r) => {
    if (seen.has(r.run_id)) return;
    const group = [];
    const stack = [r.run_id];
    seen.add(r.run_id);
    while (stack.length) {
      const id = stack.pop();
      group.push(id);
      for (const next of [...parentsOf.get(id), ...childrenOf.get(id)]) {
        if (!seen.has(next)) { seen.add(next); stack.push(next); }
      }
    }
    groups.push(new Set(group));
  });
  const jobNo = (g) => Math.min(...runs.filter((r) => g.has(r.run_id)).map((r) => r.job_number || 0));
  groups.sort((a, b) => jobNo(a) - jobNo(b));
  const parts = groups.map((g) => computeComponentLayout(runs.filter((r) => g.has(r.run_id))));
  const rows = [];
  parts.forEach((part) => part.rows.forEach((row, i) => { (rows[i] = rows[i] || []).push(...row); }));
  const merge = (key) => new Map(parts.flatMap((part) => Array.from(part[key])));
  return {
    rows,
    chains: parts.flatMap((part) => part.chains),
    up: merge("up"),
    down: merge("down"),
    components: parts,
    crossings: parts.reduce((n, part) => n + part.crossings, 0),
    initialCrossings: parts.reduce((n, part) => n + part.initialCrossings, 0),
    parentsOf, childrenOf, byId,
  };
}

function computeComponentLayout(runs) {
  const { byId, parentsOf } = buildLineageGraph(runs);
  const rowIndex = computeLineageRows(runs, parentsOf);
  const childrenOf = new Map();
  runs.forEach((r) => childrenOf.set(r.run_id, []));
  runs.forEach((r) => parentsOf.get(r.run_id).forEach((pid) => childrenOf.get(pid).push(r.run_id)));
  runs.forEach((r) => {
    const kids = childrenOf.get(r.run_id);
    if (!parentsOf.get(r.run_id).size && kids.length) {
      rowIndex.set(r.run_id, Math.max(rowIndex.get(r.run_id), Math.min(...kids.map((k) => rowIndex.get(k))) - 1));
    }
  });

  // One chain per edge: [parent, lane, lane, ..., child], one entry per row.
  const chains = [];
  const layerOf = new Map();
  runs.forEach((r) => layerOf.set(r.run_id, rowIndex.get(r.run_id)));
  runs.forEach((child) => {
    parentsOf.get(child.run_id).forEach((pid) => {
      const ids = [pid];
      for (let row = rowIndex.get(pid) + 1; row < rowIndex.get(child.run_id); row++) {
        const lane = `lane:${pid}>${child.run_id}:${row}`;
        layerOf.set(lane, row);
        ids.push(lane);
      }
      ids.push(child.run_id);
      chains.push({ parent: pid, child: child.run_id, ids });
    });
  });

  const up = new Map();   // entry id -> neighbours in the row above
  const down = new Map(); // entry id -> neighbours in the row below
  layerOf.forEach((_, id) => { up.set(id, []); down.set(id, []); });
  chains.forEach(({ ids }) => {
    for (let i = 0; i + 1 < ids.length; i++) { down.get(ids[i]).push(ids[i + 1]); up.get(ids[i + 1]).push(ids[i]); }
  });

  const maxRow = Math.max(...Array.from(layerOf.values()));
  const rows = [];
  for (let i = 0; i <= maxRow; i++) rows.push([]);
  const jobNo = (id) => (byId.has(id) ? (byId.get(id).job_number || 0) : -1);
  layerOf.forEach((row, id) => rows[row].push(id));
  rows.forEach((row) => row.sort((a, b) => jobNo(a) - jobNo(b) || (a < b ? -1 : 1)));

  const pos = new Map();
  const reindex = () => rows.forEach((row) => row.forEach((id, i) => pos.set(id, i)));
  const crossings = () => {
    let n = 0;
    for (let r = 0; r < maxRow; r++) {
      const segs = [];
      rows[r].forEach((id) => down.get(id).forEach((to) => segs.push([pos.get(id), pos.get(to)])));
      for (let i = 0; i < segs.length; i++) {
        for (let j = i + 1; j < segs.length; j++) {
          if ((segs[i][0] - segs[j][0]) * (segs[i][1] - segs[j][1]) < 0) n++;
        }
      }
    }
    return n;
  };
  const sweep = (r, neighbours) => {
    const key = (id) => {
      const ns = neighbours.get(id);
      return ns.length ? ns.reduce((sum, n) => sum + pos.get(n), 0) / ns.length : pos.get(id);
    };
    const keys = new Map(rows[r].map((id) => [id, key(id)]));
    rows[r].sort((a, b) => keys.get(a) - keys.get(b) || pos.get(a) - pos.get(b));
    rows[r].forEach((id, i) => pos.set(id, i));
  };

  reindex();
  for (let r = 1; r <= maxRow; r++) sweep(r, up);
  let best = rows.map((row) => row.slice());
  let bestCrossings = crossings();
  const initialCrossings = bestCrossings; // after the first top-down pass, before refining
  for (let pass = 0; pass < 12 && bestCrossings > 0; pass++) {
    for (let r = 1; r <= maxRow; r++) sweep(r, up);
    for (let r = maxRow - 1; r >= 0; r--) sweep(r, down);
    const n = crossings();
    if (n < bestCrossings) { bestCrossings = n; best = rows.map((row) => row.slice()); }
  }
  return { rows: best, chains, up, down, crossings: bestCrossings, initialCrossings, parentsOf, childrenOf, byId };
}

// Horizontal position (box centre) for every entry of every row. Rows used to
// be centred one by one, so a line passing through a short row and a long row
// landed in different columns and jogged hundreds of pixels sideways. Instead
// each row is pulled toward the average position of its neighbours in the
// adjacent row (a lane has exactly one neighbour each way, so it is pulled
// straight), alternating down and up, and then spaced so nothing overlaps
// while staying as close to those wishes as possible (isotonic regression on
// the gaps). `widthOf(id)` is the entry's width; `gapOf(a, b)` the clear space
// wanted between two neighbours. The lanes of one connection (`laneGroups`)
// all want the same column and count for more than a box when space is
// short, so a long line stays vertical and the boxes make room around it.
function assignLineageX(rows, up, down, widthOf, gapOf, laneGroups = []) {
  const x = new Map();
  const sepOf = (row) => row.slice(1).map((id, i) => (widthOf(row[i]) + widthOf(id)) / 2 + gapOf(row[i], id));
  // Lay a row out so each entry is as near its wish as order and spacing allow.
  let laneWeight = 8;
  const groupOf = new Map();
  laneGroups.forEach(({ lanes }) => lanes.forEach((id) => groupOf.set(id, lanes)));
  const heavy = new Set(groupOf.keys()); // entries that hold their column against their neighbours
  const place = (row, wish) => {
    const sep = sepOf(row);
    const off = [0];
    sep.forEach((d, i) => off.push(off[i] + d));
    const blocks = []; // pooled runs of entries that have to move together
    row.forEach((_, i) => {
      const w = heavy.has(row[i]) ? laneWeight : 1;
      blocks.push({ sum: (wish[i] - off[i]) * w, n: w, count: 1 });
      while (blocks.length > 1) {
        const b = blocks[blocks.length - 1], a = blocks[blocks.length - 2];
        if (a.sum / a.n <= b.sum / b.n) break;
        a.sum += b.sum; a.n += b.n; a.count += b.count; blocks.pop();
      }
    });
    let i = 0;
    blocks.forEach((b) => { for (let k = 0; k < b.count; k++, i++) x.set(row[i], b.sum / b.n + off[i]); });
  };
  rows.forEach((row) => {
    const sep = sepOf(row);
    const total = sep.reduce((a, b) => a + b, 0);
    let at = -total / 2;
    row.forEach((id, i) => { x.set(id, at); at += sep[i] || 0; });
  });
  const pull = (row, neighbours) => place(row, row.map((id) => {
    const group = groupOf.get(id);
    if (group) return group.reduce((sum, lane) => sum + x.get(lane), 0) / group.length;
    const ns = neighbours.get(id);
    return ns.length ? ns.reduce((sum, n) => sum + x.get(n), 0) / ns.length : x.get(id);
  }));
  for (let pass = 0; pass < 6; pass++) {
    for (let r = 1; r < rows.length; r++) pull(rows[r], up);
    for (let r = rows.length - 2; r >= 0; r--) pull(rows[r], down);
  }
  for (let r = 1; r < rows.length; r++) pull(rows[r], up);
  // Last word. Entries that should share a column are tied into groups, and
  // the groups (not the individual boxes) are then spaced apart together, so
  // nothing that is meant to be straight is nudged out of line by a neighbour:
  //   * the lanes of one connection -- one column, no further out than the two
  //     jobs it joins (any column between them has the same total sideways
  //     travel; outside them it only gets longer);
  //   * linked boxes in neighbouring rows that ended up closer than SNAP apart,
  //     which read as a staircase when a few pixels out of line.
  const SNAP = 40;
  const rowOf = new Map();
  rows.forEach((row, r) => row.forEach((id) => rowOf.set(id, r)));
  const settle = () => {
    const gid = new Map();
    const members = [];
    const wish = [];
    const newGroup = (ids, at) => { ids.forEach((id) => gid.set(id, members.length)); members.push(ids); wish.push(at); };
    const meanX = (ids) => ids.reduce((sum, id) => sum + x.get(id), 0) / ids.length;
    laneGroups.forEach(({ lanes, ends }) => {
      const lo = Math.min(...ends.map((id) => x.get(id))), hi = Math.max(...ends.map((id) => x.get(id)));
      newGroup(lanes, Math.min(hi, Math.max(lo, meanX(lanes))));
    });
    const root = new Map();
    const rowsIn = new Map();
    const find = (id) => { while ((root.get(id) ?? id) !== id) id = root.get(id); return id; };
    rows.forEach((row) => row.forEach((id) => { if (!gid.has(id)) rowsIn.set(id, new Set([rowOf.get(id)])); }));
    rows.forEach((row) => row.forEach((id) => {
      if (gid.has(id)) return;
      (down.get(id) || []).forEach((n) => {
        if (gid.has(n) || Math.abs(x.get(id) - x.get(n)) >= SNAP) return;
        const ra = find(id), rb = find(n);
        if (ra === rb || Array.from(rowsIn.get(ra)).some((r) => rowsIn.get(rb).has(r))) return; // two in one row can't share a column
        root.set(rb, ra);
        rowsIn.get(rb).forEach((r) => rowsIn.get(ra).add(r));
      });
    }));
    const byRoot = new Map();
    rows.forEach((row) => row.forEach((id) => {
      if (gid.has(id)) return;
      const r = find(id);
      if (!byRoot.has(r)) byRoot.set(r, []);
      byRoot.get(r).push(id);
    }));
    byRoot.forEach((ids) => newGroup(ids, meanX(ids)));

    // spacing between neighbours in a row, as constraints between their groups
    const pairs = [];
    rows.forEach((row) => row.slice(1).forEach((id, i) => {
      pairs.push([gid.get(row[i]), gid.get(id), (widthOf(row[i]) + widthOf(id)) / 2 + gapOf(row[i], id)]);
    }));
    const col = wish.slice();
    const size = members.map((m) => m.length);
    const separate = () => pairs.forEach(([a, b, sep]) => {
      const v = sep - (col[b] - col[a]);
      if (v <= 0) return;
      col[a] -= v * size[b] / (size[a] + size[b]);
      col[b] += v * size[a] / (size[a] + size[b]);
    });
    for (let round = 0; round < 40; round++) {
      separate();
      col.forEach((c, g) => { col[g] = c + 0.1 * (wish[g] - c); }); // drift back toward where each group wants to be
    }
    for (let round = 0; round < 200; round++) separate(); // spacing wins
    members.forEach((ids, g) => ids.forEach((id) => x.set(id, col[g])));
    // anything still touching (a very crowded row) is pushed apart one by one
    rows.forEach((row) => row.slice(1).forEach((id, i) => {
      const need = x.get(row[i]) + (widthOf(row[i]) + widthOf(id)) / 2 + gapOf(row[i], id);
      if (x.get(id) < need - 0.01) x.set(id, need);
    }));
  };
  // Each round can bring more boxes within reach of each other, so repeat.
  for (let round = 0; round < 6; round++) settle();
  return x;
}

// Everything reachable from a job along one direction of the graph: pass
// parentsOf for its ancestors (everything it came from), childrenOf for its
// descendants (everything made from it). The job itself is not included.
function lineageReach(id, nextOf) {
  const seen = new Set();
  const stack = [id];
  while (stack.length) {
    for (const next of nextOf.get(stack.pop()) || []) {
      if (!seen.has(next)) { seen.add(next); stack.push(next); }
    }
  }
  return seen;
}

let lineageMarkerSeq = 0;

// The row/column/edge layout below is shared by Command Center's Network
// view and the Analyze popup's Pipeline tab (see openAnalyzePopup) -- both
// draw the same lineage DAG, just into different containers with different
// per-node markup and a different node-click action, hence nodeRenderer/
// onNodeClick being passed in rather than hardcoded here.
// Returns a small controller ({setSelected, setMatcher, nodeFor, matchCount})
// so a selection or a search can restyle the existing boxes without laying the
// whole graph out again. With `onSelect` (Command Center) a click selects a
// job and a double-click opens it; without it (Analyze) a click opens it.
function renderLineageGraph(runs, { rowsEl, svgEl, emptyEl, direction, onNodeClick, onSelect, selectedId = null, matchFn = null, hoverTrace = () => true, nodeRenderer }) {
  rowsEl.innerHTML = "";
  svgEl.innerHTML = "";
  if (emptyEl) emptyEl.classList.toggle("hidden", runs.length > 0);
  if (!runs.length) return null;

  const layout = computeLineageLayout(runs);
  const { chains, parentsOf, childrenOf } = layout;
  // current job records (status etc.), not the ones the cached layout saw
  const byId = new Map(runs.map((r) => [r.run_id, r]));

  // Row 0 is oldest, by construction. That's also this view's default
  // top-to-bottom order; `direction` flips which end sits on top, same as the
  // Timeline direction button, without touching the layout above -- only the
  // DOM order rows are appended in.
  const visualRows = direction === "desc" ? layout.rows.slice().reverse() : layout.rows;

  const els = new Map();
  visualRows.forEach((rowIds) => {
    const rowEl = document.createElement("div");
    rowEl.className = "cc-network-row";
    rowIds.forEach((id) => {
      const el = document.createElement("div");
      if (byId.has(id)) {
        const run = byId.get(id);
        el.className = "cc-network-node";
        el.dataset.runId = run.run_id;
        el.innerHTML = nodeRenderer(run);
        if (onSelect) {
          el.addEventListener("click", () => onSelect(run.run_id));
          el.addEventListener("dblclick", () => onNodeClick(run));
        } else {
          el.addEventListener("click", () => onNodeClick(run));
        }
      } else {
        el.className = "cc-network-lane";
      }
      els.set(id, el);
      rowEl.appendChild(el);
    });
    rowsEl.appendChild(rowEl);
  });

  // Columns: spaced by the measured box width (a hidden container measures 0,
  // so fall back to the stylesheet's), then each row's entries are given the
  // left margin that puts their centres at the assigned x.
  const sampleNode = rowsEl.querySelector(".cc-network-node");
  const NODE_W = (sampleNode && sampleNode.offsetWidth) || 176;
  const LANE_W = 4;
  const widthOf = (id) => (byId.has(id) ? NODE_W : LANE_W);
  const gapOf = (a, b) => (byId.has(a) && byId.has(b) ? 28 : byId.has(a) || byId.has(b) ? 14 : 4);
  // Each unconnected group gets its own column assignment, then they are set
  // side by side with a small gap.
  const xs = new Map();
  const contour = []; // right edge of everything placed so far, per row
  layout.components.forEach((part) => {
    const laneGroups = part.chains.filter((c) => c.ids.length > 2)
      .map((c) => ({ lanes: c.ids.slice(1, -1), ends: [c.ids[0], c.ids[c.ids.length - 1]] }));
    const local = assignLineageX(part.rows, part.up, part.down, widthOf, gapOf, laneGroups);
    const left = [], right = [];
    part.rows.forEach((row, r) => row.forEach((id) => {
      left[r] = Math.min(left[r] ?? Infinity, local.get(id) - widthOf(id) / 2);
      right[r] = Math.max(right[r] ?? -Infinity, local.get(id) + widthOf(id) / 2);
    }));
    // as far left as it can go without touching what is already there, row by
    // row, so a short track tucks in beside a tall one instead of beyond it
    let shift = -Infinity;
    left.forEach((l, r) => { if (contour[r] !== undefined) shift = Math.max(shift, contour[r] + 36 - l); });
    if (shift === -Infinity) shift = contour.reduce((m, v) => Math.max(m, v ?? -Infinity), -36) + 36 - Math.min(...left.filter((v) => v !== undefined));
    local.forEach((cx, id) => xs.set(id, cx + shift));
    right.forEach((rt, r) => { contour[r] = Math.max(contour[r] ?? -Infinity, rt + shift); });
  });
  let lowest = Infinity;
  xs.forEach((cx, id) => { lowest = Math.min(lowest, cx - widthOf(id) / 2); });
  xs.forEach((cx, id) => xs.set(id, cx - lowest));
  const minLeft = 0;
  layout.rows.forEach((row) => {
    let edge = 0;
    row.forEach((id) => {
      const left = xs.get(id) - widthOf(id) / 2 - minLeft;
      els.get(id).style.marginLeft = `${left - edge}px`;
      edge = left + widthOf(id);
    });
  });

  // Edges, read back from the laid-out DOM. rowsEl is the SVG's positioned
  // ancestor (see style.css), so offsetLeft/Top on an entry give coordinates
  // directly in the SVG's own coordinate space.
  //
  // Each chain is walked top to bottom as laid out, whichever end is the
  // parent -- `direction` can put the newest job on top, and the line should
  // still run from the upper box's bottom edge to the lower box's top edge.
  const svgNS = "http://www.w3.org/2000/svg";
  const isLane = (el) => el.classList.contains("cc-network-lane");
  const centerX = (el) => el.offsetLeft + el.offsetWidth / 2;
  const segments = []; // one per hop of a chain: {upper, lower, chain, hop}
  const walks = chains.map((chain) => {
    const ids = direction === "desc" ? chain.ids.slice().reverse() : chain.ids;
    const hops = [];
    for (let i = 0; i + 1 < ids.length; i++) {
      const seg = { upper: els.get(ids[i]), lower: els.get(ids[i + 1]), chain, hop: i };
      hops.push(seg);
      segments.push(seg);
    }
    return { chain, hops };
  });

  // Where on a box's edge each line attaches: spread along it in the order of
  // where the other end is, so lines leave a box side by side instead of all
  // stacking on its centre point (the tangle with a wide fan-out).
  const spread = (el, list, otherEnd, assign) => {
    list.sort((a, b) => centerX(otherEnd(a)) - centerX(otherEnd(b)) || a.chain.child.localeCompare(b.chain.child));
    const n = list.length;
    list.forEach((seg, i) => {
      const x = isLane(el) || n === 1
        ? centerX(el)
        : el.offsetLeft + el.offsetWidth * (0.15 + 0.7 * (i + 0.5) / n);
      assign(seg, x);
    });
  };
  const exitX = new Map();
  const entryX = new Map();
  const byUpper = new Map();
  const byLower = new Map();
  segments.forEach((seg) => {
    if (!byUpper.has(seg.upper)) byUpper.set(seg.upper, []);
    if (!byLower.has(seg.lower)) byLower.set(seg.lower, []);
    byUpper.get(seg.upper).push(seg);
    byLower.get(seg.lower).push(seg);
  });
  byUpper.forEach((list, el) => spread(el, list, (s) => s.lower, (seg, x) => exitX.set(seg, x)));
  byLower.forEach((list, el) => spread(el, list, (s) => s.upper, (seg, x) => entryX.set(seg, x)));

  // Arrowheads point at the child: the end of the line when the parent is on
  // top, the start of it when the newest job is.
  const markerId = `lineage-arrow-${++lineageMarkerSeq}`;
  const defs = document.createElementNS(svgNS, "defs");
  defs.innerHTML = `<marker id="${markerId}" viewBox="0 0 10 10" refX="9" refY="5" markerUnits="userSpaceOnUse" markerWidth="9" markerHeight="9" orient="auto-start-reverse"><path d="M 0 1 L 10 5 L 0 9 z" class="cc-network-arrow"/></marker>`;
  svgEl.appendChild(defs);

  const bottomOf = (el) => el.offsetTop + el.offsetHeight;

  // Lines run straight down and change column in one short sideways jog, with
  // small rounded corners (an S-curve across the whole gap is what made long
  // connections look wavy). Jogs in the same gap are put at different heights
  // wherever their sideways runs would overlap, so they stay distinguishable.
  const geom = new Map();
  const gaps = new Map();
  segments.forEach((seg) => {
    const g = { x1: exitX.get(seg), y1: bottomOf(seg.upper), x2: entryX.get(seg), y2: seg.lower.offsetTop };
    geom.set(seg, g);
    if (Math.abs(g.x1 - g.x2) < 3) return;
    const key = `${g.y1}|${g.y2}`;
    if (!gaps.has(key)) gaps.set(key, []);
    gaps.get(key).push(g);
  });
  gaps.forEach((list) => {
    const ends = []; // right end of the last jog placed on each level
    list.sort((p, q) => Math.min(p.x1, p.x2) - Math.min(q.x1, q.x2));
    list.forEach((g) => {
      const left = Math.min(g.x1, g.x2), right = Math.max(g.x1, g.x2);
      let level = ends.findIndex((end) => end + 4 < left);
      if (level < 0) level = ends.length;
      ends[level] = right;
      g.level = level;
    });
    list.forEach((g) => { g.jogY = g.y1 + (g.y2 - g.y1) * (g.level + 1) / (ends.length + 1); });
  });
  const hopPath = (g) => {
    if (Math.abs(g.x1 - g.x2) < 3) return ` L ${g.x2} ${g.y2}`; // a pixel or two of drift is not worth a jog
    const dir = g.x2 > g.x1 ? 1 : -1;
    const r = Math.max(0, Math.min(6, Math.abs(g.x2 - g.x1) / 2, g.jogY - g.y1, g.y2 - g.jogY));
    return ` L ${g.x1} ${g.jogY - r} Q ${g.x1} ${g.jogY} ${g.x1 + dir * r} ${g.jogY}`
      + ` L ${g.x2 - dir * r} ${g.jogY} Q ${g.x2} ${g.jogY} ${g.x2} ${g.jogY + r} L ${g.x2} ${g.y2}`;
  };
  walks.forEach(({ chain, hops }) => {
    const first = geom.get(hops[0]);
    let d = `M ${first.x1} ${first.y1}`;
    hops.forEach((seg, i) => {
      d += hopPath(geom.get(seg));
      if (i + 1 < hops.length) { const next = geom.get(hops[i + 1]); d += ` L ${next.x1} ${next.y1}`; }
    });
    const path = document.createElementNS(svgNS, "path");
    path.setAttribute("d", d);
    path.setAttribute("class", "cc-network-edge");
    path.dataset.parent = chain.parent;
    path.dataset.child = chain.child;
    const marker = `url(#${markerId})`;
    path.setAttribute(direction === "desc" ? "marker-start" : "marker-end", marker);
    svgEl.appendChild(path);
  });

  // Selecting (or, with nothing selected, hovering) a job colours its
  // lineage -- ancestors one colour, descendants another -- and fades the
  // rest, so one job's path through a big graph can be followed without
  // tracing lines.
  const canvasEl = rowsEl.parentElement;
  const nodeEls = Array.from(rowsEl.querySelectorAll(".cc-network-node"));
  const edgeEls = Array.from(svgEl.querySelectorAll(".cc-network-edge"));
  const FOCUS_CLASSES = ["is-sel", "is-anc", "is-desc", "is-up", "is-down", "is-related"];
  const clearFocus = () => {
    canvasEl.classList.remove("cc-focus");
    nodeEls.concat(edgeEls).forEach((el) => el.classList.remove(...FOCUS_CLASSES));
  };
  const applyFocus = (id) => {
    clearFocus();
    if (!id || !byId.has(id)) return;
    const anc = lineageReach(id, parentsOf);
    const desc = lineageReach(id, childrenOf);
    canvasEl.classList.add("cc-focus");
    nodeEls.forEach((n) => {
      const nid = n.dataset.runId;
      const cls = nid === id ? "is-sel" : anc.has(nid) ? "is-anc" : desc.has(nid) ? "is-desc" : null;
      if (cls) n.classList.add(cls, "is-related");
    });
    edgeEls.forEach((e) => {
      const { parent, child } = e.dataset;
      const up = (anc.has(parent) || parent === id) && (anc.has(child) || child === id);
      const down = (desc.has(parent) || parent === id) && (desc.has(child) || child === id);
      if (up) e.classList.add("is-up", "is-related");
      else if (down) e.classList.add("is-down", "is-related");
    });
  };
  const applyMatch = (fn) => {
    let n = 0;
    nodeEls.forEach((el) => {
      const hit = !fn || fn(byId.get(el.dataset.runId));
      el.classList.toggle("cc-network-nomatch", !hit);
      if (hit) n++;
    });
    return n;
  };
  let pinned = selectedId && byId.has(selectedId) ? selectedId : null;
  nodeEls.forEach((el) => {
    el.addEventListener("mouseenter", () => { if (!pinned && hoverTrace()) applyFocus(el.dataset.runId); });
    el.addEventListener("mouseleave", () => { if (!pinned) applyFocus(null); });
  });
  applyFocus(pinned);
  applyMatch(matchFn);
  return {
    setSelected(id) { pinned = id && byId.has(id) ? id : null; applyFocus(pinned); },
    setMatcher: applyMatch,
    nodeFor: (id) => nodeEls.find((el) => el.dataset.runId === id) || null,
    runs: () => nodeEls.map((el) => byId.get(el.dataset.runId)),
  };
}

// --- Network view: selection, search, pan and zoom ---------------------
//
// A project can have hundreds of jobs, so the view is a canvas you move around
// (drag to pan, Alt/Ctrl + scroll to zoom, Fit) rather than a page you scroll:
// click a job to trace it (ancestors and descendants coloured, the rest
// faded), double-click to open it, Esc to let go; "Only lineage" lays out just
// that job's relatives; the find box dims non-matching jobs where they stand.
let ccNetworkSelected = null;
let ccNetworkOnly = false;
let ccNetworkQuery = "";
let ccNetworkScale = 1;
let ccNetworkUserZoomed = false;
let ccNetworkGraph = null;
// Whether merely hovering a job traces it. On by default; off for people who
// find the fading distracting while moving the mouse over the graph.
const CC_NETWORK_HOVER_KEY = "relion_us_cc_network_hover";
let ccNetworkHover = true;
try { ccNetworkHover = localStorage.getItem(CC_NETWORK_HOVER_KEY) !== "off"; } catch (e) { /* noop */ }
const NETWORK_MIN_SCALE = 0.1;
const NETWORK_MAX_SCALE = 2;

function networkMatcher() {
  const q = ccNetworkQuery.trim().toLowerCase();
  if (!q) return null;
  return (run) => [run.job_name, run.display_name, run.internal_name, run.status, run.alias]
    .some((v) => v && String(v).toLowerCase().includes(q));
}

function networkRunsToShow() {
  if (!(ccNetworkOnly && ccNetworkSelected)) return ccRuns;
  const { parentsOf, childrenOf } = computeLineageLayout(ccRuns);
  if (!parentsOf.has(ccNetworkSelected)) return ccRuns;
  const keep = new Set([ccNetworkSelected, ...lineageReach(ccNetworkSelected, parentsOf), ...lineageReach(ccNetworkSelected, childrenOf)]);
  return ccRuns.filter((r) => keep.has(r.run_id));
}

function applyNetworkZoom() {
  const canvas = document.getElementById("ccNetworkCanvas");
  const zoomEl = document.getElementById("ccNetworkZoom");
  canvas.style.transform = ccNetworkScale === 1 ? "" : `scale(${ccNetworkScale})`;
  zoomEl.style.width = `${canvas.offsetWidth * ccNetworkScale}px`;
  zoomEl.style.height = `${canvas.offsetHeight * ccNetworkScale}px`;
  document.getElementById("ccNetworkZoomPct").textContent = `${Math.round(ccNetworkScale * 100)}%`;
}

// Zoom keeping the point under (clientX, clientY) -- the cursor, or the middle
// of the view -- where it is on screen.
function setNetworkScale(next, clientX = null, clientY = null) {
  const view = document.getElementById("ccNetworkView");
  const zoomEl = document.getElementById("ccNetworkZoom");
  next = Math.min(NETWORK_MAX_SCALE, Math.max(NETWORK_MIN_SCALE, next));
  if (next === ccNetworkScale) return;
  const vr = view.getBoundingClientRect();
  const ax = clientX ?? vr.left + vr.width / 2;
  const ay = clientY ?? vr.top + vr.height / 2;
  const before = zoomEl.getBoundingClientRect();
  const u = (ax - before.left) / ccNetworkScale; // the anchor, in unscaled canvas px
  const v = (ay - before.top) / ccNetworkScale;
  ccNetworkScale = next;
  ccNetworkUserZoomed = true;
  applyNetworkZoom();
  const after = zoomEl.getBoundingClientRect();
  view.scrollLeft += after.left + u * next - ax;
  view.scrollTop += after.top + v * next - ay;
}

function fitNetwork(whole = false) {
  const view = document.getElementById("ccNetworkView");
  const canvas = document.getElementById("ccNetworkCanvas");
  if (!canvas.offsetWidth) return;
  const cs = getComputedStyle(view);
  const availW = view.clientWidth - parseFloat(cs.paddingLeft) - parseFloat(cs.paddingRight);
  const availH = view.clientHeight - parseFloat(cs.paddingTop) - parseFloat(cs.paddingBottom) - 40;
  let next = availW / canvas.offsetWidth;
  if (whole) next = Math.min(next, availH / canvas.offsetHeight);
  ccNetworkScale = 0; // force setNetworkScale to apply even when the value matches
  setNetworkScale(Math.min(1, next));
  view.scrollLeft = 0;
  if (whole) view.scrollTop = 0;
}

function centerNetworkOn(id) {
  const el = ccNetworkGraph && ccNetworkGraph.nodeFor(id);
  if (!el) return;
  const view = document.getElementById("ccNetworkView");
  const vr = view.getBoundingClientRect();
  const er = el.getBoundingClientRect();
  view.scrollLeft += er.left + er.width / 2 - (vr.left + vr.width / 2);
  view.scrollTop += er.top + er.height / 2 - (vr.top + vr.height / 2);
}

function updateNetworkTools() {
  const total = ccRuns.length;
  const info = document.getElementById("ccNetworkInfo");
  const matcher = networkMatcher();
  const hits = matcher ? ccRuns.filter(matcher).length : total;
  info.textContent = !total ? "" : matcher ? `${hits} of ${total} match` : `${total} job${total === 1 ? "" : "s"}`;
  const sel = ccNetworkSelected && ccRuns.find((r) => r.run_id === ccNetworkSelected);
  document.getElementById("ccNetworkOnlyBtn").disabled = !sel;
  document.getElementById("ccNetworkOnlyBtn").classList.toggle("active", ccNetworkOnly && !!sel);
  const selEl = document.getElementById("ccNetworkSelected");
  selEl.classList.toggle("hidden", !sel);
  if (sel) selEl.querySelector("span").textContent = sel.job_name || "job";
}

function selectNetworkJob(id) {
  ccNetworkSelected = id;
  if (!id) ccNetworkOnly = false;
  if (ccNetworkGraph && !(ccNetworkOnly && id)) ccNetworkGraph.setSelected(id);
  updateNetworkTools();
}

function renderNetwork() {
  if (ccNetworkSelected && !ccRuns.some((r) => r.run_id === ccNetworkSelected)) {
    ccNetworkSelected = null;
    ccNetworkOnly = false;
  }
  ccNetworkGraph = renderLineageGraph(networkRunsToShow(), {
    rowsEl: document.getElementById("ccNetworkRows"),
    svgEl: document.getElementById("ccNetworkEdges"),
    emptyEl: document.getElementById("ccNetworkEmpty"),
    direction: ccNetworkDirection,
    onNodeClick: reopenRun,
    onSelect: selectNetworkJob,
    hoverTrace: () => ccNetworkHover,
    selectedId: ccNetworkSelected,
    matchFn: networkMatcher(),
    nodeRenderer: lineageNodeInnerHtml,
  });
  // A big graph opens zoomed out to its full width rather than off the edge of
  // the screen; once the user has zoomed themselves, that is left alone.
  if (!ccNetworkUserZoomed && ccNetworkGraph && ccRuns.length > 30) {
    const canvas = document.getElementById("ccNetworkCanvas");
    const view = document.getElementById("ccNetworkView");
    if (canvas.offsetWidth > view.clientWidth) {
      fitNetwork();
      ccNetworkUserZoomed = false;
    }
  }
  applyNetworkZoom();
  updateNetworkTools();
}

(function wireNetworkControls() {
  const view = document.getElementById("ccNetworkView");
  const search = document.getElementById("ccNetworkSearch");
  search.addEventListener("input", () => {
    ccNetworkQuery = search.value;
    if (ccNetworkGraph) ccNetworkGraph.setMatcher(networkMatcher());
    updateNetworkTools();
  });
  search.addEventListener("keydown", (e) => {
    if (e.key === "Enter") {
      const m = networkMatcher();
      const first = m && (ccNetworkGraph ? ccNetworkGraph.runs() : []).find(m);
      if (first) { selectNetworkJob(first.run_id); centerNetworkOn(first.run_id); }
    } else if (e.key === "Escape") {
      search.value = ""; ccNetworkQuery = "";
      if (ccNetworkGraph) ccNetworkGraph.setMatcher(null);
      updateNetworkTools();
      e.stopPropagation();
    }
  });
  const hoverBox = document.getElementById("ccNetworkHover");
  hoverBox.checked = ccNetworkHover;
  hoverBox.addEventListener("change", () => {
    ccNetworkHover = hoverBox.checked;
    try { localStorage.setItem(CC_NETWORK_HOVER_KEY, ccNetworkHover ? "on" : "off"); } catch (e) { /* noop */ }
    // turning it off while a hover trace is showing (nothing selected) clears it
    if (!ccNetworkHover && ccNetworkGraph && !ccNetworkSelected) ccNetworkGraph.setSelected(null);
  });
  document.getElementById("ccNetworkOnlyBtn").addEventListener("click", () => {
    ccNetworkOnly = !ccNetworkOnly;
    renderNetwork();
    if (ccNetworkSelected) centerNetworkOn(ccNetworkSelected);
  });
  document.getElementById("ccNetworkClearBtn").addEventListener("click", () => {
    const wasOnly = ccNetworkOnly;
    selectNetworkJob(null);
    if (wasOnly) renderNetwork();
  });
  document.getElementById("ccNetworkZoomIn").addEventListener("click", () => setNetworkScale(ccNetworkScale * 1.25));
  document.getElementById("ccNetworkZoomOut").addEventListener("click", () => setNetworkScale(ccNetworkScale / 1.25));
  document.getElementById("ccNetworkFitBtn").addEventListener("click", () => fitNetwork(true));
  document.getElementById("ccNetworkResetBtn").addEventListener("click", () => setNetworkScale(1));

  // Alt/Ctrl + scroll zooms about the cursor (plain scroll still scrolls).
  view.addEventListener("wheel", (e) => {
    if (!(e.altKey || e.ctrlKey || e.metaKey)) return;
    e.preventDefault();
    setNetworkScale(ccNetworkScale * Math.exp(-e.deltaY * 0.0015), e.clientX, e.clientY);
  }, { passive: false });

  // Drag the background to pan; a click on it (no drag) lets go of the selection.
  let drag = null;
  view.addEventListener("mousedown", (e) => {
    if (e.button !== 0 || e.target.closest(".cc-network-node, #ccNetworkTools")) return;
    drag = { x: e.clientX, y: e.clientY, left: view.scrollLeft, top: view.scrollTop, moved: false };
  });
  window.addEventListener("mousemove", (e) => {
    if (!drag) return;
    const dx = e.clientX - drag.x, dy = e.clientY - drag.y;
    if (!drag.moved && Math.hypot(dx, dy) < 4) return;
    drag.moved = true;
    view.classList.add("panning");
    view.scrollLeft = drag.left - dx;
    view.scrollTop = drag.top - dy;
  });
  window.addEventListener("mouseup", () => {
    if (!drag) return;
    const wasClick = !drag.moved;
    drag = null;
    view.classList.remove("panning");
    if (wasClick && ccNetworkSelected) document.getElementById("ccNetworkClearBtn").click();
  });
  document.addEventListener("keydown", (e) => {
    if (e.key !== "Escape" || view.classList.contains("hidden") || !ccNetworkSelected) return;
    if (document.querySelector(".mini-dialog-overlay, .modal-overlay:not(.hidden)")) return;
    document.getElementById("ccNetworkClearBtn").click();
  });
})();

// Edges are computed from live DOM positions, so anything that moves the
// job boxes without changing what data is shown (opening/closing the Jobs
// sidebar, a browser window resize, the sidebar's own CSS transition still
// settling) has to trigger a recompute, or the lines stay drawn at their old
// coordinates while the boxes move out from under them. A ResizeObserver on
// the canvas (which stretches to fill the view -- see style.css's min-width:
// 100% -- so it resizes whenever the view's available width does) covers all
// of those causes in one place, including the transition: it keeps firing
// as the width animates and lands on the correct layout once it settles,
// rather than reading a mid-transition snapshot.
let networkResizeObserver = null;
function ensureNetworkResizeObserver() {
  if (networkResizeObserver || typeof ResizeObserver === "undefined") return;
  const canvas = document.getElementById("ccNetworkCanvas");
  if (!canvas) return;
  let raf = null;
  networkResizeObserver = new ResizeObserver(() => {
    if (ccView !== "network") return;
    if (raf) cancelAnimationFrame(raf);
    raf = requestAnimationFrame(() => renderNetwork());
  });
  networkResizeObserver.observe(canvas);
}

function renderCommandCenterViews() {
  document.getElementById("ccTableView").classList.toggle("hidden", ccView !== "table");
  document.getElementById("ccTimelineView").classList.toggle("hidden", ccView !== "timeline");
  document.getElementById("ccNetworkView").classList.toggle("hidden", ccView !== "network");
  // The direction button is shared between Timeline and Network (each keeps
  // its own direction state -- see ccDirection vs. ccNetworkDirection above)
  // rather than adding a second button, since only one of the two views is
  // ever visible at a time.
  // Label always states the CURRENTLY active setting ("Sort: ..." makes that
  // a status, not an instruction); the title says what clicking does, the
  // same state-vs-action split themeBtn uses.
  const dirBtn = document.getElementById("ccDirectionBtn");
  dirBtn.style.display = (ccView === "timeline" || ccView === "network") ? "inline-block" : "none";
  // No "Sort:" prefix -- a bare verb reads as an action to take, exactly the
  // ambiguity this label exists to avoid; the label IS the current setting.
  // Arrow follows the flow of time, not screen position: newest first is
  // "moving further back as you go" (up, against time) and oldest first is
  // "moving forward as you go" (down, with time) -- so newest points up and
  // oldest points down, regardless of which view puts which end on top.
  const newestFirst = ccView === "network" ? ccNetworkDirection === "desc" : ccDirection === "desc";
  dirBtn.textContent = newestFirst ? "Newest first ↑" : "Oldest first ↓";
  dirBtn.title = newestFirst
    ? "Currently showing newest jobs first — click to show oldest first"
    : "Currently showing oldest jobs first — click to show newest first";
  if (ccView === "table") renderTable();
  else if (ccView === "timeline") renderTimeline();
  else { ensureNetworkResizeObserver(); renderNetwork(); }
}

// Coalesced: a refresh requested while one is in flight just runs once more
// when it ends (rather than racing it), and a refresh whose data is identical
// to what's on screen skips the re-render -- both matter now that the list
// refreshes on every pushed job event and on a timer (issue #79), not only on
// the occasional click. keepOnError: a background refresh failing (backend
// restarting, session expired) leaves the table as it was instead of blanking it.
let ccRefreshInFlight = false;
let ccRefreshQueued = false;
let ccLastSnapshot = null;

async function refreshCommandCenter({ keepOnError = false } = {}) {
  if (ccRefreshInFlight) { ccRefreshQueued = true; return; }
  ccRefreshInFlight = true;
  try {
    let next;
    try {
      const proj = await api("/api/project");
      next = proj.history || [];
    } catch (err) {
      if (keepOnError) return;
      next = [];
    }
    const snapshot = JSON.stringify(next);
    ccRuns = next;
    if (snapshot === ccLastSnapshot) return;
    ccLastSnapshot = snapshot;
    renderCommandCenterViews();
  } finally {
    ccRefreshInFlight = false;
    if (ccRefreshQueued) { ccRefreshQueued = false; refreshCommandCenter({ keepOnError }); }
  }
}

// --- Live Command Center (issue #79) ---------------------------------------
// The backend pushes {"type": "runs_changed"} on /ws/events whenever any job's
// state is recorded; we just re-fetch the list (debounced, so a burst of
// changes is one refresh). A slow poll stays as a safety net for what the
// backend can't see happening -- jobs run from RELION's own GUI, a job on
// SLURM finishing between polls -- and for when the socket is down.
{
  const LIVE_POLL_MS = 10000;
  const liveEl = document.getElementById("ccLive");
  let eventsWs = null;
  let reconnectDelay = 1000;
  let debounce = null;

  function setLive(on) {
    liveEl.classList.toggle("live", on);
    liveEl.textContent = on ? "● live" : "○ polling";
    liveEl.title = on
      ? "Job status updates arrive instantly."
      : `Live connection is down; the job list is re-checked every ${LIVE_POLL_MS / 1000}s.`;
  }
  function scheduleRefresh() {
    clearTimeout(debounce);
    debounce = setTimeout(() => refreshCommandCenter({ keepOnError: true }), 250);
  }
  function connectEvents() {
    const proto = location.protocol === "https:" ? "wss" : "ws";
    try {
      eventsWs = new WebSocket(`${proto}://${location.host}/ws/events`);
    } catch (e) {
      setTimeout(connectEvents, reconnectDelay);
      return;
    }
    eventsWs.onopen = () => { reconnectDelay = 1000; setLive(true); scheduleRefresh(); };
    eventsWs.onmessage = (evt) => {
      let msg;
      try { msg = JSON.parse(evt.data); } catch (e) { return; }
      if (msg.type === "runs_changed") scheduleRefresh();
    };
    eventsWs.onclose = () => {
      setLive(false);
      eventsWs = null;
      setTimeout(connectEvents, reconnectDelay);
      reconnectDelay = Math.min(reconnectDelay * 2, 15000);
    };
    eventsWs.onerror = () => { try { eventsWs.close(); } catch (e) { /* noop */ } };
  }
  setLive(false);
  connectEvents();
  setInterval(() => {
    if (document.visibilityState === "visible") refreshCommandCenter({ keepOnError: true });
  }, LIVE_POLL_MS);
  document.addEventListener("visibilitychange", () => {
    if (document.visibilityState === "visible") refreshCommandCenter({ keepOnError: true });
  });
  // A running job's duration ticks every second without another fetch.
  setInterval(() => {
    document.querySelectorAll("[data-live-start]").forEach((el) => {
      el.innerHTML = formatDuration(Number(el.dataset.liveStart), null, false);
    });
  }, 1000);
}

async function reopenRun(run) {
  // Note: openJobPopup fetches the job definition fresh from
  // /api/jobs/{internal_name} and uses ITS is_custom flag throughout, so we
  // don't need (and shouldn't try) to infer custom-vs-RELION from the run
  // summary here.
  if (run.source === "relion") {
    if (!run.internal_name) {
      errorDialog(
        `This job's type ("${run.relion_type_label || "unknown"}") isn't one ` +
        `RELION-US knows, so its form can't be opened. Its output directory is ` +
        `${run.cwd || "unknown"}.`
      );
      return;
    }
    // Fetch the detail so the form opens with the values RELION actually ran
    // with (from the job's own job.star), not this job type's defaults.
    try {
      run = await api(`/api/runs/${encodeURIComponent(run.run_id)}`);
    } catch (err) {
      errorDialog("Could not read this job from RELION's pipeline: " + err.message);
      return;
    }
  }
  openJobPopup(run.internal_name, run.display_name || run.internal_name, run);
}

// --- Job drafts (issue #73) -- inputs saved without running, reopened via
// the same cloneFieldValues prefill path Clone already uses (see
// openJobPopup's draftId). Lives in its own small dropdown off the Command
// Center toolbar, mirroring the top-bar Menu dropdown's open/close idiom
// (click-outside via containment check, Escape to dismiss) rather than a
// row type bolted onto the table/timeline/network views, which all assume
// a real run's shape (status, started_at, duration, charts).
let ccDrafts = [];

async function refreshDrafts() {
  try {
    ccDrafts = await api("/api/drafts");
  } catch (err) {
    ccDrafts = [];
  }
  renderDraftsPanel();
}

function renderDraftsPanel() {
  const countEl = document.getElementById("draftsCount");
  countEl.textContent = String(ccDrafts.length);
  countEl.classList.toggle("hidden", ccDrafts.length === 0);

  const listEl = document.getElementById("draftsList");
  document.getElementById("draftsEmpty").classList.toggle("hidden", ccDrafts.length > 0);

  const sorted = ccDrafts.slice().sort((a, b) => (b.saved_at || 0) - (a.saved_at || 0));
  listEl.innerHTML = sorted.map((d) => `
    <div class="menu-item drafts-row" data-draft-id="${escapeHtml(d.draft_id)}" role="menuitem">
      <span class="drafts-row-label" title="Reopen this draft">
        ${escapeHtml(d.display_name || d.internal_name)}
        <span class="drafts-row-time">saved ${formatTimestamp(d.saved_at)}</span>
      </span>
      <button type="button" class="btn drafts-row-delete" data-draft-id="${escapeHtml(d.draft_id)}" title="Discard this draft">✕</button>
    </div>
  `).join("");

  listEl.querySelectorAll(".drafts-row-label").forEach((el) => {
    el.addEventListener("click", () => {
      const row = el.closest(".drafts-row");
      const draft = ccDrafts.find((d) => d.draft_id === row.dataset.draftId);
      if (!draft) return;
      document.getElementById("draftsPanel").classList.add("hidden");
      openJobPopup(draft.internal_name, draft.display_name || draft.internal_name, null, {
        cloneFieldValues: draft.field_values, draftId: draft.draft_id,
      });
    });
  });
  listEl.querySelectorAll(".drafts-row-delete").forEach((btn) => {
    btn.addEventListener("click", async (e) => {
      e.stopPropagation();
      try {
        await api(`/api/drafts/${btn.dataset.draftId}`, { method: "DELETE" });
        await refreshDrafts();
      } catch (err) {
        errorDialog("Could not discard this draft: " + err.message);
      }
    });
  });
}

{
  const draftsWrap = document.getElementById("draftsWrap");
  const draftsBtn = document.getElementById("draftsBtn");
  const draftsPanel = document.getElementById("draftsPanel");
  let closeDraftsListeners = null;

  function closeDraftsPanel() {
    draftsPanel.classList.add("hidden");
    if (closeDraftsListeners) { closeDraftsListeners(); closeDraftsListeners = null; }
  }

  function openDraftsPanel() {
    draftsPanel.classList.remove("hidden");
    const onDocClick = (e) => { if (!draftsWrap.contains(e.target)) closeDraftsPanel(); };
    const onEsc = (e) => { if (e.key === "Escape") closeDraftsPanel(); };
    document.addEventListener("click", onDocClick);
    document.addEventListener("keydown", onEsc);
    closeDraftsListeners = () => {
      document.removeEventListener("click", onDocClick);
      document.removeEventListener("keydown", onEsc);
    };
  }

  draftsBtn.addEventListener("click", (e) => {
    e.stopPropagation();
    draftsPanel.classList.contains("hidden") ? openDraftsPanel() : closeDraftsPanel();
  });
}

document.querySelectorAll(".cc-view-btn").forEach((btn) => {
  btn.addEventListener("click", () => {
    ccView = btn.dataset.view;
    try { localStorage.setItem(CC_VIEW_KEY, ccView); } catch (e) { /* noop */ }
    document.querySelectorAll(".cc-view-btn").forEach((b) => b.classList.toggle("active", b === btn));
    renderCommandCenterViews();
  });
});
document.querySelectorAll(".cc-view-btn").forEach((b) => b.classList.toggle("active", b.dataset.view === ccView));

document.getElementById("ccDirectionBtn").addEventListener("click", () => {
  if (ccView === "network") {
    ccNetworkDirection = ccNetworkDirection === "asc" ? "desc" : "asc";
    try { localStorage.setItem(CC_NETWORK_DIRECTION_KEY, ccNetworkDirection); } catch (e) { /* noop */ }
  } else {
    ccDirection = ccDirection === "desc" ? "asc" : "desc";
    try { localStorage.setItem(CC_DIRECTION_KEY, ccDirection); } catch (e) { /* noop */ }
  }
  renderCommandCenterViews();
});

document.querySelectorAll("#ccTable th[data-sort]").forEach((th) => {
  th.addEventListener("click", () => {
    const key = th.dataset.sort;
    if (ccSort.key === key) {
      ccSort.dir = ccSort.dir === "asc" ? "desc" : "asc";
    } else {
      ccSort = { key, dir: key === "started_at" ? "desc" : "asc" };
    }
    renderTable();
  });
});

// --- Two-way sync with RELION's own pipeline ---------------------------------
// When on, a job run here is registered in the project's default_pipeline.star
// (through RELION's own relion_pipeliner, never by writing that file directly),
// so RELION's GUI lists it too and you can move between the two.

const pipelineSyncBtn = document.getElementById("pipelineSyncBtn");
let pipelineSyncState = { enabled: false, available: false, locked: false };

function renderPipelineSyncButton() {
  const { enabled, available, locked } = pipelineSyncState;
  // Hidden entirely when relion_pipeliner isn't installed: a control that
  // can't do anything is worse than no control.
  pipelineSyncBtn.classList.toggle("hidden", !available);
  if (!available) return;
  pipelineSyncBtn.textContent = enabled ? "⇄ RELION sync: on" : "⇄ RELION sync: off";
  pipelineSyncBtn.classList.toggle("active", enabled);
  pipelineSyncBtn.title = enabled
    ? "Jobs run here are recorded in this project's default_pipeline.star, so RELION's own GUI lists them too."
      + (locked ? " (RELION currently holds the pipeline lock — updates will wait for it.)" : "")
    : "Jobs run here are tracked only by RELION-US. Turn on to record them in RELION's own pipeline as well.";
}

async function refreshPipelineSync() {
  try {
    pipelineSyncState = await api("/api/project/pipeline-sync");
  } catch (err) {
    pipelineSyncState = { enabled: false, available: false, locked: false };
  }
  renderPipelineSyncButton();
  await maybeWarnAboutOpenRelionGuis();
}

// RELION-US now writes directly into this project's default_pipeline.star
// for one specific thing (a job's Running/Succeeded/Failed/Aborted status --
// see backend/pipeline_bridge.py's set_process_status, the one deliberate
// exception to "never hand-write that file", added because relion_pipeliner's
// own CLI has no other way to reach those statuses without re-executing a
// job's real command). That write takes the same .relion_lock mutex RELION's
// own GUI does, which protects against two AUTOMATED writers colliding -- but
// a native RELION GUI that already has this project open keeps its OWN
// in-memory copy of the pipeline, edited and re-saved from THAT copy on its
// own schedule, with no way for this app to coordinate with it. RELION-US is
// meant to be usable as the sole day-to-day UI for a project with this on;
// shown every time a project loads (not just once, ever) since leaving a
// native GUI open is easy to forget about across sessions -- same reasoning
// as this app's own "ask about the login password every startup" choice.
function maybeWarnAboutOpenRelionGuis() {
  // .enabled reflects the SETTING alone (defaults to true now -- see
  // project_manager.pipeline_sync_setting's own comment), which on a
  // machine with no relion_pipeliner installed at all would otherwise
  // still trigger this warning for a sync that can never actually do
  // anything. .available is whether the binary genuinely exists; both
  // must hold for sync to be doing anything real (see backend's own
  // pipeline_sync_enabled, which ANDs the same two things).
  if (!pipelineSyncState.enabled || !pipelineSyncState.available) return Promise.resolve();
  return errorDialog(
    "RELION sync is on for this project: RELION-US now updates this project's " +
    "default_pipeline.star directly (job status only), not just through " +
    "RELION's own relion_pipeliner.\n\n" +
    "Close any native RELION GUI you have open on this project folder before " +
    "continuing — a GUI that's already open keeps its own copy of the pipeline " +
    "and won't see these updates, which risks corrupting the project if both " +
    "write to it. Use one UI at a time or risk corrupting the project files."
  );
}

pipelineSyncBtn.addEventListener("click", async () => {
  const turningOn = !pipelineSyncState.enabled;
  if (turningOn) {
    const ok = await confirmDialog(
      "Record jobs run here in this project's default_pipeline.star?\n\n" +
      "RELION's own GUI will then list them, so you can switch between the two. " +
      "RELION-US asks RELION's own relion_pipeliner to add each job and compute " +
      "its node graph, but does directly update one thing itself: a job's " +
      "Running/Succeeded/Failed status (relion_pipeliner's CLI has no other way " +
      "to reach those without re-executing the job's real command).\n\n" +
      "Close any native RELION GUI you have open on this project before turning " +
      "this on, and use RELION-US as the only interface to it afterward — a GUI " +
      "that's already open won't see these updates and risks corrupting the " +
      "project if both write to it.\n\n" +
      "Jobs already run here are not added retrospectively.",
      { confirmLabel: "Turn on" }
    );
    if (!ok) return;
  }
  try {
    pipelineSyncState = await api("/api/project/pipeline-sync", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ enabled: turningOn }),
    });
  } catch (err) {
    errorDialog("Could not change RELION sync: " + err.message);
  }
  renderPipelineSyncButton();
});

// --- Project switching -------------------------------------------------

const projectDirLabel = document.getElementById("projectDirLabel");
const changeProjectBtn = document.getElementById("changeProjectBtn");
const projectModalOverlay = document.getElementById("projectModalOverlay");
const projectPathInput = document.getElementById("projectPathInput");
const newFolderNameInput = document.getElementById("newFolderNameInput");
const projectBrowser = document.getElementById("projectBrowser");
const projectModalError = document.getElementById("projectModalError");
const notAProjectOverlay = document.getElementById("notAProjectOverlay");
const notAProjectError = document.getElementById("notAProjectError");

let pendingProjectPath = null; // path awaiting a "start new / pick different" decision

// Bumped synchronously by every browseTo() call (Go, a folder row, a recent
// entry, openProjectModal's own auto-load of the current project...) and by
// typing into the path box, so a slow response that lands after a newer
// navigation has already started can recognize it's stale and skip itself,
// instead of clobbering browsing the user has already done in the meantime.
let browseGeneration = 0;

function showModalError(el, message) {
  el.textContent = message;
  el.classList.remove("hidden");
}

function clearModalError(el) {
  el.textContent = "";
  el.classList.add("hidden");
}

async function refreshProjectLabel() {
  try {
    const proj = await api("/api/project");
    cachedProjectPath = proj.path;   // used by the file picker
    shownProjectPath = proj.path;
    projectDirLabel.textContent = proj.path;
    projectDirLabel.title = proj.path;
    // Optional auto-switch: only act on an unambiguous hint ('tomo' or
    // 'spa'). 'mixed' (project has run both) and 'unknown' (new project, or
    // no default_pipeline.star to read yet) leave the toggle exactly where
    // it was — manual switching is the correct fallback there, per request.
    if (proj.pipeline_hint === "tomo" || proj.pipeline_hint === "spa") {
      // persist:false — an auto-detected hint must not overwrite the user's
      // own remembered choice (same localStorage key).
      setPipelineFilter(proj.pipeline_hint, { persist: false });
    }
  } catch (err) {
    projectDirLabel.textContent = "(unknown project)";
  }
}

async function browseTo(path) {
  const myGeneration = ++browseGeneration;
  try {
    const listing = await api("/api/project/browse", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ path }),
    });
    if (myGeneration !== browseGeneration) return; // superseded by a newer browseTo() while this was in flight
    clearModalError(projectModalError);
    projectPathInput.value = listing.path;
    renderBrowser(listing);
  } catch (err) {
    if (myGeneration !== browseGeneration) return;
    showModalError(projectModalError, err.message);
  }
}

function renderBrowser(listing) {
  projectBrowser.innerHTML = "";
  if (listing.is_relion_project) {
    const badge = document.createElement("div");
    badge.className = "project-badge ok";
    badge.textContent = "✓ Looks like a RELION project";
    projectBrowser.appendChild(badge);
  }
  if (listing.parent) {
    const up = document.createElement("div");
    up.className = "browser-entry";
    up.textContent = "⬆ ..";
    up.addEventListener("click", () => browseTo(listing.parent));
    projectBrowser.appendChild(up);
  }
  listing.entries.filter((e) => e.is_dir).forEach((entry) => {
    const row = document.createElement("div");
    row.className = "browser-entry";
    row.textContent = "📁 " + entry.name;
    const childPath = listing.path.replace(/\/+$/, "") + "/" + entry.name;
    row.addEventListener("click", () => browseTo(childPath));
    projectBrowser.appendChild(row);
  });
  if (!listing.entries.some((e) => e.is_dir)) {
    const none = document.createElement("div");
    none.className = "browser-entry";
    none.style.cursor = "default";
    none.style.color = "var(--text-dim)";
    none.textContent = "(no subfolders)";
    projectBrowser.appendChild(none);
  }
}

// --- Recent projects ------------------------------------------------------
// Server-side cache (project_manager.load_recent_projects), not localStorage:
// the paths belong to the machine running the backend, so they must survive a
// different browser, a different machine, and a page reload on a cluster.

const recentProjectsWrap = document.getElementById("recentProjectsWrap");
const recentProjectsList = document.getElementById("recentProjectsList");

function renderRecentProjects(recent) {
  recentProjectsList.innerHTML = "";
  if (!recent || !recent.length) {
    recentProjectsWrap.classList.add("hidden");
    return;
  }
  recentProjectsWrap.classList.remove("hidden");
  recent.forEach((entry) => {
    const row = document.createElement("div");
    row.className = "recent-entry" + (entry.exists ? "" : " missing");
    row.title = entry.exists
      ? entry.path
      : entry.path + "  (folder no longer exists)";

    const label = document.createElement("span");
    label.className = "recent-entry-label";
    const name = document.createElement("span");
    name.className = "recent-entry-name";
    name.textContent = entry.name;
    const dir = document.createElement("span");
    dir.className = "recent-entry-path";
    dir.textContent = entry.path;
    label.appendChild(name);
    label.appendChild(dir);
    row.appendChild(label);

    // One click browses to it and fills the path box, rather than switching
    // outright — same two-step confirm as any other folder, so a mis-click on
    // a list of similar-looking paths can't move the app out from under a
    // running job. Double-click is the shortcut for "yes, this one".
    row.addEventListener("click", () => browseTo(entry.path));
    row.addEventListener("dblclick", () => {
      projectPathInput.value = entry.path;
      document.getElementById("projectSwitchBtn").click();
    });

    const forget = document.createElement("button");
    forget.type = "button";
    forget.className = "recent-forget";
    forget.textContent = "✕";
    forget.title = "Remove from this list (does not delete the folder)";
    forget.addEventListener("click", async (e) => {
      e.stopPropagation();          // don't also browse into it
      try {
        const resp = await api("/api/project/recent/remove", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ path: entry.path }),
        });
        renderRecentProjects(resp.recent);
      } catch (err) {
        showModalError(projectModalError, err.message);
      }
    });
    row.appendChild(forget);
    recentProjectsList.appendChild(row);
  });
}

async function refreshRecentProjects() {
  try {
    const resp = await api("/api/project/recent");
    renderRecentProjects(resp.recent);
  } catch (err) {
    // A missing/unreadable cache must not block the dialog — the browser
    // below it is the primary way in.
    renderRecentProjects([]);
  }
}

async function openProjectModal() {
  projectModalOverlay.classList.remove("hidden");
  clearModalError(projectModalError);
  newFolderNameInput.value = "";
  projectPathInput.value = "";
  refreshRecentProjects();
  // Both branches below are real network round-trips, during which the user
  // can already have navigated elsewhere (typed a path, hit Go, clicked a
  // folder row, clicked a recent project). browseGeneration is bumped
  // synchronously by every such action, so snapshotting it here and checking
  // it back lets a late response recognize it's stale and bail instead of
  // clobbering browsing the user has already done in the meantime --
  // checking projectPathInput's value isn't enough, since a browseTo() in
  // flight doesn't update it until its own response arrives, and typing
  // alone never goes through browseTo() at all until Go/Enter is pressed.
  const generationAtOpen = browseGeneration;
  api("/api/project").then((proj) => {
    if (browseGeneration !== generationAtOpen) return;
    projectPathInput.value = proj.path;
    browseTo(proj.path);
  }).catch(async () => {
    // No project currently open (e.g. first launch) -- Settings'
    // "Default project-browse folder" gives a starting point instead of a
    // blank browser; unset, this is unchanged from before (browseTo("")).
    const settings = await ensureGlobalSettings();
    if (browseGeneration !== generationAtOpen) return;
    browseTo(settings["project_browse.default_folder"] || "");
  });
}

function closeProjectModal() {
  projectModalOverlay.classList.add("hidden");
}

async function onProjectChanged() {
  await refreshProjectLabel();
  await refreshCommandCenter();
  await refreshPipelineSync();   // the setting is per project
  await refreshDrafts();         // drafts are per project too (issue #73)
}

changeProjectBtn.addEventListener("click", openProjectModal);
document.getElementById("projectModalCancelBtn").addEventListener("click", closeProjectModal);
document.getElementById("projectPathGoBtn").addEventListener("click", () => browseTo(projectPathInput.value.trim()));
projectPathInput.addEventListener("keydown", (e) => {
  if (e.key === "Enter") browseTo(projectPathInput.value.trim());
});
// Typing into the path box (unlike a folder/recent-entry click, Up, or Go --
// all of which go through browseTo() and bump browseGeneration themselves)
// doesn't call browseTo() until Enter/Go is pressed. Without this, openProjectModal's
// own auto-load of the current project can resolve in that gap and overwrite
// what the user just typed before they ever get to press Go.
projectPathInput.addEventListener("input", () => { browseGeneration++; });
newFolderNameInput.addEventListener("keydown", (e) => {
  if (e.key === "Enter") document.getElementById("createFolderBtn").click();
});

document.getElementById("createFolderBtn").addEventListener("click", async () => {
  const name = newFolderNameInput.value.trim();
  if (!name) {
    showModalError(projectModalError, "Enter a folder name first.");
    return;
  }
  const parent = projectPathInput.value.trim();
  if (!parent) {
    showModalError(projectModalError, "Browse to a location first.");
    return;
  }
  const target = parent.replace(/\/+$/, "") + "/" + name;
  try {
    const resp = await api("/api/project/create-folder", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ path: target }),
    });
    if (!resp.ok) {
      showModalError(projectModalError, resp.message || "Could not create folder.");
      return;
    }
    clearModalError(projectModalError);
    newFolderNameInput.value = "";
    projectPathInput.value = resp.path;
    renderBrowser(resp.listing);
  } catch (err) {
    showModalError(projectModalError, err.message);
  }
});

document.getElementById("projectSwitchBtn").addEventListener("click", async () => {
  const target = projectPathInput.value.trim();
  if (!target) return;
  try {
    const resp = await api("/api/project/switch", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ path: target }),
    });
    if (!resp.ok) {
      pendingProjectPath = target;
      closeProjectModal();
      clearModalError(notAProjectError);
      notAProjectOverlay.classList.remove("hidden");
      return;
    }
    closeProjectModal();
    await onProjectChanged();
  } catch (err) {
    showModalError(projectModalError, "Could not switch project: " + err.message);
  }
});

document.getElementById("startNewProjectBtn").addEventListener("click", async () => {
  if (!pendingProjectPath) return;
  try {
    const resp = await api("/api/project/init", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ path: pendingProjectPath }),
    });
    if (!resp.ok) {
      showModalError(notAProjectError, resp.message || "Could not start new project here.");
      return;
    }
    notAProjectOverlay.classList.add("hidden");
    clearModalError(notAProjectError);
    pendingProjectPath = null;
    await onProjectChanged();
  } catch (err) {
    showModalError(notAProjectError, "Could not start new project: " + err.message);
  }
});

document.getElementById("pickDifferentFolderBtn").addEventListener("click", () => {
  notAProjectOverlay.classList.add("hidden");
  clearModalError(notAProjectError);
  pendingProjectPath = null;
  openProjectModal();
});

// ==========================================================================
// Tomogram / particle-pick visualizer (a tool, not a job). Server slices the
// MRC (mrcfile mmap -> PNG); picks are overlaid client-side using
// DeepETPicker's model: a particle shows on every slice within +/-(diameter/2)
// of its centre, with radius sqrt(r^2 - delta^2). See backend/viz.py.
// ==========================================================================

function choiceDialog(message, choices) {
  // choices: [{key,label,danger?}] -> resolves to key (or null if dismissed)
  return new Promise((resolve) => {
    const overlay = document.createElement("div");
    overlay.className = "mini-dialog-overlay";
    const box = document.createElement("div");
    box.className = "mini-dialog";
    const msg = document.createElement("div");
    msg.textContent = message;
    const actions = document.createElement("div");
    actions.className = "mini-dialog-actions";
    choices.forEach((c) => {
      const b = document.createElement("button");
      b.className = "btn" + (c.danger ? " danger" : "") + (c.primary ? " primary" : "");
      b.textContent = c.label;
      b.addEventListener("click", () => { overlay.remove(); resolve(c.key); });
      actions.appendChild(b);
    });
    box.appendChild(msg); box.appendChild(actions); overlay.appendChild(box);
    document.body.appendChild(overlay);
  });
}

// Global (per-user) stored defaults -- WinBox popup like Visualize/Analyze
// (leave-it-open-while-you-work), not the Change Project modal's
// must-resolve-before-continuing pattern, since there's nothing here that
// blocks the rest of the app.
let currentSettingsWinbox = null;
async function openSettingsPopup() {
  if (currentSettingsWinbox) { try { currentSettingsWinbox.close(); } catch (err) {} currentSettingsWinbox = null; }

  let current;
  try {
    current = (await api("/api/settings")).settings;
  } catch (err) {
    errorDialog("Could not load settings: " + err.message);
    return;
  }

  const body = document.createElement("div");
  body.className = "settings-popup";
  body.innerHTML = `
    <section class="settings-section">
      <h3>Job-run defaults</h3>
      <p class="settings-hint">Pre-fills these on every NEW job of a type that
        has them. Reopening a job you already ran always shows what it
        actually ran with -- these never override recorded history.</p>
      <label>MPI procs <input type="number" min="1" data-key="job_defaults.nr_mpi"></label>
      <label>Threads <input type="number" min="1" data-key="job_defaults.nr_threads"></label>
      <label>GPU IDs <input type="text" placeholder="e.g. 0 or 0:1" data-key="job_defaults.gpu_ids"></label>
      <label>Additional arguments <input type="text" data-key="job_defaults.other_args"></label>
    </section>
    <section class="settings-section">
      <h3>SLURM cluster defaults</h3>
      <p class="settings-hint">Pre-fills the job popup's "Submit to SLURM
        cluster" fields. Leave blank for none -- these are just a
        convenience so you don't retype your account/partition every time.</p>
      <label>Account/allocation <input type="text" placeholder="e.g. mygroup" data-key="slurm.account"></label>
      <label>Partition <input type="text" placeholder="e.g. gpu, standard" data-key="slurm.partition"></label>
      <label>Default time limit <input type="text" placeholder="e.g. 24:00:00" data-key="slurm.default_time"></label>
      <label>Default memory <input type="text" placeholder="e.g. 32G" data-key="slurm.default_mem"></label>
    </section>
    <section class="settings-section">
      <h3>App behavior</h3>
      <label>Progress tab refresh (seconds) <input type="number" min="1" data-key="progress.refresh_interval_s"></label>
      <label>Images every N iterations (default) <input type="number" min="1" data-key="progress.images_every_n_default"></label>
      <label>Default project-browse folder <input type="text" placeholder="/path/to/start/from" data-key="project_browse.default_folder"></label>
      <label>When Overwrite re-runs a job
        <select data-key="overwrite.old_job">
          <option value="erase">Erase the old output</option>
          <option value="trash">Move it to Trash first</option>
        </select>
      </label>
      <p class="settings-hint">Erasing frees disk space straight away and a re-run
        reproduces most results. Trash keeps the old job recoverable (as RELION
        does) until you empty it.</p>
    </section>
    <div class="settings-actions">
      <button class="btn" data-role="cancel">Cancel</button>
      <button class="btn primary" data-role="save">Save</button>
    </div>
  `;
  body.querySelectorAll("[data-key]").forEach((el) => {
    const v = current[el.dataset.key];
    if (el.type === "checkbox") el.checked = !!v;
    else if (v !== null && v !== undefined) el.value = v;
  });

  body.querySelector('[data-role="save"]').addEventListener("click", async () => {
    const values = {};
    body.querySelectorAll("[data-key]").forEach((el) => {
      const key = el.dataset.key;
      if (el.type === "checkbox") { values[key] = el.checked; return; }
      const raw = el.value.trim();
      values[key] = raw === "" ? null : (el.type === "number" ? Number(raw) : raw);
    });
    try {
      await api("/api/settings", {
        method: "PUT",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ values }),
      });
      invalidateGlobalSettingsCache(); // re-fetched on the next job popup / usage
      win.close();
    } catch (err) {
      errorDialog("Could not save settings: " + err.message);
    }
  });
  body.querySelector('[data-role="cancel"]').addEventListener("click", () => win.close());

  const win = new WinBox({
    title: "Settings", width: "480px", height: "580px", x: "center", y: "center",
    mount: body, class: ["settings-winbox"],
    onclose: () => { currentSettingsWinbox = null; return false; },
  });
  currentSettingsWinbox = win;
}

// Job Recovery (issue #2) -- mirrors real RELION's own Delete-moves-to-
// -Trash + Undelete + separate-Empty-trash model (see job_runner.py's
// module docstring on delete_run/restore_from_trash for the full
// citation). "Restore" puts a trashed job back in its exact original
// slot (POST /api/trash/restore); "Clone as new job" instead reuses the
// EXISTING Clone code path unchanged (openJobPopup's cloneFieldValues --
// same one cloneBtn already uses in a live job's popup), opening a fresh,
// newly-numbered job pre-filled from the trashed job's recovered
// settings -- exactly the two options issue #2 asked for, offered
// together since a trashed job "may be missing things or have issues"
// (job_star_available reports concretely whether this recovery used
// RELION's own job.star record or only this app's own last-known snapshot).
let currentTrashWinbox = null;

async function openTrashPopup() {
  if (currentTrashWinbox) { try { currentTrashWinbox.close(); } catch (err) {} currentTrashWinbox = null; }

  const body = document.createElement("div");
  body.className = "trash-popup";

  async function refresh() {
    let trash;
    try {
      trash = (await api("/api/trash")).trash;
    } catch (err) {
      body.innerHTML = `<p class="trash-error">Could not load Trash: ${escapeHtml(err.message)}</p>`;
      return;
    }
    if (!trash.length) {
      body.innerHTML = `<p class="trash-hint">Trash is empty. Deleting a job with "remove files" checked moves it here instead of destroying it right away.</p>`;
      return;
    }
    body.innerHTML = `
      <div class="trash-actions-top">
        <button class="btn danger" data-role="empty-trash">🗑 Empty Trash (${trash.length})</button>
      </div>
      <table class="trash-table">
        <thead><tr><th>Job</th><th>Type</th><th>Deleted</th><th>Recovery</th><th></th></tr></thead>
        <tbody>
          ${trash.map((e, i) => `
            <tr data-index="${i}">
              <td>${escapeHtml(e.alias || e.job_name || `job${String(e.job_number).padStart(3, "0")}`)}</td>
              <td>${escapeHtml(e.display_name || e.internal_name)}</td>
              <td>${formatTimestamp(e.deleted_at)}</td>
              <td>${e.job_star_available
                ? '<span class="trash-recovery-full" title="Recovered from RELION\'s own job.star -- the same record reopening any RELION-native job reads">RELION job.star</span>'
                : '<span class="trash-recovery-partial" title="job.star was not written for this job (two-way RELION sync was off when it ran) -- recovered from RELION-US\'s own last-known settings instead">RELION-US snapshot</span>'}
              </td>
              <td class="trash-row-actions">
                <button class="btn" data-action="restore">↩ Restore</button>
                <button class="btn" data-action="clone">⎘ Clone as new job</button>
                <button class="btn danger" data-action="delete-forever">✕</button>
              </td>
            </tr>`).join("")}
        </tbody>
      </table>
    `;

    body.querySelector('[data-role="empty-trash"]').addEventListener("click", async () => {
      const ok = await confirmDialog(
        `Permanently delete all ${trash.length} job(s) in Trash? This cannot be undone.`,
        { confirmLabel: "Empty Trash", danger: true }
      );
      if (!ok) return;
      try {
        await api("/api/trash", { method: "DELETE" });
        await refresh();
      } catch (err) {
        errorDialog("Could not empty Trash: " + err.message);
      }
    });

    trash.forEach((entry, i) => {
      const row = body.querySelector(`tr[data-index="${i}"]`);
      const label = entry.alias || entry.job_name || `job${String(entry.job_number).padStart(3, "0")}`;
      const staleness = entry.job_star_available
        ? ""
        : " Its settings are reconstructed from RELION-US's own last-known values, not RELION's own record, since job.star wasn't available.";

      row.querySelector('[data-action="restore"]').addEventListener("click", async () => {
        const ok = await confirmDialog(
          `Restore "${label}" (${entry.display_name || entry.internal_name})?\n\nDeleted ${formatTimestamp(entry.deleted_at).replace(/<[^>]+>/g, "")}. It may be missing files or have stale references.${staleness}\n\nConsider "Clone as new job" instead if you just want its settings, not this exact job slot back.`,
          { confirmLabel: "Restore", danger: false }
        );
        if (!ok) return;
        try {
          const run = await api("/api/trash/restore?" + new URLSearchParams({ trash_id: entry.trash_id }), { method: "POST" });
          currentTrashWinbox.close();
          refreshCommandCenter();
          openJobPopup(run.internal_name, run.display_name || run.internal_name, run);
        } catch (err) {
          errorDialog("Could not restore: " + err.message);
        }
      });

      row.querySelector('[data-action="clone"]').addEventListener("click", async () => {
        const ok = await confirmDialog(
          `Clone "${label}" (${entry.display_name || entry.internal_name}) as a fresh new job, pre-filled with its recovered settings?${staleness}\n\nThis does NOT restore the original job slot or touch Trash -- it only opens a new, separately-numbered job popup.`,
          { confirmLabel: "Clone as new job", danger: false }
        );
        if (!ok) return;
        currentTrashWinbox.close();
        openJobPopup(entry.internal_name, entry.display_name || entry.internal_name, null, {
          cloneFieldValues: entry.field_values || {},
        });
      });

      row.querySelector('[data-action="delete-forever"]').addEventListener("click", async () => {
        const ok = await confirmDialog(
          `Permanently delete "${label}"? This cannot be undone.`,
          { confirmLabel: "Delete forever", danger: true }
        );
        if (!ok) return;
        try {
          await api("/api/trash?" + new URLSearchParams({ trash_id: entry.trash_id }), { method: "DELETE" });
          await refresh();
        } catch (err) {
          errorDialog("Could not permanently delete: " + err.message);
        }
      });
    });
  }

  await refresh();

  const win = new WinBox({
    title: "Trash", width: "620px", height: "480px", x: "center", y: "center",
    mount: body, class: ["trash-winbox"],
    onclose: () => { currentTrashWinbox = null; return false; },
  });
  currentTrashWinbox = win;
}

// A real interactive shell in the browser, for quick shell tasks (ls, tail
// -f, git, editing a config) without a second SSH session. One at a time,
// matching the Trash/Settings/Job popup singleton convention -- open a
// second browser tab for a second shell. Uses vendored xterm.js
// (frontend/vendor/) for real ANSI/cursor/scrollback rendering; the
// backend side is /ws/terminal (backend/main.py), a pty-backed shell in
// backend/terminal_session.py.
let currentTerminalWinbox = null;
function openTerminalPopup() {
  if (currentTerminalWinbox) {
    try { currentTerminalWinbox.close(); } catch (e) { /* noop */ }
    currentTerminalWinbox = null;
  }

  const body = document.createElement("div");
  body.className = "terminal-popup";
  const mountEl = document.createElement("div");
  mountEl.className = "terminal-mount";
  body.appendChild(mountEl);

  const tc = themeColors();
  const term = new Terminal({
    cursorBlink: true,
    fontSize: 13,
    theme: { background: tc.surface, foreground: tc.text },
  });
  const fitAddon = new FitAddon.FitAddon();
  term.loadAddon(fitAddon);
  term.open(mountEl);

  const proto = location.protocol === "https:" ? "wss" : "ws";
  const ws = new WebSocket(`${proto}://${location.host}/ws/terminal`);

  function sendResize() {
    if (ws.readyState === WebSocket.OPEN) {
      ws.send(JSON.stringify({ type: "resize", cols: term.cols, rows: term.rows }));
    }
  }

  ws.onmessage = (evt) => {
    const msg = JSON.parse(evt.data);
    if (msg.type === "output") term.write(msg.data);
    else if (msg.type === "error") term.write(`\r\n[${msg.data}]\r\n`);
  };
  ws.onerror = () => term.write("\r\n[websocket error]\r\n");
  // The very first fit()+sendResize() (below, right after mount) usually
  // runs before this socket finishes its handshake -- sendResize()'s own
  // readyState guard silently drops that call, so without this the server
  // never learns the real size until the user manually resizes the popup.
  // (The backend also seeds a sane 80x24 default independently, so a
  // client that never resizes at all still isn't stuck at a bogus 0x0.)
  ws.onopen = () => refit();
  term.onData((data) => {
    if (ws.readyState === WebSocket.OPEN) ws.send(JSON.stringify({ type: "input", data }));
  });

  function onThemeChange() {
    const c = themeColors();
    term.options.theme = { background: c.surface, foreground: c.text };
  }
  document.addEventListener("relion-us-theme-changed", onThemeChange);

  function refit() { fitAddon.fit(); sendResize(); }

  const win = new WinBox({
    title: "Terminal",
    width: "760px", height: "480px", x: "center", y: "center",
    mount: body,
    class: ["terminal-winbox"],
    // WinBox fires onmaximize/onrestore separately from onresize (edge
    // drag only) -- without these two, maximizing the popup leaves the
    // pty at its pre-maximize size, so a full-screen TUI program (vim,
    // htop) would render wrapped/cut off despite the window looking full
    // size. A brief delay lets WinBox's own resize/layout settle first;
    // calling fit() synchronously in these handlers reads stale
    // dimensions (confirmed by hand: the row count didn't change without
    // it).
    onresize: refit,
    onmaximize: () => setTimeout(refit, 50),
    onrestore: () => setTimeout(refit, 50),
    onclose: () => {
      document.removeEventListener("relion-us-theme-changed", onThemeChange);
      try { ws.close(); } catch (e) { /* noop */ }
      term.dispose();
      if (currentTerminalWinbox === win) currentTerminalWinbox = null;
      return false;
    },
  });
  currentTerminalWinbox = win;
  // WinBox mounts asynchronously; the first fit needs the real box size.
  setTimeout(refit, 0);
}

// Read-only, not-a-job popup inspired by CNIO_Relion_Tools' relion_analyse.py
// (see NOTICE.md) -- ported as technique/tab layout, not code (that project
// is Dash+Plotly+dash_cytoscape; every chart/graph here is this app's own
// hand-rolled SVG/canvas, to keep the frontend dependency-free). Six tabs,
// each independently shippable; only Pipeline is wired so far -- the rest
// show a plain "coming soon" placeholder until their own sub-phase lands.
const ANALYZE_TABS = ["pipeline", "micrographs", "particles", "class2d", "class3d", "refine3d"];
const ANALYZE_TAB_LABELS = {
  pipeline: "Pipeline", micrographs: "Micrographs", particles: "Particles",
  class2d: "2D Classification", class3d: "3D Classification", refine3d: "3D Refine",
};
// Tabs backed by renderAnalyzeClassificationTab (C2/C3) -- job type filters
// the run picker. showDistribution is false for 3D Refine since Autorefine
// is always exactly one class (a "distribution across classes" chart would
// have nothing to show). show3d gates the FSC chart and the viewing-
// direction heatmap -- both are 3D-only concepts, same reasoning
// progress.py's own ORIENTATION_DISTRIBUTION_JOBS (PROGRESS_JOBS minus
// Class2D) already encodes for the Progress tab.
const ANALYZE_CLASSIFICATION_TABS = {
  class2d: { jobType: "Class2D", showDistribution: true, show3d: false },
  class3d: { jobType: "Class3D", showDistribution: true, show3d: true },
  refine3d: { jobType: "Autorefine", showDistribution: false, show3d: true }, // RELION's own internal name for 3D auto-refine
};
let currentAnalyzeWinbox = null;

async function showJobSummaryPanel(run, panelEl) {
  panelEl.classList.remove("hidden");
  panelEl.innerHTML = `
    <div class="analyze-summary-header">
      <strong>${escapeHtml(run.job_name || "job???")}</strong>
      <span class="analyze-summary-type">${escapeHtml(run.display_name || run.internal_name || "")}</span>
      <button class="btn" data-role="an-summary-close" title="Close">✕</button>
    </div>
    <div class="analyze-summary-body">Loading…</div>`;
  panelEl.querySelector('[data-role="an-summary-close"]').addEventListener("click", () => {
    panelEl.classList.add("hidden");
  });
  const body = panelEl.querySelector(".analyze-summary-body");
  // Same source split reopenRun uses (see its own comment): this app's own
  // runs already carry full field_values in the summary list (ccRuns) --
  // GET /api/runs/{id} only reliably resolves RELION-native run_ids
  // (run_manager.get() looks the id up in this backend session's live
  // registry, which a run merely persisted to history.json from an earlier
  // session was never added to) and would 404 here. RELION-native summaries
  // deliberately carry empty field_values (project_manager.py), needing the
  // fresh job.star read that endpoint provides.
  let fieldValues = run.field_values || {};
  if (run.source === "relion") {
    try {
      fieldValues = (await api(`/api/runs/${encodeURIComponent(run.run_id)}`)).field_values || {};
    } catch (err) {
      body.textContent = "Could not load this job's settings: " + err.message;
      return;
    }
  }
  // Every non-empty field, not a hand-curated per-job-type allowlist (unlike
  // CNIO's own job_specific_data table) -- simpler, and this app's whole
  // design principle is showing real data rather than a curated subset of it.
  const entries = Object.entries(fieldValues)
    .filter(([, v]) => v !== null && v !== undefined && v !== "");
  if (!entries.length) {
    body.textContent = "No recorded field values for this job.";
    return;
  }
  body.innerHTML = `<dl class="analyze-summary-list">${
    entries.map(([k, v]) => `<dt>${escapeHtml(k)}</dt><dd>${escapeHtml(String(v))}</dd>`).join("")
  }</dl>`;
}

function renderAnalyzePipelineTab(content) {
  const rowsEl = content.querySelector('[data-role="an-rows"]');
  const svgEl = content.querySelector('[data-role="an-edges"]');
  const emptyEl = content.querySelector('[data-role="an-empty"]');
  const summaryEl = content.querySelector('[data-role="an-summary"]');
  renderLineageGraph(ccRuns, {
    rowsEl, svgEl, emptyEl,
    direction: "asc", // oldest-at-top only -- this tab has no direction toggle of its own
    nodeRenderer: lineageNodeInnerHtml,
    onNodeClick: (run) => showJobSummaryPanel(run, summaryEl),
  });
}

// Human-readable label/unit for each convergence column real RELION writes
// to data_optimiser_general every iteration (src/ml_optimiser.cpp ~1480-
// 1482, verified against real source, not assumed from any third-party
// tool's naming -- see backend/analyze.py's own CONVERGENCE_COLUMNS).
const CONVERGENCE_COLUMN_META = {
  rlnChangesOptimalOrientations: { label: "Orientation changes", unit: "°" },
  rlnChangesOptimalOffsets: { label: "Offset changes", unit: " px" },
  rlnChangesOptimalClasses: { label: "Particles that changed class", unit: "" },
};

// Shared by the 2D Classification / 3D Classification / 3D Refine tabs --
// same two charts (convergence, and class distribution across iterations),
// differing only in which job type's runs populate the picker and whether
// the distribution chart is meaningful at all (Refine3D is always exactly
// one class, so showDistribution is false for that tab).
async function renderAnalyzeClassificationTab(content, { jobType, showDistribution, show3d }) {
  const eligible = ccRuns.filter((r) => r.internal_name === jobType);
  content.innerHTML = `
    <div class="analyze-run-picker">
      <label>Run <select data-role="an-run-select"></select></label>
    </div>
    <div data-role="an-charts"></div>
  `;
  const select = content.querySelector('[data-role="an-run-select"]');
  const chartsEl = content.querySelector('[data-role="an-charts"]');
  if (!eligible.length) {
    chartsEl.innerHTML = `<p class="analyze-coming-soon">No ${escapeHtml(jobType)} runs in this project yet.</p>`;
    select.disabled = true;
    return;
  }
  eligible
    .slice()
    .sort((a, b) => (b.job_number || 0) - (a.job_number || 0)) // most recent job first
    .forEach((r) => {
      const opt = document.createElement("option");
      opt.value = r.run_id;
      opt.textContent = `${r.job_name} (${r.status})`;
      select.appendChild(opt);
    });

  async function renderForRun(runId) {
    chartsEl.innerHTML = '<p class="analyze-coming-soon">Loading…</p>';
    let convergence;
    let distribution = { available: false, iterations: [], classes: {} };
    let fsc = { available: false, classes: {} };
    try {
      const reqs = [api(`/api/runs/${encodeURIComponent(runId)}/analyze/convergence`)];
      if (showDistribution) reqs.push(api(`/api/runs/${encodeURIComponent(runId)}/analyze/class-distribution`));
      if (show3d) reqs.push(api(`/api/runs/${encodeURIComponent(runId)}/analyze/class-fsc`));
      const results = await Promise.all(reqs);
      let i = 0;
      convergence = results[i++];
      if (showDistribution) distribution = results[i++];
      if (show3d) fsc = results[i++];
    } catch (err) {
      chartsEl.innerHTML = `<p class="analyze-coming-soon">Could not load: ${escapeHtml(err.message)}</p>`;
      return;
    }

    chartsEl.innerHTML = `
      <div class="progress-chart-grid">
        <div class="progress-section">
          <div class="analyze-chart-head">
            <h4>Convergence</h4>
            ${convergence.columns.length > 1 ? '<select data-role="an-convergence-col"></select>' : ""}
          </div>
          <div data-role="an-convergence-chart"></div>
        </div>
        ${showDistribution ? `
        <div class="progress-section">
          <h4>Class distribution</h4>
          <div data-role="an-distribution-chart"></div>
        </div>` : ""}
        ${show3d ? `
        <div class="progress-section">
          <div class="analyze-chart-head">
            <h4>FSC${fsc.iteration != null ? ` (iteration ${fsc.iteration})` : ""}</h4>
            <select data-role="an-fsc-metric">
              <option value="fsc">Gold-standard FSC</option>
              <option value="ssnr">SSNR</option>
            </select>
          </div>
          <div data-role="an-fsc-chart"></div>
        </div>` : ""}
      </div>
      ${show3d ? `
      <div class="progress-section">
        <h4>Viewing-direction distribution</h4>
        <div class="progress-controls" style="border-bottom:none;margin-bottom:4px;padding:0 0 6px;">
          <button class="btn" data-role="an-orient-btn">Generate from most recent completed iteration</button>
          <span class="progress-status" data-role="an-orient-status"></span>
        </div>
        <div data-role="an-orient-body"></div>
      </div>` : ""}
    `;

    const convergenceHost = chartsEl.querySelector('[data-role="an-convergence-chart"]');
    if (!convergence.available || !convergence.columns.length) {
      convergenceHost.innerHTML = '<div class="progress-empty">No optimiser.star history reported yet.</div>';
    } else {
      const colSelect = chartsEl.querySelector('[data-role="an-convergence-col"]');
      const drawConvergence = (col) => {
        const meta = CONVERGENCE_COLUMN_META[col] || { label: col, unit: "" };
        drawAccuracyChart(convergenceHost, convergence.series, {
          key: col, label: meta.label, unit: meta.unit, color: "s1",
        });
      };
      if (colSelect) {
        convergence.columns.forEach((col) => {
          const opt = document.createElement("option");
          opt.value = col;
          opt.textContent = (CONVERGENCE_COLUMN_META[col] || {}).label || col;
          colSelect.appendChild(opt);
        });
        colSelect.addEventListener("change", () => drawConvergence(colSelect.value));
      }
      drawConvergence(convergence.columns[0]);
    }

    if (showDistribution) {
      const distHost = chartsEl.querySelector('[data-role="an-distribution-chart"]');
      if (!distribution.available) {
        distHost.innerHTML = '<div class="progress-empty">No class-distribution history reported yet.</div>';
      } else {
        drawClassDistributionSeriesChart(distHost, distribution.iterations, distribution.classes);
      }
    }

    if (show3d) {
      const fscHost = chartsEl.querySelector('[data-role="an-fsc-chart"]');
      const metricSelect = chartsEl.querySelector('[data-role="an-fsc-metric"]');
      const drawFsc = () => drawClassFscChart(fscHost, fsc.classes, { metric: metricSelect.value });
      if (!fsc.available) {
        fscHost.innerHTML = '<div class="progress-empty">No per-class FSC/SSNR data in this iteration.</div>';
      } else {
        drawFsc();
      }
      metricSelect.addEventListener("change", drawFsc);

      // On demand only, same as the Progress tab's own viewing-direction
      // button (app.js's renderProgressBody) -- data.star is a per-PARTICLE
      // file that can run into the tens of millions of rows, never fetched
      // automatically.
      const orientBody = chartsEl.querySelector('[data-role="an-orient-body"]');
      const orientStatus = chartsEl.querySelector('[data-role="an-orient-status"]');
      const orientBtn = chartsEl.querySelector('[data-role="an-orient-btn"]');
      orientBtn.addEventListener("click", async () => {
        orientBtn.disabled = true;
        orientStatus.textContent = "Reading particle orientations…";
        orientBody.innerHTML = "";
        try {
          const data = await api(`/api/runs/${encodeURIComponent(runId)}/orientation-distribution`);
          if (!data.available) {
            orientStatus.textContent = "";
            orientBody.innerHTML = orientationUnavailableHtml(data);
            return;
          }
          orientStatus.textContent = orientationStatusText(data);
          drawOrientationHeatmap(orientBody, data);
        } catch (err) {
          orientStatus.textContent = "";
          orientBody.innerHTML = `<div class="progress-empty">Could not read orientations: ${escapeHtml(err.message)}</div>`;
        } finally {
          orientBtn.disabled = false;
        }
      });
    }
  }

  select.addEventListener("change", () => renderForRun(select.value));
  await renderForRun(select.value);
}

// Plain <canvas>, not SVG -- the first departure from this app's usual
// hand-rolled-SVG chart convention (see the "Small SVG charts" banner
// above), deliberately: a particles STAR routinely has hundreds of
// thousands of rows, and one SVG <circle> per point would be far slower to
// lay out and repaint than filling pixels directly. Read-only for now (no
// rectangle-select yet, see openAnalyzePopup's own note on the Particles
// tab) -- just axis pickers, point rendering, and a nearest-point hover
// tooltip, following the same crosshair-tooltip spirit as every SVG chart
// here even though the hit-testing itself has to be done by hand (canvas
// has no per-element mouseenter the way an SVG <circle> would).
function renderScatterCanvas(canvas, rows, { xKey, yKey, selected }) {
  const c = themeColors();
  const dpr = window.devicePixelRatio || 1;
  const cssW = canvas.clientWidth || 460, cssH = 300;
  canvas.width = cssW * dpr;
  canvas.height = cssH * dpr;
  canvas.style.height = `${cssH}px`;
  const ctx = canvas.getContext("2d");
  ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
  ctx.clearRect(0, 0, cssW, cssH);

  const pts = rows
    .map((r) => ({ x: r[xKey], y: r[yKey], row: r }))
    .filter((p) => p.x != null && p.y != null);
  if (!pts.length) {
    ctx.fillStyle = c.dim;
    ctx.font = "12px sans-serif";
    ctx.fillText("No rows with both values set.", 12, 20);
    return null;
  }

  const ML = 46, MR = 12, MT = 10, MB = 26;
  const plotW = cssW - ML - MR, plotH = cssH - MT - MB;
  const xs = pts.map((p) => p.x), ys = pts.map((p) => p.y);
  let xMin = Math.min(...xs), xMax = Math.max(...xs);
  let yMin = Math.min(...ys), yMax = Math.max(...ys);
  if (xMax - xMin < 1e-9) { xMin -= 1; xMax += 1; }
  if (yMax - yMin < 1e-9) { yMin -= 1; yMax += 1; }
  const xPad = (xMax - xMin) * 0.05, yPad = (yMax - yMin) * 0.05;
  xMin -= xPad; xMax += xPad; yMin -= yPad; yMax += yPad;
  const X = (v) => ML + ((v - xMin) / (xMax - xMin)) * plotW;
  const Y = (v) => MT + plotH - ((v - yMin) / (yMax - yMin)) * plotH;

  // gridlines + axis labels
  ctx.strokeStyle = c.grid;
  ctx.fillStyle = c.dim;
  ctx.font = "9px sans-serif";
  ctx.lineWidth = 1;
  for (let t = 0; t <= 3; t++) {
    const yv = yMin + ((yMax - yMin) * t) / 3, y = Y(yv);
    ctx.globalAlpha = 0.5;
    ctx.beginPath(); ctx.moveTo(ML, y); ctx.lineTo(ML + plotW, y); ctx.stroke();
    ctx.globalAlpha = 1;
    ctx.textAlign = "right";
    ctx.fillText(yv.toFixed(2), ML - 6, y + 3);
  }
  ctx.textAlign = "left";
  ctx.fillText(xMin.toFixed(2), ML, cssH - 8);
  ctx.textAlign = "right";
  ctx.fillText(xMax.toFixed(2), ML + plotW, cssH - 8);

  // points -- unselected first, selected ones drawn after (on top) in the
  // accent color so a selection reads clearly even where points overlap
  const isSelected = (p) => selected && selected.has(p.row._row_index);
  ctx.fillStyle = c.s1;
  ctx.globalAlpha = 0.65;
  pts.forEach((p) => {
    if (isSelected(p)) return;
    ctx.beginPath();
    ctx.arc(X(p.x), Y(p.y), 2.4, 0, Math.PI * 2);
    ctx.fill();
  });
  if (selected && selected.size) {
    ctx.fillStyle = c.s2;
    ctx.globalAlpha = 0.9;
    pts.forEach((p) => {
      if (!isSelected(p)) return;
      ctx.beginPath();
      ctx.arc(X(p.x), Y(p.y), 3, 0, Math.PI * 2);
      ctx.fill();
    });
  }
  ctx.globalAlpha = 1;

  return { pts, X, Y, ML, MT, plotW, plotH };
}

// Wires a rendered scatter's hover tooltip AND rectangle-select, as one
// combined set of listeners rather than two separate wire* functions each
// assigning canvas.onmousemove -- the second assignment would just clobber
// the first's. The live drag rectangle is a plain CSS-positioned <div>
// (selrectEl) updated on every mousemove, not a canvas redraw -- cheap
// regardless of point count; the canvas itself is only redrawn once,
// on mouseup, to show the new selection highlighted (see
// renderScatterCanvas's own `selected` param).
function wireScatterInteraction(canvas, selrectEl, geometry, tip, { xLabel, yLabel, onSelectionChange }) {
  if (!geometry) { tip.classList.add("hidden"); return; }
  const { pts, X, Y } = geometry;
  let dragStart = null;

  function showTooltipNear(mx, my) {
    let nearest = null, nearestD = Infinity;
    pts.forEach((p) => {
      const d = (X(p.x) - mx) ** 2 + (Y(p.y) - my) ** 2;
      if (d < nearestD) { nearestD = d; nearest = p; }
    });
    if (!nearest || nearestD > 400) { tip.classList.add("hidden"); return; }
    tip.classList.remove("hidden");
    tip.style.left = `${(X(nearest.x) / canvas.clientWidth) * 100}%`;
    tip.style.top = `${Y(nearest.y)}px`;
    tip.innerHTML = `${escapeHtml(xLabel)}: ${nearest.x.toFixed(3)}<br>${escapeHtml(yLabel)}: ${nearest.y.toFixed(3)}`;
  }

  canvas.onmousedown = (ev) => {
    const rect = canvas.getBoundingClientRect();
    dragStart = { x: ev.clientX - rect.left, y: ev.clientY - rect.top };
    tip.classList.add("hidden");
  };
  canvas.onmousemove = (ev) => {
    const rect = canvas.getBoundingClientRect();
    const mx = ev.clientX - rect.left, my = ev.clientY - rect.top;
    if (dragStart) {
      const x0 = Math.min(dragStart.x, mx), x1 = Math.max(dragStart.x, mx);
      const y0 = Math.min(dragStart.y, my), y1 = Math.max(dragStart.y, my);
      selrectEl.classList.remove("hidden");
      selrectEl.style.left = `${x0}px`; selrectEl.style.top = `${y0}px`;
      selrectEl.style.width = `${x1 - x0}px`; selrectEl.style.height = `${y1 - y0}px`;
      return;
    }
    showTooltipNear(mx, my);
  };
  canvas.onmouseup = (ev) => {
    if (!dragStart) return;
    const rect = canvas.getBoundingClientRect();
    const mx = ev.clientX - rect.left, my = ev.clientY - rect.top;
    const dragDist = Math.hypot(mx - dragStart.x, my - dragStart.y);
    const x0 = Math.min(dragStart.x, mx), x1 = Math.max(dragStart.x, mx);
    const y0 = Math.min(dragStart.y, my), y1 = Math.max(dragStart.y, my);
    dragStart = null;
    selrectEl.classList.add("hidden");
    // A plain click (no real drag) clears the selection rather than
    // selecting the single nearest point -- rectangle-select is the only
    // selection gesture here, so a non-drag click has nothing to select.
    if (dragDist < 4) { onSelectionChange(new Set()); return; }
    const picked = new Set(
      pts.filter((p) => { const px = X(p.x), py = Y(p.y); return px >= x0 && px <= x1 && py >= y0 && py <= y1; })
         .map((p) => p.row._row_index)
    );
    onSelectionChange(picked);
  };
  canvas.onmouseleave = () => {
    tip.classList.add("hidden");
    if (dragStart) { dragStart = null; selrectEl.classList.add("hidden"); }
  };
}

// Shared by the Particles and Micrographs tabs -- unlike the classification
// tabs, neither is tied to a specific job's own run: the user points this
// at any STAR directly (Extract's particles.star, a CTFFind job's
// micrographs_ctf.star, ...), same "type a path or Browse" input the
// tomogram viewer already uses for its own STAR fields. Drag a rectangle on
// the plot to select rows, then export the selection (or everything else)
// to a new STAR file in the same folder -- this app's first STAR-*writing*
// feature. `data-role` names are reused identically by both tabs (safe:
// every query below is scoped to `content`, this tab's own subtree, never
// to `document`/`body`) rather than parameterized per entity, since that
// would just be string-templating noise with no functional difference.
function renderAnalyzeScatterTab(content, { entityLabel, entityPlural, pathPlaceholder, scatterEndpoint, block }) {
  content.innerHTML = `
    <div class="analyze-run-picker">
      <label class="viz-field">
        <span class="viz-field-label">${escapeHtml(entityLabel)} STAR</span>
        <span class="viz-input-row">
          <input type="text" class="viz-input-sm" data-role="an-scatter-path" placeholder="${escapeHtml(pathPlaceholder)}">
          <button type="button" class="btn btn-icon" data-role="an-scatter-browse" title="Browse for a ${escapeHtml(entityLabel.toLowerCase())} STAR file">…</button>
        </span>
      </label>
      <button class="btn primary" data-role="an-scatter-load" style="margin-top:8px">Load</button>
      <span class="progress-status" data-role="an-scatter-status"></span>
    </div>
    <div data-role="an-scatter-body"></div>
  `;
  const pathInput = content.querySelector('[data-role="an-scatter-path"]');
  const status = content.querySelector('[data-role="an-scatter-status"]');
  const body = content.querySelector('[data-role="an-scatter-body"]');

  content.querySelector('[data-role="an-scatter-browse"]').addEventListener("click", async () => {
    const picked = await pickFileDialog({ title: `Select a ${entityLabel.toLowerCase()} STAR file`, extensions: [".star"] });
    if (picked) pathInput.value = picked;
  });

  let currentData = null;
  let currentPath = null;
  let selectedIndices = new Set();

  async function load() {
    const path = pathInput.value.trim();
    if (!path) return;
    status.textContent = "Loading…";
    body.innerHTML = "";
    try {
      currentData = await api(scatterEndpoint, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ path }),
      });
    } catch (err) {
      status.textContent = "";
      body.innerHTML = `<p class="analyze-coming-soon">Could not load: ${escapeHtml(err.message)}</p>`;
      return;
    }
    currentPath = path;
    selectedIndices = new Set();
    if (!currentData.available || currentData.columns.length < 2) {
      status.textContent = "";
      body.innerHTML = `<p class="analyze-coming-soon">No numeric ${escapeHtml(entityLabel.toLowerCase())} columns to plot (needs a STAR with at least two).</p>`;
      return;
    }
    status.textContent = `${currentData.rows.length.toLocaleString()} ${escapeHtml(entityPlural)} · ${currentData.columns.length} numeric columns`;
    body.innerHTML = `
      <div class="analyze-chart-head">
        <label>X <select data-role="an-scatter-x"></select></label>
        <label>Y <select data-role="an-scatter-y"></select></label>
      </div>
      <p class="analyze-scatter-hint">Drag a rectangle on the plot to select ${escapeHtml(entityPlural)}.</p>
      <div class="analyze-scatter-wrap">
        <canvas data-role="an-scatter-canvas"></canvas>
        <div class="analyze-scatter-selrect hidden" data-role="an-scatter-selrect"></div>
        <div class="progress-tooltip hidden" data-role="an-scatter-tip"></div>
      </div>
      <div class="analyze-export-row">
        <span data-role="an-scatter-selcount">No selection</span>
        <input type="text" class="viz-input-sm" data-role="an-scatter-export-name" placeholder="selected_${escapeHtml(entityPlural)}.star">
        <button class="btn" data-role="an-scatter-export-selected" disabled>Export selected</button>
        <button class="btn" data-role="an-scatter-export-rest" disabled>Export unselected</button>
      </div>
      <div class="progress-status" data-role="an-scatter-export-status"></div>
    `;
    const xSelect = body.querySelector('[data-role="an-scatter-x"]');
    const ySelect = body.querySelector('[data-role="an-scatter-y"]');
    currentData.columns.forEach((col) => {
      xSelect.appendChild(new Option(col, col));
      ySelect.appendChild(new Option(col, col));
    });
    xSelect.value = currentData.columns[0];
    ySelect.value = currentData.columns[1];

    const canvas = body.querySelector('[data-role="an-scatter-canvas"]');
    const selrect = body.querySelector('[data-role="an-scatter-selrect"]');
    const tip = body.querySelector('[data-role="an-scatter-tip"]');
    const selCount = body.querySelector('[data-role="an-scatter-selcount"]');
    const exportName = body.querySelector('[data-role="an-scatter-export-name"]');
    const exportSelectedBtn = body.querySelector('[data-role="an-scatter-export-selected"]');
    const exportRestBtn = body.querySelector('[data-role="an-scatter-export-rest"]');
    const exportStatus = body.querySelector('[data-role="an-scatter-export-status"]');

    function updateSelectionUi() {
      const n = selectedIndices.size;
      selCount.textContent = n ? `${n.toLocaleString()} selected` : "No selection";
      exportSelectedBtn.disabled = n === 0;
      exportRestBtn.disabled = n === 0 || n === currentData.rows.length;
    }

    function redraw() {
      const geometry = renderScatterCanvas(canvas, currentData.rows, {
        xKey: xSelect.value, yKey: ySelect.value, selected: selectedIndices,
      });
      wireScatterInteraction(canvas, selrect, geometry, tip, {
        xLabel: xSelect.value, yLabel: ySelect.value,
        onSelectionChange: (picked) => { selectedIndices = picked; updateSelectionUi(); redraw(); },
      });
    }
    xSelect.addEventListener("change", redraw);
    ySelect.addEventListener("change", redraw);
    redraw();
    updateSelectionUi();

    async function doExport(complement) {
      const filename = exportName.value.trim() || `${complement ? "unselected" : "selected"}_${entityPlural}.star`;
      exportStatus.textContent = "Writing…";
      try {
        const result = await api("/api/analyze/export-star", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            path: currentPath, row_indices: Array.from(selectedIndices), complement, filename, block,
          }),
        });
        exportStatus.textContent = `Wrote ${result.rows.toLocaleString()} rows to ${result.path}`;
      } catch (err) {
        exportStatus.textContent = `Could not export: ${err.message}`;
      }
    }
    exportSelectedBtn.addEventListener("click", () => doExport(false));
    exportRestBtn.addEventListener("click", () => doExport(true));
  }
  content.querySelector('[data-role="an-scatter-load"]').addEventListener("click", load);
  pathInput.addEventListener("keydown", (e) => { if (e.key === "Enter") load(); });
}

function renderAnalyzeParticlesTab(content) {
  renderAnalyzeScatterTab(content, {
    entityLabel: "Particles", entityPlural: "particles",
    pathPlaceholder: "Extract/job010/particles.star",
    scatterEndpoint: "/api/analyze/particle-scatter", block: "particles",
  });
}

function renderAnalyzeMicrographsTab(content) {
  renderAnalyzeScatterTab(content, {
    entityLabel: "Micrographs", entityPlural: "micrographs",
    pathPlaceholder: "CtfFind/job003/micrographs_ctf.star",
    scatterEndpoint: "/api/analyze/micrograph-scatter", block: "micrographs",
  });
}

async function openAnalyzePopup() {
  if (currentAnalyzeWinbox) { try { currentAnalyzeWinbox.close(); } catch (err) {} currentAnalyzeWinbox = null; }
  // Refreshes the shared ccRuns directly (same fetch refreshCommandCenter
  // itself does) without also calling renderCommandCenterViews() -- opening
  // Analyze shouldn't force a re-render of the always-visible Command
  // Center panel behind it as a side effect.
  try {
    const proj = await api("/api/project");
    ccRuns = proj.history || [];
  } catch (err) {
    ccRuns = ccRuns || [];
  }

  const body = document.createElement("div");
  body.className = "analyze-popup";
  body.innerHTML = `
    <div class="tab-bar" data-role="tab-bar">
      ${ANALYZE_TABS.map((t, i) => `<button class="tab-btn${i === 0 ? " active" : ""}" data-tab="${t}">${ANALYZE_TAB_LABELS[t]}</button>`).join("")}
    </div>
    <div class="tab-content-area">
      <div class="tab-content active" data-tab-content="pipeline">
        <div class="analyze-pipeline-wrap">
          <div class="analyze-network-canvas">
            <div data-role="an-rows"></div>
            <svg data-role="an-edges" xmlns="http://www.w3.org/2000/svg"></svg>
          </div>
          <div class="cc-empty hidden" data-role="an-empty">No jobs run yet in this project.</div>
        </div>
        <div class="analyze-job-summary hidden" data-role="an-summary"></div>
      </div>
      ${ANALYZE_TABS.slice(1).map((t) => `
      <div class="tab-content" data-tab-content="${t}">
        ${ANALYZE_CLASSIFICATION_TABS[t] || t === "particles" || t === "micrographs" ? "" : `<p class="analyze-coming-soon">${ANALYZE_TAB_LABELS[t]} is coming soon.</p>`}
      </div>`).join("")}
    </div>
  `;

  const pipelineContent = body.querySelector('[data-tab-content="pipeline"]');
  const loadedTabs = new Set();
  function loadTab(tab) {
    if (loadedTabs.has(tab)) return;
    loadedTabs.add(tab);
    if (tab === "pipeline") renderAnalyzePipelineTab(pipelineContent);
    else if (tab === "particles") renderAnalyzeParticlesTab(body.querySelector('[data-tab-content="particles"]'));
    else if (tab === "micrographs") renderAnalyzeMicrographsTab(body.querySelector('[data-tab-content="micrographs"]'));
    else if (ANALYZE_CLASSIFICATION_TABS[tab]) {
      renderAnalyzeClassificationTab(body.querySelector(`[data-tab-content="${tab}"]`), ANALYZE_CLASSIFICATION_TABS[tab]);
    }
  }
  body.querySelectorAll(".tab-btn").forEach((btn) => {
    btn.addEventListener("click", () => {
      body.querySelectorAll(".tab-btn").forEach((b) => b.classList.remove("active"));
      body.querySelectorAll(".tab-content").forEach((c) => c.classList.remove("active"));
      btn.classList.add("active");
      body.querySelector(`[data-tab-content="${btn.dataset.tab}"]`).classList.add("active");
      loadTab(btn.dataset.tab);
    });
  });

  const win = new WinBox({
    title: "Analyze", width: "96%", height: "92%", x: "center", y: "center",
    mount: body, class: ["no-full", "analyze-winbox"],
    onresize: () => { if (loadedTabs.has("pipeline")) renderAnalyzePipelineTab(pipelineContent); },
    onclose: () => { currentAnalyzeWinbox = null; return false; },
  });
  currentAnalyzeWinbox = win;
  // WinBox mounts async -- the Pipeline tab's edge math reads real DOM
  // offsets (see renderLineageGraph), so it needs the popup's actual laid-
  // out size, not whatever it was mid-mount.
  setTimeout(() => loadTab("pipeline"), 0);
}

// pickingContext (optional): {runId, kind: "spa"|"tomo", sourcePath} -- set
// when opened from a Manualpick/TomoManualPick job popup's Picker button
// (see openJobPopup) rather than the standalone "🔍 Visualize" topbar tool.
// Locks the input fields to the job's own source, adds double-click-to-add
// / right-click-to-delete picking on the panels, and a Save button that
// writes into that job's own directory via /api/manual-pick/{runId}/* --
// see manual_pick.py for the STAR files that produces.
//
// initialPath (optional, ignored if pickingContext is set): an absolute or
// project-relative path to load immediately, no picking UI -- used by the
// Outputs tab (see wireVolumePreviewClicks) to jump straight to viewing one
// specific output .mrc without the user re-typing/re-browsing for it.
async function openVisualizer(pickingContext = null, initialPath = null, opts = {}) {
  const body = document.createElement("div");
  body.className = "viz-popup";
  // Layout: the orthogonal views take the whole left side; every control and
  // input lives in a narrow right-hand rail, so the images get the window.
  body.innerHTML = `
    <div class="viz-stage-col">
      <div class="viz-ortho" data-role="viz-ortho">
        <div class="viz-panel" data-panel="zy" title="ZY — side view. Click to move the crosshair, scroll to step through X.">
          <img data-role="img-zy" alt="ZY slice" />
          <canvas data-role="ov-zy"></canvas>
          <span class="viz-panel-tag">ZY</span>
        </div>
        <div class="viz-panel viz-panel-main" data-panel="xy" title="XY — main view. Click to move the crosshair, scroll to step through Z.">
          <img data-role="viz-img" alt="XY slice" />
          <canvas data-role="ov-xy"></canvas>
          <span class="viz-panel-tag">XY</span>
        </div>
        <div class="viz-corner" data-role="viz-corner"></div>
        <div class="viz-panel" data-panel="xz" title="XZ — bottom view. Click to move the crosshair, scroll to step through Y.">
          <img data-role="img-xz" alt="XZ slice" />
          <canvas data-role="ov-xz"></canvas>
          <span class="viz-panel-tag">XZ</span>
        </div>
      </div>
      <div class="viz-meta" data-role="viz-meta"></div>
    </div>
    <aside class="viz-side">
      <div class="viz-side-group">
        <label class="viz-field">
          <span class="viz-field-label">Tomogram / STAR / folder</span>
          <span class="viz-input-row">
            <input type="text" class="viz-input-sm" data-role="viz-path" placeholder="Tomograms/job012/tomograms.star" />
            <button type="button" class="btn btn-icon" data-role="viz-browse-main" title="Browse for a STAR or MRC file on the machine running the backend">…</button>
            <button type="button" class="btn btn-icon" data-role="viz-browse-main-dir" title="Browse for a folder of volumes (e.g. a DeepETPicker job's tomograms_std/) to page through them">📁</button>
          </span>
        </label>
        <label class="viz-field">
          <span class="viz-field-label">Picks <span class="viz-hint">(optional: a STAR, a .coords file, or a folder of .coords)</span></span>
          <span class="viz-input-row">
            <input type="text" class="viz-input-sm" data-role="viz-particles" placeholder="particles.star, picks.coords or coords/" />
            <button type="button" class="btn btn-icon" data-role="viz-browse-particles" title="Browse for a particles/coordinates STAR file or a DeepETPicker .coords file">…</button>
            <button type="button" class="btn btn-icon" data-role="viz-browse-particles-dir" title="Browse for a folder of .coords files (e.g. a predict job's coords/): each tomogram shows its own file, and a running job adds one as each finishes">📁</button>
          </span>
        </label>
        <div class="viz-inputs-row">
          <button class="btn primary btn-sm" data-role="viz-load">Load</button>
          <select class="viz-input-sm" data-role="viz-tomo" style="display:none"></select>
        </div>
        <div class="status-line viz-status" data-role="viz-status"></div>
      </div>

      <div class="viz-controls" data-role="viz-controls" style="display:none">
        <div class="viz-side-group">
          <button class="btn btn-sm" data-role="viz-open3d"
                  title="Show this volume as an isosurface in the 3D viewer (averaged down for large tomograms)">🧊 Open in 3D viewer</button>
        </div>
        <div class="viz-side-group">
          <div class="viz-side-title">Position</div>
          <div class="viz-ctrl-row">
            <span class="viz-ctrl-key">X</span>
            <input type="range" data-role="pos-x" min="0" max="0" value="0" />
            <span class="viz-ctrl-val" data-role="pos-x-val">0</span>
          </div>
          <div class="viz-ctrl-row">
            <span class="viz-ctrl-key">Y</span>
            <input type="range" data-role="pos-y" min="0" max="0" value="0" />
            <span class="viz-ctrl-val" data-role="pos-y-val">0</span>
          </div>
          <div class="viz-ctrl-row">
            <span class="viz-ctrl-key">Z</span>
            <input type="range" data-role="pos-z" min="0" max="0" value="0" />
            <span class="viz-ctrl-val" data-role="pos-z-val">0</span>
          </div>
          <div class="viz-hint">Click a view to move the crosshair; scroll over one to step through its own axis.</div>
        </div>

        <div class="viz-side-group">
          <div class="viz-side-title">Contrast</div>
          <div class="viz-ctrl-row">
            <span class="viz-ctrl-key">Black</span>
            <input type="range" data-role="viz-lo" min="0" max="100" value="0" title="black point" />
          </div>
          <div class="viz-ctrl-row">
            <span class="viz-ctrl-key">White</span>
            <input type="range" data-role="viz-hi" min="0" max="100" value="100" title="white point" />
          </div>
        </div>

        <div class="viz-side-group">
          <div class="viz-side-title">Smoothing</div>
          <div class="viz-ctrl-row">
            <span class="viz-ctrl-key">Gaussian σ</span>
            <input type="range" data-role="viz-sigma" min="0" max="4" step="0.5" value="0"
                   title="Gaussian blur radius in voxels, applied in 3-D (0 = off)" />
            <span class="viz-ctrl-val" data-role="viz-sigma-val">off</span>
          </div>
          <div class="viz-hint">Blurs in all three directions, as DeepETPicker's own viewer did. While it is on,
            contrast is set automatically for each slice until you move Black/White.</div>
        </div>

        <div class="viz-side-group">
          <div class="viz-side-title">Picks</div>
          <label class="viz-check"><input type="checkbox" data-role="viz-showpicks" checked /> Show picks</label>
          <label class="viz-check"><input type="checkbox" data-role="viz-crosshair" checked /> Show crosshair</label>
          <div class="viz-ctrl-row">
            <span class="viz-ctrl-key">Ø vox</span>
            <input type="range" data-role="viz-diam" min="2" max="400" value="16" />
            <input type="number" class="viz-ctrl-val-input" data-role="viz-diam-val" min="2" max="2000" value="16" />
          </div>
          <div class="viz-ctrl-row">
            <span class="viz-ctrl-key">Line</span>
            <input type="range" data-role="viz-width" min="1" max="6" value="2" />
            <span class="viz-ctrl-val" data-role="viz-width-val">2</span>
          </div>
          <div class="viz-legend" data-role="viz-legend" hidden></div>
        </div>
      </div>
    </aside>
  `;

  const q = (sel) => body.querySelector(sel);
  const statusEl = q('[data-role="viz-status"]');
  const state = {
    mrc: null, particles: null, tomo: null, vinfo: null, picks: [],
    // crosshair position in voxels — the three panels are just three cuts
    // through this one point, which is what makes them feel linked.
    x: 0, y: 0, z: 0,
    lo: null, hi: null, diameter: 16, width: 2,
    showPicks: true, showCrosshair: true,
    // Gaussian smoothing in voxels (0 = off). lo/hi are in raw-data units and
    // smoothing narrows the intensity range, so while it is on they are only
    // sent once the user has moved the contrast sliders; until then the
    // server picks a per-slice window.
    sigma: 0, contrastEdited: false,
  };

  // Per-panel geometry. `axis`/`transpose` are what the slice endpoint needs;
  // `col`/`row`/`normal` name which voxel coordinate each screen direction is,
  // so the click, crosshair and pick maths are all driven from one table
  // instead of three parallel sets of if/else branches.
  const PANELS = {
    xy: { axis: "z", transpose: false, col: "x", row: "y", normal: "z",
          img: '[data-role="viz-img"]', ov: '[data-role="ov-xy"]' },
    zy: { axis: "x", transpose: true,  col: "z", row: "y", normal: "x",
          img: '[data-role="img-zy"]',  ov: '[data-role="ov-zy"]' },
    xz: { axis: "y", transpose: false, col: "x", row: "z", normal: "y",
          img: '[data-role="img-xz"]',  ov: '[data-role="ov-xz"]' },
  };

  const dimOf = (letter) => {
    const v = state.vinfo;
    return letter === "x" ? v.nx : letter === "y" ? v.ny : v.nz;
  };

  // ---- layout ------------------------------------------------------------
  // One isotropic scale for all three panels, so a voxel is the same size
  // everywhere and the crosshair lines up across panel borders. Sizes are set
  // in pixels rather than with `fr` units because the panels must match to the
  // pixel for that alignment to hold.
  function layoutStage() {
    const v = state.vinfo;
    if (!v) return;
    const ortho = q('[data-role="viz-ortho"]');
    const rect = ortho.getBoundingClientRect();
    const GAP = 4;
    const availW = Math.max(120, rect.width - GAP);
    const availH = Math.max(120, rect.height - GAP);
    // A 2D image (a plain SPA micrograph, see viz.py's _as_3d -- nz==1) has
    // no Z axis to browse: the ZY/XZ side/bottom panels would just be a
    // degenerate 1-pixel-deep sliver, so hide them and give the main panel
    // the whole stage instead of a tri-view.
    const flat = v.nz <= 1;
    ortho.classList.toggle("viz-ortho-flat", flat);
    if (flat) {
      const s = Math.min(availW / v.nx, availH / v.ny);
      ortho.style.gridTemplateColumns = `${Math.max(48, Math.round(v.nx * s))}px`;
      ortho.style.gridTemplateRows = `${Math.max(48, Math.round(v.ny * s))}px`;
      drawOverlays();
      return;
    }
    const s = Math.min(availW / (v.nx + v.nz), availH / (v.ny + v.nz));
    const leftW = Math.max(24, Math.round(v.nz * s));
    const mainW = Math.max(48, Math.round(v.nx * s));
    const mainH = Math.max(48, Math.round(v.ny * s));
    const botH = Math.max(24, Math.round(v.nz * s));
    ortho.style.gridTemplateColumns = `${leftW}px ${mainW}px`;
    ortho.style.gridTemplateRows = `${mainH}px ${botH}px`;
    drawOverlays();
  }

  // ---- drawing -----------------------------------------------------------
  function drawOverlay(key) {
    const p = PANELS[key];
    const img = q(p.img), cv = q(p.ov);
    if (!state.vinfo || !img || !cv) return;
    const cw = img.clientWidth, ch = img.clientHeight;
    if (!cw || !ch) return;
    cv.width = cw; cv.height = ch;
    const ctx = cv.getContext("2d");
    ctx.clearRect(0, 0, cw, ch);

    const sx = cw / dimOf(p.col), sy = ch / dimOf(p.row);

    if (state.showPicks && state.picks.length) {
      const r = state.diameter / 2;
      const idx = state[p.normal];
      ctx.lineWidth = state.width;
      for (const pk of state.picks) {
        // DeepETPicker's rule: a particle appears on every slice within
        // +/-(diameter/2) of its centre, at the spherical cross-section
        // radius for that distance.
        const d = Math.abs(idx - pk[p.normal]);
        if (d > r) continue;
        const rr = Math.sqrt(Math.max(0, r * r - d * d));
        ctx.beginPath();
        ctx.arc(pk[p.col] * sx, pk[p.row] * sy, Math.max(1, rr * sx), 0, 2 * Math.PI);
        ctx.strokeStyle = pickClassColor(pk.class);
        ctx.stroke();
      }
    }

    if (state.showCrosshair) {
      const cx = state[p.col] * sx, cy = state[p.row] * sy;
      ctx.save();
      ctx.strokeStyle = "rgba(255,214,102,0.85)";
      ctx.lineWidth = 1;
      ctx.setLineDash([4, 3]);
      ctx.beginPath();
      ctx.moveTo(cx, 0); ctx.lineTo(cx, ch);
      ctx.moveTo(0, cy); ctx.lineTo(cw, cy);
      ctx.stroke();
      ctx.restore();
    }
  }

  function drawOverlays() { renderLegend(); Object.keys(PANELS).forEach(drawOverlay); }

  // Class legend for the loaded picks: one swatch per class number present
  // (class 0 -- no rlnClassNumber -- needs none). Rebuilt only when a new picks
  // array arrives, not on every redraw.
  let legendPicks = null;
  function renderLegend() {
    if (legendPicks === state.picks) return;
    legendPicks = state.picks;
    const el = q('[data-role="viz-legend"]');
    const classes = Array.from(new Set(state.picks.map((pk) => pk.class | 0)))
      .filter((c) => c > 0).sort((a, b) => a - b);
    el.replaceChildren();
    el.hidden = classes.length === 0;
    for (const c of classes.slice(0, 40)) {
      const item = document.createElement("span");
      item.className = "viz-legend-item";
      const sw = document.createElement("i");
      sw.className = "viz-legend-swatch";
      sw.style.background = pickClassColor(c);
      item.append(sw, document.createTextNode(`Class ${c}`));
      el.appendChild(item);
    }
    if (classes.length && classes[classes.length - 1] > CLASS_COLOURS.length) {
      const note = document.createElement("div");
      note.className = "viz-hint";
      note.textContent = `Colours repeat after class ${CLASS_COLOURS.length}.`;
      el.appendChild(note);
    }
  }

  // ---- slice fetching ----------------------------------------------------
  // Only panels whose own slice index actually moved are refetched: clicking
  // in XY moves x and y, which changes the ZY and XZ cuts but not XY's own.
  let pending = new Set();
  let sliceTimer = null;

  function requestPanels(keys) {
    keys.forEach((k) => pending.add(k));
    if (sliceTimer) clearTimeout(sliceTimer);
    // Coalesce: a slider drag or a click-drag fires ~60 events/sec, and each
    // one is an mmap + PNG encode on the backend.
    sliceTimer = setTimeout(() => {
      sliceTimer = null;
      const keys2 = Array.from(pending);
      pending = new Set();
      keys2.forEach(fetchPanel);
    }, 60);
  }

  function fetchPanel(key) {
    if (!state.mrc || !state.vinfo) return;
    const p = PANELS[key];
    const index = state[p.normal];
    const params = new URLSearchParams({
      mrc_path: state.mrc, axis: p.axis, index: String(index),
    });
    if (p.transpose) params.set("transpose", "true");
    if (state.sigma > 0) params.set("sigma", String(state.sigma));
    if (state.sigma === 0 || state.contrastEdited) {
      if (state.lo != null) params.set("lo", String(state.lo));
      if (state.hi != null) params.set("hi", String(state.hi));
    }
    const img = q(p.img);
    img.onload = () => drawOverlay(key);
    img.src = `/api/viz/slice?${params.toString()}`;
  }

  function refreshAllPanels() {
    Object.keys(PANELS).forEach(fetchPanel);
    updateMeta();
  }

  function updateMeta() {
    const v = state.vinfo;
    if (!v) return;
    q('[data-role="viz-meta"]').textContent =
      `${state.tomo || ""}  ·  ${v.nx}×${v.ny}×${v.nz}` +
      (v.voxel_size ? `  ·  ${v.voxel_size.toFixed(2)} Å/vox` : "") +
      `  ·  ${state.picks.length} picks  ·  x ${state.x}  y ${state.y}  z ${state.z}`;
  }

  // ---- crosshair movement ------------------------------------------------
  function setPosition(coords, { fromSlider = false } = {}) {
    const changed = [];
    for (const [letter, raw] of Object.entries(coords)) {
      const max = dimOf(letter) - 1;
      const val = Math.max(0, Math.min(max, Math.round(raw)));
      if (val !== state[letter]) { state[letter] = val; changed.push(letter); }
    }
    if (!changed.length) return;
    if (!fromSlider) syncSliders();
    changed.forEach((letter) => {
      q(`[data-role="pos-${letter}-val"]`).textContent = String(state[letter]);
    });
    // A panel is refetched when the coordinate it slices along moved.
    const keys = Object.keys(PANELS).filter((k) => changed.includes(PANELS[k].normal));
    if (keys.length) requestPanels(keys);
    drawOverlays();
    updateMeta();
  }

  function syncSliders() {
    ["x", "y", "z"].forEach((letter) => {
      q(`[data-role="pos-${letter}"]`).value = String(state[letter]);
    });
  }

  function setupPosition() {
    const v = state.vinfo;
    state.x = Math.floor(v.nx / 2);
    state.y = Math.floor(v.ny / 2);
    state.z = Math.floor(v.nz / 2);
    ["x", "y", "z"].forEach((letter) => {
      const sl = q(`[data-role="pos-${letter}"]`);
      sl.max = String(dimOf(letter) - 1);
      sl.value = String(state[letter]);
      q(`[data-role="pos-${letter}-val"]`).textContent = String(state[letter]);
    });
  }

  // ---- panel interaction -------------------------------------------------
  function panelCoordsFromEvent(key, ev) {
    const p = PANELS[key];
    const img = q(p.img);
    const rect = img.getBoundingClientRect();
    if (!rect.width || !rect.height) return null;
    const fx = (ev.clientX - rect.left) / rect.width;
    const fy = (ev.clientY - rect.top) / rect.height;
    return {
      [p.col]: fx * (dimOf(p.col) - 1),
      [p.row]: fy * (dimOf(p.row) - 1),
    };
  }

  body.querySelectorAll(".viz-panel").forEach((panel) => {
    const key = panel.dataset.panel;
    let dragging = false;

    const move = (ev) => {
      if (!state.vinfo) return;
      const coords = panelCoordsFromEvent(key, ev);
      if (coords) setPosition(coords);
    };
    panel.addEventListener("mousedown", (ev) => {
      if (ev.button !== 0) return;
      dragging = true; move(ev); ev.preventDefault();
    });
    panel.addEventListener("mousemove", (ev) => { if (dragging) move(ev); });
    // Listening on window, not the panel: a drag that leaves the panel (easy
    // to do near an edge) would otherwise never see its mouseup and the view
    // would keep following the cursor after the button was released.
    window.addEventListener("mouseup", () => { dragging = false; });

    panel.addEventListener("wheel", (ev) => {
      if (!state.vinfo) return;
      ev.preventDefault();          // don't scroll the popup body
      const normal = PANELS[key].normal;
      const step = ev.shiftKey ? 10 : 1;   // shift = coarse scrub
      setPosition({ [normal]: state[normal] + (ev.deltaY > 0 ? step : -step) });
    }, { passive: false });
  });

  // ---- loading -----------------------------------------------------------
  async function loadVolume(mrcPath) {
    statusEl.textContent = "Loading volume…";
    try {
      // Fetch first, commit state after -- a failed load must not leave
      // state.mrc/state.vinfo describing two different volumes.
      const info = await api(`/api/viz/volume-info?mrc_path=${encodeURIComponent(mrcPath)}`);
      state.mrc = mrcPath;
      state.vinfo = info;
      state.lo = info.contrast_lo;
      state.hi = info.contrast_hi;
      state.contrastEdited = false;
      const vmin = info.sample_min, span = (info.sample_max - info.sample_min) || 1;
      q('[data-role="viz-lo"]').value = String(Math.round(((state.lo - vmin) / span) * 100));
      q('[data-role="viz-hi"]').value = String(Math.round(((state.hi - vmin) / span) * 100));
      q('[data-role="viz-controls"]').style.display = "";
      q('[data-role="viz-open3d"]').style.display = info.nz > 1 ? "" : "none";   // a single image has no 3D view
      q('[data-role="viz-ortho"]').classList.add("loaded");
      setupPosition();
      layoutStage();
      refreshAllPanels();
      statusEl.textContent = "";
    } catch (err) {
      statusEl.textContent = "Could not load volume: " + err.message;
    }
  }

  async function loadPicks(mrcPathForMatch) {
    if (!state.particles) { state.picks = []; return; }
    try {
      const resp = await api(`/api/viz/picks`, {
        method: "POST", headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          particles_path: state.particles,
          tomo_name: state.tomo || mrcPathForMatch,
          volume: state.vinfo,
        }),
      });
      if (resp.matched === false && resp.source === null) {
        // a folder of .coords with no file for this tomogram (a running job has not reached it yet):
        // nothing to load, and nothing to ask about
        state.picks = [];
        statusEl.textContent = resp.message;
        return;
      }
      if (resp.matched === false) {
        const choice = await choiceDialog(
          "⚠ " + resp.message + "\n\nLoad these picks anyway, pick different files, or cancel?",
          [
            { key: "anyway", label: "Load anyway", primary: true },
            { key: "reload", label: "Reload files" },
            { key: "cancel", label: "Cancel", danger: true },
          ]
        );
        if (choice !== "anyway") {
          state.picks = [];
          if (choice === "reload") { q('[data-role="viz-particles"]').focus(); }
          return;
        }
      }
      state.picks = resp.picks || [];
    } catch (err) {
      statusEl.textContent = "Could not load picks: " + err.message;
      state.picks = [];
    }
  }

  // --- Browse buttons ---------------------------------------------------
  // Extension lists mirror what viz.py accepts (VOLUME_SUFFIXES/STAR_SUFFIXES).
  q('[data-role="viz-browse-main"]').addEventListener("click", async () => {
    const picked = await pickFileDialog({
      title: "Select a tomogram or STAR file",
      extensions: [".star", ".mrc", ".mrcs", ".rec", ".st", ".ali"],
      startPath: currentDirOf(q('[data-role="viz-path"]').value),
    });
    if (picked) q('[data-role="viz-path"]').value = picked;
  });
  q('[data-role="viz-browse-main-dir"]').addEventListener("click", async () => {
    const picked = await pickFileDialog({
      title: "Select a folder of tomograms (MRC volumes)", mode: "directory",
      startPath: startFolderOf(q('[data-role="viz-path"]').value),
    });
    if (picked) q('[data-role="viz-path"]').value = picked;
  });
  q('[data-role="viz-browse-particles-dir"]').addEventListener("click", async () => {
    const picked = await pickFileDialog({
      title: "Select a folder of .coords files", mode: "directory",
      startPath: startFolderOf(q('[data-role="viz-particles"]').value || q('[data-role="viz-path"]').value),
    });
    if (picked) q('[data-role="viz-particles"]').value = picked;
  });
  q('[data-role="viz-browse-particles"]').addEventListener("click", async () => {
    const picked = await pickFileDialog({
      title: "Select a particles / coordinates STAR file, or a DeepETPicker .coords file",
      extensions: [".star", ".coords"],
      startPath: currentDirOf(q('[data-role="viz-particles"]').value)
        || currentDirOf(q('[data-role="viz-path"]').value),
    });
    if (picked) q('[data-role="viz-particles"]').value = picked;
  });

  // --- Load button: inspect -> populate tomograms -> load volume+picks ---
  // Named (not an inline arrow in the listener) so initialPath below can
  // trigger the exact same load a manual click would, once, on open.
  async function runVizLoad(preferTomo) {
    // preferTomo: the name of the tomogram to show first (a click on a pick file's row).
    // The Load button passes its click event, which is not a name.
    preferTomo = typeof preferTomo === "string" ? preferTomo : null;
    const path = q('[data-role="viz-path"]').value.trim();
    state.particles = q('[data-role="viz-particles"]').value.trim() || null;
    if (!path) { statusEl.textContent = "Enter a STAR or MRC path."; return; }
    statusEl.textContent = "Inspecting…";
    let info;
    try {
      info = await api(`/api/viz/inspect`, {
        method: "POST", headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ path, particles_path: state.particles }),
      });
    } catch (err) { statusEl.textContent = "Error: " + err.message; return; }

    if (info.particles_path) state.particles = info.particles_path;
    if (info.needs_mrc) {
      statusEl.textContent = (info.warnings || []).join(" ") || "Provide the MRC tomogram as the main path.";
      return;
    }
    const tomos = info.tomograms || [];
    const sel = q('[data-role="viz-tomo"]');
    const firstIndex = Math.max(0, tomos.findIndex((t) => preferTomo && t.name === preferTomo));
    if (tomos.length > 1) {
      sel.innerHTML = tomos.map((t, i) => `<option value="${i}">${escapeHtml(t.name)}</option>`).join("");
      sel.value = String(firstIndex);
      sel.style.display = "";
      sel.onchange = async () => {
        const t = tomos[sel.value];
        state.tomo = t.name;
        await loadVolume(t.mrc_path);
        await loadPicks(t.mrc_path);
        refreshAllPanels();
      };
    } else {
      sel.style.display = "none";
    }
    if (!tomos.length) { statusEl.textContent = "No tomogram volume found to display."; return; }
    const t = tomos[firstIndex];
    state.tomo = t.name;
    await loadVolume(t.mrc_path);
    await loadPicks(t.mrc_path);
    refreshAllPanels();
  }
  q('[data-role="viz-load"]').addEventListener("click", () => runVizLoad());
  q('[data-role="viz-open3d"]').addEventListener("click", () => { if (state.mrc) openVolumeViewer(state.mrc); });

  // --- Controls ---
  ["x", "y", "z"].forEach((letter) => {
    q(`[data-role="pos-${letter}"]`).addEventListener("input", (e) => {
      setPosition({ [letter]: parseInt(e.target.value, 10) }, { fromSlider: true });
    });
  });

  function contrastFromSliders() {
    const v = state.vinfo; if (!v) return;
    const vmin = v.sample_min, span = (v.sample_max - v.sample_min) || 1;
    let lo = vmin + (parseInt(q('[data-role="viz-lo"]').value, 10) / 100) * span;
    let hi = vmin + (parseInt(q('[data-role="viz-hi"]').value, 10) / 100) * span;
    if (hi <= lo) hi = lo + span * 0.01;
    state.lo = lo; state.hi = hi;
    state.contrastEdited = true;
    requestPanels(Object.keys(PANELS));   // contrast affects all three
  }
  q('[data-role="viz-lo"]').addEventListener("input", contrastFromSliders);
  q('[data-role="viz-hi"]').addEventListener("input", contrastFromSliders);

  // Gaussian smoothing: the label follows the drag, but the (server-side)
  // filter only runs when the slider is released -- each change is one 2-D
  // blur per plane inside the kernel on every panel.
  const sigmaSlider = q('[data-role="viz-sigma"]');
  const sigmaLabel = q('[data-role="viz-sigma-val"]');
  const sigmaText = (v) => (v > 0 ? String(v) : "off");
  sigmaSlider.addEventListener("input", () => { sigmaLabel.textContent = sigmaText(parseFloat(sigmaSlider.value)); });
  sigmaSlider.addEventListener("change", () => {
    const v = parseFloat(sigmaSlider.value) || 0;
    if (v === state.sigma) return;
    if ((v > 0) !== (state.sigma > 0)) state.contrastEdited = false;   // different intensity range
    state.sigma = v;
    sigmaLabel.textContent = sigmaText(v);
    requestPanels(Object.keys(PANELS));
  });

  const vizDiamSlider = q('[data-role="viz-diam"]');
  const vizDiamInput = q('[data-role="viz-diam-val"]');
  const diamMin = parseInt(vizDiamSlider.min, 10);
  const diamSliderMax = parseInt(vizDiamSlider.max, 10);
  // The slider's own max (400) is a practical drag range, not a hard cap --
  // some box sizes run up to 600+, so the number input accepts anything up
  // to DIAM_HARD_MAX and just pins the slider thumb at its end once a
  // typed value passes 400, rather than rejecting it.
  const DIAM_HARD_MAX = 2000;
  function setDiameter(value) {
    const clamped = Math.min(DIAM_HARD_MAX, Math.max(diamMin, value));
    state.diameter = clamped;
    vizDiamSlider.value = String(Math.min(clamped, diamSliderMax));
    vizDiamInput.value = String(clamped);
    drawOverlays();
  }
  vizDiamSlider.addEventListener("input", (e) => setDiameter(parseInt(e.target.value, 10)));
  vizDiamInput.addEventListener("input", (e) => {
    const n = parseInt(e.target.value, 10);
    if (!Number.isNaN(n)) setDiameter(n);
  });
  q('[data-role="viz-width"]').addEventListener("input", (e) => {
    state.width = parseInt(e.target.value, 10);
    q('[data-role="viz-width-val"]').textContent = String(state.width);
    drawOverlays();
  });
  q('[data-role="viz-showpicks"]').addEventListener("change", (e) => {
    state.showPicks = e.target.checked; drawOverlays();
  });
  q('[data-role="viz-crosshair"]').addEventListener("change", (e) => {
    state.showCrosshair = e.target.checked; drawOverlays();
  });

  // ---- Picking mode (see pickingContext doc on the function signature) ---
  if (pickingContext) {
    const { runId, kind, sourcePath } = pickingContext;
    let micList = [];        // SPA only -- every micrograph fn_in names
    let micIndex = 0;
    let currentKey = null;   // mic_path (spa) or tomo_name (tomo) -- what Save writes against

    // The job supplies the source; free browsing would let a save target a
    // file this job doesn't actually own.
    const pathInput = q('[data-role="viz-path"]');
    pathInput.value = sourcePath;
    pathInput.disabled = true;
    q('[data-role="viz-browse-main"]').style.display = "none";
    q('[data-role="viz-browse-main-dir"]').style.display = "none";
    q('[data-role="viz-particles"]').closest(".viz-field").style.display = "none";
    q('[data-role="viz-load"]').style.display = "none";

    const pickBar = document.createElement("div");
    pickBar.className = "viz-side-group";
    pickBar.innerHTML = `
      <div class="viz-side-title">Picking</div>
      ${kind === "spa" ? `
      <div class="viz-inputs-row">
        <button type="button" class="btn btn-sm" data-role="pk-prev">◂ Prev</button>
        <span class="viz-hint" data-role="pk-mic-label">–</span>
        <button type="button" class="btn btn-sm" data-role="pk-next">Next ▸</button>
      </div>` : ""}
      <div class="viz-hint">Double-click a view to add a pick there; right-click a pick to delete it.</div>
      <div class="viz-inputs-row">
        <button type="button" class="btn primary btn-sm" data-role="pk-save">💾 Save picks</button>
        <span class="status-line" data-role="pk-status"></span>
      </div>
    `;
    q('[data-role="viz-controls"]').insertAdjacentElement("beforebegin", pickBar);

    async function loadPicksForCurrentKey() {
      if (!currentKey) return;
      try {
        const resp = await api(
          kind === "spa"
            ? `/api/manual-pick/${runId}/spa/load?mic_path=${encodeURIComponent(currentKey)}`
            : `/api/manual-pick/${runId}/tomo/load?tomo_name=${encodeURIComponent(currentKey)}`
              + `&tomograms_star_path=${encodeURIComponent(sourcePath)}`
        );
        state.picks = resp.picks || [];
        drawOverlays();
        updateMeta();
        // Picks made on a different-sized reconstruction of this tomogram were
        // moved onto the current one on load -- say so, since they only
        // become permanent on the next Save.
        if (resp.notice) q('[data-role="pk-status"]').textContent = resp.notice;
      } catch (err) {
        q('[data-role="pk-status"]').textContent = "Could not load existing picks: " + err.message;
      }
    }

    q('[data-role="pk-save"]').addEventListener("click", async () => {
      const statusRole = q('[data-role="pk-status"]');
      if (!currentKey) return;
      statusRole.textContent = "Saving…";
      let saved = null;
      try {
        if (kind === "spa") {
          await api(`/api/manual-pick/${runId}/spa/save`, {
            method: "POST", headers: { "Content-Type": "application/json" },
            body: JSON.stringify({
              mic_path: currentKey,
              picks: state.picks.map((p) => ({ x: p.x, y: p.y, class: p.class })),
            }),
          });
        } else {
          saved = await api(`/api/manual-pick/${runId}/tomo/save`, {
            method: "POST", headers: { "Content-Type": "application/json" },
            body: JSON.stringify({
              tomo_name: currentKey,
              picks: state.picks.map((p) => ({ x: p.x, y: p.y, z: p.z, class: p.class })),
              tomograms_star_path: sourcePath,
            }),
          });
        }
        statusRole.textContent = `Saved ${state.picks.length} pick(s).`
          + (saved && saved.n_outside_volume
            ? ` ${saved.n_outside_volume} lie outside this volume.` : "");
      } catch (err) {
        statusRole.textContent = "Error: " + err.message;
      }
    });

    if (kind === "spa") {
      async function loadMic(index) {
        if (index < 0 || index >= micList.length) return;
        micIndex = index;
        currentKey = micList[micIndex];
        q('[data-role="pk-mic-label"]').textContent =
          `${micIndex + 1} / ${micList.length}: ${currentKey.split("/").pop()}`;
        statusEl.textContent = "Loading…";
        await loadVolume(currentKey);
        await loadPicksForCurrentKey();
        refreshAllPanels();
        statusEl.textContent = "";
      }
      q('[data-role="pk-prev"]').addEventListener("click", () => loadMic(micIndex - 1));
      q('[data-role="pk-next"]').addEventListener("click", () => loadMic(micIndex + 1));
      (async () => {
        statusEl.textContent = "Listing micrographs…";
        try {
          const resp = await api(
            `/api/manual-pick/${runId}/spa/micrographs?fn_in=${encodeURIComponent(sourcePath)}`
          );
          micList = resp.micrographs || [];
          if (micList.length) await loadMic(0);
          else statusEl.textContent = "No micrographs found.";
        } catch (err) {
          statusEl.textContent = "Error: " + err.message;
        }
      })();
    } else {
      (async () => {
        statusEl.textContent = "Inspecting…";
        try {
          const info = await api("/api/viz/inspect", {
            method: "POST", headers: { "Content-Type": "application/json" },
            body: JSON.stringify({ path: sourcePath }),
          });
          const tomos = info.tomograms || [];
          if (!tomos.length) { statusEl.textContent = "No tomograms found."; return; }
          const sel = q('[data-role="viz-tomo"]');
          const selectTomo = async (t) => {
            state.tomo = t.name;
            currentKey = t.name;
            statusEl.textContent = "Loading…";
            await loadVolume(t.mrc_path);
            await loadPicksForCurrentKey();
            refreshAllPanels();
            statusEl.textContent = "";
          };
          if (tomos.length > 1) {
            sel.innerHTML = tomos.map((t, i) => `<option value="${i}">${escapeHtml(t.name)}</option>`).join("");
            sel.style.display = "";
            sel.onchange = () => selectTomo(tomos[sel.value]);
          }
          await selectTomo(tomos[0]);
        } catch (err) {
          statusEl.textContent = "Error: " + err.message;
        }
      })();
    }

    // Double-click to add, right-click to delete the nearest pick -- see
    // panelCoordsFromEvent above for the col/row mapping this reuses.
    body.querySelectorAll(".viz-panel").forEach((panel) => {
      const key = panel.dataset.panel;
      panel.addEventListener("dblclick", (ev) => {
        if (!state.vinfo || !currentKey) return;
        const coords = panelCoordsFromEvent(key, ev);
        if (!coords) return;
        const pick = kind === "spa"
          ? { x: state.x, y: state.y, ...coords, class: 1 }
          : { x: state.x, y: state.y, z: state.z, ...coords, class: 1 };
        state.picks.push(pick);
        drawOverlays();
        updateMeta();
      });
      panel.addEventListener("contextmenu", (ev) => {
        ev.preventDefault();
        if (!state.vinfo || !currentKey || !state.picks.length) return;
        const coords = panelCoordsFromEvent(key, ev);
        if (!coords) return;
        const p = PANELS[key];
        // Nearest pick in this panel's two in-plane axes, gated to the same
        // +/-radius the overlay itself draws with at the CURRENT crosshair
        // depth on this panel's normal axis -- "visibly on this slice" and
        // "deletable from this slice" have to agree, or a right-click could
        // delete a pick the user can't actually see right now. (For a 2D
        // micrograph there's no normal-axis coordinate on a pick at all --
        // state[p.normal] - undefined is NaN, and NaN > r is always false,
        // so the depth gate correctly never excludes anything there.)
        const r = state.diameter / 2;
        let best = -1, bestDist = Infinity;
        state.picks.forEach((pk, i) => {
          if (Math.abs(state[p.normal] - pk[p.normal]) > r) return;
          const d = Math.hypot(coords[p.col] - pk[p.col], coords[p.row] - pk[p.row]);
          if (d < bestDist) { bestDist = d; best = i; }
        });
        if (best >= 0 && bestDist <= r * 1.5) {
          state.picks.splice(best, 1);
          drawOverlays();
          updateMeta();
        }
      });
    });
  }

  new WinBox({
    title: pickingContext ? "Manual Picking" : "Tomogram Viewer",
    width: "1040px", height: "800px",
    x: "center", y: "center",
    mount: body,
    class: ["viz-winbox"],
    onresize: () => layoutStage(),
  });
  // WinBox mounts asynchronously; the first layout needs the real box size.
  setTimeout(layoutStage, 0);

  // A caller that already knows exactly which file to show (e.g. the
  // Outputs tab, clicking a predicted .mrc row) skips the manual
  // type-a-path-and-click-Load step and just runs it once automatically.
  // Not offered together with pickingContext -- picking mode locks the path
  // field to its own sourcePath already (see above) and has no Load button.
  if (initialPath && !pickingContext) {
    q('[data-role="viz-path"]').value = initialPath;
    if (opts.particles) q('[data-role="viz-particles"]').value = opts.particles;
    runVizLoad(opts.tomo || null);
  }
}

document.getElementById("visualizeBtn").addEventListener("click", () => openVisualizer());
document.getElementById("volume3dBtn").addEventListener("click", () => openVolumeViewer());

// ---- Exclude Tilt Images: the in-browser tilt-image reviewer ------------
// Opened from a TomoExcludeTiltImages job popup's "Open Reviewer" button
// (def.picker_kind === "excludetilts" -- see openJobPopup's pickerBtn
// wiring). Replaces relion_tomo_exclude_tilt_images' own napari desktop
// window (no headless flag at all) with a plain checklist: one tilt series
// at a time, each of its images as a thumbnail + checkbox row. Checked =
// kept, unchecked = excluded -- Save posts the FULL current checkbox state
// for that series (not a diff), matching exclude_tilts.py's own
// "always re-derive from the original input" contract (see its module
// docstring), so there's no accumulation across saves and re-checking a
// previously-excluded image genuinely re-includes it.
//
// Thumbnail size (issue #75 -- the fixed 64px thumbnail was too small to
// judge ice contamination/thickness by eye) is a remembered preference,
// same storage pattern as CC_VIEW_KEY etc. above: a UI choice, not job
// data, so it survives reloads but starts every NEW user at the original
// 64px default rather than forcing a size on them.
const XT_THUMB_SIZE_KEY = "relion_us_xt_thumb_size";
const PROGRESS_EVERY_N_KEY = "relion_us_progress_every_n";

async function openExcludeTiltsEditor({ runId, sourcePath }) {
  const body = document.createElement("div");
  body.className = "xt-popup";
  body.innerHTML = `
    <aside class="xt-series-list" data-role="xt-series-list">
      <div class="xt-hint">Loading tilt series…</div>
    </aside>
    <div class="xt-main">
      <div class="xt-toolbar">
        <span class="xt-series-title" data-role="xt-series-title">Select a tilt series</span>
        <div class="xt-toolbar-actions">
          <label class="progress-select" title="Enlarge thumbnails to check for ice contamination, uneven ice thickness, or other image-quality issues before excluding an image">
            Size
            <select data-role="xt-thumb-size">
              <option value="64">Small</option>
              <option value="128">Medium</option>
              <option value="240">Large</option>
              <option value="400">X-Large</option>
            </select>
          </label>
          <button type="button" class="btn btn-sm" data-role="xt-select-all">Include all</button>
          <button type="button" class="btn btn-sm" data-role="xt-select-none">Exclude all</button>
          <button type="button" class="btn primary btn-sm" data-role="xt-save">💾 Save exclusions</button>
        </div>
      </div>
      <div class="status-line xt-status" data-role="xt-status"></div>
      <div class="xt-image-list" data-role="xt-image-list">
        <div class="xt-hint">Pick a tilt series on the left to review its images.</div>
      </div>
    </div>
  `;

  const q = (sel) => body.querySelector(sel);
  const seriesListEl = q('[data-role="xt-series-list"]');
  const seriesTitleEl = q('[data-role="xt-series-title"]');
  const statusEl = q('[data-role="xt-status"]');
  const imageListEl = q('[data-role="xt-image-list"]');
  const thumbSizeSelect = q('[data-role="xt-thumb-size"]');

  let seriesList = [];   // [{name, n_images, n_excluded}]
  let currentName = null;
  let currentImages = []; // last-loaded images for currentName
  let thumbSize = 64;     // px -- see applyThumbSize below

  // Fetches at 2x the displayed size so a scaled-up thumbnail stays sharp
  // rather than just stretching the original 64px render.
  function maxDimFor(size) {
    return size * 2;
  }

  function applyThumbSize(size) {
    thumbSize = size;
    body.style.setProperty("--xt-thumb-size", `${size}px`);
    try { localStorage.setItem(XT_THUMB_SIZE_KEY, String(size)); } catch (e) { /* noop */ }
  }

  let storedThumbSize = NaN;
  try { storedThumbSize = parseInt(localStorage.getItem(XT_THUMB_SIZE_KEY), 10); } catch (e) { /* noop */ }
  applyThumbSize(Number.isFinite(storedThumbSize) ? storedThumbSize : thumbSize);
  thumbSizeSelect.value = String(thumbSize);
  thumbSizeSelect.addEventListener("change", () => {
    applyThumbSize(Number(thumbSizeSelect.value));
    renderImages();
  });

  function renderSeriesList() {
    seriesListEl.innerHTML = seriesList.map((s) => `
      <button type="button" class="xt-series-row ${s.name === currentName ? "active" : ""}" data-name="${escapeHtml(s.name)}">
        <span class="xt-series-name">${escapeHtml(s.name)}</span>
        <span class="xt-series-badge ${s.n_excluded > 0 ? "xt-series-badge-warn" : ""}">${s.n_images - s.n_excluded}/${s.n_images}</span>
      </button>
    `).join("");
    seriesListEl.querySelectorAll(".xt-series-row").forEach((btn) => {
      btn.addEventListener("click", () => loadSeries(btn.dataset.name));
    });
  }

  async function refreshSeriesList() {
    const resp = await api(`/api/exclude-tilts/${runId}/series`);
    seriesList = resp.series || [];
    renderSeriesList();
  }

  function renderImages() {
    if (!currentImages.length) {
      imageListEl.innerHTML = '<div class="xt-hint">No images in this tilt series.</div>';
      return;
    }
    imageListEl.innerHTML = currentImages.map((img, i) => `
      <label class="xt-image-row ${img.excluded ? "xt-excluded" : ""}" data-index="${i}">
        <input type="checkbox" data-role="xt-check" ${img.excluded ? "" : "checked"} />
        ${img.mic_name
          ? `<img class="xt-thumb" loading="lazy" alt="" src="/api/viz/slice?mrc_path=${encodeURIComponent(img.mic_name)}&axis=z&index=0&max_dim=${maxDimFor(thumbSize)}" />`
          : '<span class="xt-thumb xt-thumb-missing"></span>'}
        <span class="xt-image-meta">
          <span class="xt-angle">${img.tilt_angle === null || img.tilt_angle === undefined ? "?" : img.tilt_angle.toFixed(1)}°</span>
          <span class="xt-sub">${[
            img.pre_exposure !== null && img.pre_exposure !== undefined ? `dose ${img.pre_exposure.toFixed(1)} e⁻/Å²` : null,
            img.ctf_max_resolution !== null && img.ctf_max_resolution !== undefined ? `CTF ${img.ctf_max_resolution.toFixed(1)} Å` : null,
            img.accum_motion_total !== null && img.accum_motion_total !== undefined ? `motion ${img.accum_motion_total.toFixed(1)} Å` : null,
          ].filter(Boolean).join(" · ")}</span>
        </span>
      </label>
    `).join("");
    imageListEl.querySelectorAll(".xt-image-row").forEach((row) => {
      const checkbox = row.querySelector('[data-role="xt-check"]');
      checkbox.addEventListener("change", () => row.classList.toggle("xt-excluded", !checkbox.checked));
    });
  }

  async function loadSeries(name) {
    currentName = name;
    renderSeriesList();
    seriesTitleEl.textContent = name;
    statusEl.textContent = "Loading images…";
    imageListEl.innerHTML = "";
    try {
      const resp = await api(`/api/exclude-tilts/${runId}/images?tomo_name=${encodeURIComponent(name)}`);
      currentImages = resp.images || [];
      renderImages();
      statusEl.textContent = `${currentImages.length} image(s).`;
    } catch (err) {
      statusEl.textContent = "Error: " + err.message;
    }
  }

  q('[data-role="xt-select-all"]').addEventListener("click", () => {
    imageListEl.querySelectorAll('[data-role="xt-check"]').forEach((cb) => {
      cb.checked = true;
      cb.closest(".xt-image-row").classList.remove("xt-excluded");
    });
  });
  q('[data-role="xt-select-none"]').addEventListener("click", () => {
    imageListEl.querySelectorAll('[data-role="xt-check"]').forEach((cb) => {
      cb.checked = false;
      cb.closest(".xt-image-row").classList.add("xt-excluded");
    });
  });

  q('[data-role="xt-save"]').addEventListener("click", async () => {
    if (!currentName || !currentImages.length) return;
    statusEl.textContent = "Saving…";
    const rows = imageListEl.querySelectorAll(".xt-image-row");
    const excludedMovieNames = [];
    rows.forEach((row) => {
      const i = Number(row.dataset.index);
      const checked = row.querySelector('[data-role="xt-check"]').checked;
      if (!checked) excludedMovieNames.push(currentImages[i].movie_name);
    });
    try {
      const result = await api(`/api/exclude-tilts/${runId}/save`, {
        method: "POST", headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ tomo_name: currentName, excluded_movie_names: excludedMovieNames }),
      });
      statusEl.textContent = `Saved: ${result.n_kept}/${result.n_total} kept.`;
      await refreshSeriesList();
      await loadSeries(currentName);
    } catch (err) {
      statusEl.textContent = "Error: " + err.message;
    }
  });

  try {
    await refreshSeriesList();
    if (seriesList.length) await loadSeries(seriesList[0].name);
    else seriesListEl.innerHTML = `<div class="xt-hint">No tilt series found in ${escapeHtml(sourcePath)}.</div>`;
  } catch (err) {
    seriesListEl.innerHTML = `<div class="xt-hint">Error: ${escapeHtml(err.message)}</div>`;
  }

  new WinBox({
    title: "Exclude Tilt Images",
    width: "1040px", height: "800px",
    x: "center", y: "center",
    mount: body,
    class: ["viz-winbox"],
  });
}

// ---- Select: the in-browser class/micrograph/particle selector -----------
// Opened from a Select job popup's "🎯 Select Classes" button, shown only
// once the run's own command confirms the server routed it into the
// interactive branch (see openJobPopup's selectPickerBtn wiring). Replaces
// relion_display's own --gui desktop window for all three of its
// interactive input variants (see select_interactive.py's module
// docstring): a thumbnail grid, click-to-toggle selected (no pre-selection,
// matching real RELION), Save writes fresh from the original input every
// time, so re-saving with a different pick never accumulates. The
// server's /classes response carries a "mode" ("classes" | "micrographs" |
// "particles") this function renders differently but interacts with
// identically (same toggle/select-all/save mechanics throughout).
async function openSelectClassPicker({ runId }) {
  const body = document.createElement("div");
  body.className = "sel-popup";
  body.innerHTML = `
    <div class="sel-toolbar">
      <span class="sel-status" data-role="sel-status">Loading…</span>
      <div class="sel-toolbar-actions">
        <button type="button" class="btn btn-sm" data-role="sel-select-all">Select all</button>
        <button type="button" class="btn btn-sm" data-role="sel-select-none">Select none</button>
        <button type="button" class="btn primary btn-sm" data-role="sel-save">💾 Save selection</button>
      </div>
    </div>
    <div class="sel-grid" data-role="sel-grid">
      <div class="sel-hint">Loading…</div>
    </div>
  `;

  const q = (sel) => body.querySelector(sel);
  const statusEl = q('[data-role="sel-status"]');
  const gridEl = q('[data-role="sel-grid"]');

  let mode = "classes";
  // Normalized across all 3 modes: {key, reference, title, subtitle,
  // nParticles} -- key is class_number for classes, row_index otherwise
  // (both are already the exact ints the /save endpoint's "selected" list
  // expects back).
  let items = [];
  const selected = new Set();
  const noun = () => (mode === "classes" ? "classes" : mode === "particles" ? "particles" : "micrographs");

  function normalizeItems(resp) {
    mode = resp.mode || "classes";
    if (mode === "classes") {
      return (resp.classes || []).map((c) => ({
        key: c.class_number, reference: c.reference,
        title: `#${c.class_number}`,
        subtitle: `${(c.distribution * 100).toFixed(1)}%${c.resolution_A ? ` · ${c.resolution_A.toFixed(1)} Å` : ""}`,
        nParticles: c.nr_particles || 0,
      }));
    }
    return (resp.items || []).map((it) => ({
      key: it.row_index, reference: it.reference,
      title: it.label || it.reference, subtitle: "", nParticles: 0,
    }));
  }

  function summaryText() {
    const nParticles = items.filter((it) => selected.has(it.key)).reduce((sum, it) => sum + it.nParticles, 0);
    const particleNote = mode === "classes" ? ` (${nParticles} particles)` : "";
    return `${selected.size}/${items.length} ${noun()} selected${particleNote}`;
  }

  function renderGrid() {
    if (!items.length) {
      gridEl.innerHTML = `<div class="sel-hint">No ${noun()} found.</div>`;
      return;
    }
    // Reuses the Progress tab's own .thumb-grid/.thumb/figcaption shape
    // (thumbGridHtml, above) so this grid looks the same whether it's
    // read-only (mid-run progress) or this selectable one --
    // sel-clickable/sel-selected are the only new modifiers.
    gridEl.className = "thumb-grid";
    gridEl.innerHTML = items.map((it) => `
      <figure class="thumb sel-clickable ${selected.has(it.key) ? "sel-selected" : ""}" data-key="${it.key}">
        <img loading="lazy" alt="${escapeHtml(it.title)}" src="/api/select/${runId}/thumbnail?reference=${encodeURIComponent(it.reference)}" />
        <figcaption>${escapeHtml(it.title)}${it.subtitle ? ` · ${it.subtitle}` : ""}${mode === "classes" ? `<br>${it.nParticles} particles` : ""}</figcaption>
      </figure>
    `).join("");
    gridEl.querySelectorAll(".sel-clickable").forEach((card) => {
      card.addEventListener("click", () => {
        const key = Number(card.dataset.key);
        if (selected.has(key)) selected.delete(key); else selected.add(key);
        card.classList.toggle("sel-selected", selected.has(key));
        statusEl.textContent = summaryText();
      });
    });
  }

  q('[data-role="sel-select-all"]').addEventListener("click", () => {
    items.forEach((it) => selected.add(it.key));
    renderGrid();
    statusEl.textContent = summaryText();
  });
  q('[data-role="sel-select-none"]').addEventListener("click", () => {
    selected.clear();
    renderGrid();
    statusEl.textContent = summaryText();
  });

  q('[data-role="sel-save"]').addEventListener("click", async () => {
    statusEl.textContent = "Saving…";
    try {
      const result = await api(`/api/select/${runId}/save`, {
        method: "POST", headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ selected: Array.from(selected) }),
      });
      if (mode === "classes") {
        statusEl.textContent = `Saved: ${result.n_classes_selected} classes, ${result.n_particles} particles`
          + (result.class_averages_written ? " (particles.star + class_averages.star written)." : " (particles.star written).");
      } else {
        const fname = mode === "particles" ? "particles.star" : "micrographs.star";
        statusEl.textContent = `Saved: ${result.n_written} ${noun()} (${fname} written).`;
      }
    } catch (err) {
      statusEl.textContent = "Error: " + err.message;
    }
  });

  try {
    const resp = await api(`/api/select/${runId}/classes`);
    items = normalizeItems(resp);
    renderGrid();
    statusEl.textContent = summaryText();
  } catch (err) {
    gridEl.innerHTML = `<div class="sel-hint">Error: ${escapeHtml(err.message)}</div>`;
    statusEl.textContent = "";
  }

  new WinBox({
    title: "Select Classes",
    width: "900px", height: "700px",
    x: "center", y: "center",
    mount: body,
    class: ["viz-winbox"],
  });
}

// ==========================================================================
// Server-side FILE picker.
// Reuses POST /api/project/browse (which already returns files alongside
// folders) rather than an <input type="file">: the backend may be on a
// different machine than the browser — an HPC login node, typically — so the
// browser's own filesystem is not the one holding the data. Returns a path
// relative to the project when the pick is inside it (what the viewer's API
// expects), or an absolute path otherwise.
// ==========================================================================

let cachedProjectPath = null;

// Where a Browse button should open: the folder holding whatever is already
// typed in that field, so re-browsing resumes where you left off. Returns null
// (meaning "start at the project directory") when the field is empty or has no
// folder part.
// Where a folder picker should open for a field that holds either a file or a
// folder: a file's own folder, or the folder itself -- made absolute either
// way, since the browse endpoint takes no project-relative paths.
function startFolderOf(value) {
  const v = (value || "").trim().replace(/\/+$/, "");
  if (!v) return null;
  if (/\.[A-Za-z0-9]+$/.test(v.slice(v.lastIndexOf("/") + 1))) return currentDirOf(v);
  if (v.startsWith("/")) return v;
  return cachedProjectPath ? `${cachedProjectPath.replace(/\/+$/, "")}/${v}` : v;
}

function currentDirOf(value) {
  const v = (value || "").trim();
  if (!v) return null;
  const idx = v.lastIndexOf("/");
  if (idx < 0) return null;                    // a bare filename -> project dir
  const dir = v.slice(0, idx);
  if (!dir) return "/";
  if (dir.startsWith("/")) return dir;         // already absolute
  return cachedProjectPath ? `${cachedProjectPath.replace(/\/+$/, "")}/${dir}` : dir;
}

function pickFileDialog({ title = "Select a file", extensions = [], startPath = null, mode = "file" } = {}) {
  const isDirMode = mode === "directory";
  const exts = extensions.map((e) => e.toLowerCase());
  const matches = (name) => !exts.length || exts.some((e) => name.toLowerCase().endsWith(e));

  return new Promise((resolve) => {
    const overlay = document.createElement("div");
    // Own class so this is unambiguous: the Change Project modal is always in
    // the DOM (hidden) and also carries .modal-overlay/.project-browser.
    overlay.className = "modal-overlay file-picker";
    overlay.innerHTML = `
      <div class="modal">
        <h3>${escapeHtml(title)}</h3>
        <p class="modal-hint">
          ${isDirMode
            ? "Listing folders on the machine running the backend. Click a folder to open it, then "
              + "“Select This Folder” below."
            : "Listing files on the machine running the backend"
              + (exts.length ? ` — showing ${exts.map(escapeHtml).join(", ")}` : "")
              + ". Click a folder to open it, or a file to choose it."}
        </p>
        <div class="modal-row">
          <input type="text" data-role="pick-path" placeholder="/path/to/folder" />
          <button class="btn" data-role="pick-go">Go</button>
        </div>
        <div class="picker-current" data-role="pick-current"></div>
        <div class="project-browser" data-role="pick-list"></div>
        <div class="modal-actions">
          ${isDirMode ? '<button class="btn primary" data-role="pick-select-folder">Select This Folder</button>' : ""}
          <button class="btn" data-role="pick-cancel">Cancel</button>
        </div>
      </div>`;
    document.body.appendChild(overlay);

    const listEl = overlay.querySelector('[data-role="pick-list"]');
    const currentEl = overlay.querySelector('[data-role="pick-current"]');
    const pathInput = overlay.querySelector('[data-role="pick-path"]');
    let currentListedPath = null; // the folder currently shown, for "Select This Folder"

    function finish(value) {
      overlay.remove();
      resolve(value);
    }

    // Prefer a project-relative path: the viewer resolves relative paths
    // against the project directory, and that's also what RELION itself
    // stores, so it keeps typed and picked paths in the same idiom.
    function toProjectRelative(fullPath) {
      if (!cachedProjectPath) return fullPath;
      const root = cachedProjectPath.replace(/\/+$/, "");
      if (fullPath === root) return fullPath;
      if (fullPath.startsWith(root + "/")) return fullPath.slice(root.length + 1);
      return fullPath;
    }

    async function show(path) {
      // Show where we're going before the round trip finishes: the dialog is
      // in the DOM the moment it opens, and leaving the location line blank
      // until the listing arrives reads as "no folder" on a slow filesystem
      // (a cold cluster mount can take a second).
      if (path) currentEl.textContent = path;
      listEl.setAttribute("aria-busy", "true");
      let listing;
      try {
        listing = await api("/api/project/browse", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ path: path || "" }),
        });
      } catch (err) {
        // A field's own value can point to a directory that doesn't exist
        // yet -- e.g. Import's fn_in_raw defaults to RELION's own example
        // "Micrographs/*.tif", and a fresh project has no Micrographs/
        // folder -- so fall back to the project root once rather than
        // stranding the user on a bare error with nowhere to click.
        if (path && cachedProjectPath && path !== cachedProjectPath) {
          listEl.removeAttribute("aria-busy");
          show(cachedProjectPath);
          return;
        }
        listEl.innerHTML = `<div class="browser-entry picker-note">Could not open: ${escapeHtml(err.message)}</div>`;
        listEl.removeAttribute("aria-busy");
        return;
      }
      listEl.removeAttribute("aria-busy");
      currentEl.textContent = listing.path;
      pathInput.value = listing.path;
      currentListedPath = listing.path;
      listEl.innerHTML = "";

      if (listing.parent) {
        const up = document.createElement("div");
        up.className = "browser-entry";
        up.textContent = "⬆ ..";
        up.addEventListener("click", () => show(listing.parent));
        listEl.appendChild(up);
      }
      const base = listing.path.replace(/\/+$/, "");
      const dirs = listing.entries.filter((e) => e.is_dir);
      // Directory mode never lists files -- there's nothing to click one
      // for (the folder itself is the pick, via "Select This Folder"
      // below), and showing them unclickable just reads as broken.
      const files = isDirMode ? [] : listing.entries.filter((e) => !e.is_dir && matches(e.name));

      dirs.forEach((entry) => {
        const row = document.createElement("div");
        row.className = "browser-entry";
        row.textContent = "📁 " + entry.name;
        row.addEventListener("click", () => show(`${base}/${entry.name}`));
        listEl.appendChild(row);
      });
      files.forEach((entry) => {
        const row = document.createElement("div");
        row.className = "browser-entry picker-file";
        row.textContent = "📄 " + entry.name;
        row.addEventListener("click", () => finish(toProjectRelative(`${base}/${entry.name}`)));
        listEl.appendChild(row);
      });
      if (!dirs.length && !files.length) {
        const none = document.createElement("div");
        none.className = "browser-entry picker-note";
        none.textContent = isDirMode
          ? "(no subfolders here)"
          : exts.length
            ? `(no subfolders, and no ${exts.join(" / ")} files here)`
            : "(empty)";
        listEl.appendChild(none);
      }
    }

    if (isDirMode) {
      overlay.querySelector('[data-role="pick-select-folder"]').addEventListener("click", () => {
        if (currentListedPath) finish(toProjectRelative(currentListedPath));
      });
    }
    overlay.querySelector('[data-role="pick-cancel"]').addEventListener("click", () => finish(null));
    overlay.querySelector('[data-role="pick-go"]').addEventListener("click", () => show(pathInput.value.trim()));
    pathInput.addEventListener("keydown", (e) => {
      if (e.key === "Enter") { e.preventDefault(); show(pathInput.value.trim()); }
    });
    overlay.addEventListener("click", (e) => { if (e.target === overlay) finish(null); });
    document.addEventListener("keydown", function onEsc(e) {
      if (e.key === "Escape" && document.body.contains(overlay)) {
        document.removeEventListener("keydown", onEsc);
        finish(null);
      }
    });

    show(startPath || cachedProjectPath || "");
  });
}

// Job types with a live Progress tab. Must match backend progress.PROGRESS_JOBS
// (the backend is authoritative — it returns supported:false and the tab hides
// itself if these ever drift).
const PROGRESS_JOB_TYPES = new Set([
  "Class2D", "Class3D", "Autorefine", "Inimodel", "MultiBody", "TomoReconPart",
]);

// Job types with a live Progress tab showing IsoNet2's own loss-curve
// PNGs (see isonetLossSupported's docstring) -- a separate set from
// PROGRESS_JOB_TYPES above on purpose: these have no backend
// progress.PROGRESS_JOBS counterpart at all, and never should (that
// endpoint is RELION-iteration-STAR-specific).
const ISONET_LOSS_JOB_TYPES = new Set(["IsonetDenoise", "IsonetRefine", "DeepETPickerTrain"]);

// Make Mask's Progress tab shows a picture of the first mask (see
// isonetMaskSupported).
const ISONET_MASK_JOB_TYPES = new Set(["IsonetMakeMask"]);

// The exact filenames IsoNet2 itself writes (IsoNet/models/train.py's
// plot_metrics() call: loss_{split}.png, split="full" for Denoise's n2n,
// "top"/"bottom" for Refine's two-half DuoNet) -- confirmed against
// IsoNet2's own source, not guessed. A job writes only the ones relevant
// to its own method, so this is filtered against, not assumed complete.
const ISONET_LOSS_FILES = new Set(["loss_full.png", "loss_top.png", "loss_bottom.png"]);

// Colour of a pick circle in the orthogonal viewer, by RELION class number.
// Classes 1..8 get distinct colours that read on a grey tomogram; later ones
// repeat (the legend says so). Picks without a class column (0) keep the
// original green. The first five are the colours the viewer always used for
// classes 1-5, so existing projects look the same.
const CLASS_COLOURS = ["#ff6ac1", "#f5a623", "#4aa3ff", "#e5484d", "#39d353", "#ffe14d", "#2fd6d0", "#b07cff"];
const NO_CLASS_COLOUR = "#39d353";
// (Not "classColor": that name is the Analyze charts' palette function further down.)
function pickClassColor(c) {
  c = c | 0;
  return c > 0 ? CLASS_COLOURS[(c - 1) % CLASS_COLOURS.length] : NO_CLASS_COLOUR;
}

// Job types with an end-of-job CTF QC tab. Must match backend
// ctf_qc.supports_ctf_qc (the backend is authoritative — see PROGRESS_JOB_TYPES
// above for why).
const CTF_QC_JOB_TYPES = new Set(["Ctffind"]);

// Job types with a meaningful 3D viewing-direction plot -- PROGRESS_JOB_TYPES
// minus Class2D, whose particles have no rlnAngleRot/rlnAngleTilt at all
// (only an in-plane rlnAnglePsi). Must match backend
// progress.ORIENTATION_DISTRIBUTION_JOBS.
const ORIENTATION_JOB_TYPES = new Set(
  [...PROGRESS_JOB_TYPES].filter((t) => t !== "Class2D")
);

// ==========================================================================
// Small SVG charts for the job Progress tab.
// Hand-rolled rather than pulling in a charting library: the whole frontend is
// dependency-free and offline-capable (HPC login nodes often have no outbound
// internet), and these are two simple forms. Colours are read from the CSS
// theme variables so both charts follow the dark/light switch, and each is
// redrawn on `relion-us-theme-changed`.
// ==========================================================================

function themeColors() {
  const cs = getComputedStyle(document.documentElement);
  const v = (name, fallback) => (cs.getPropertyValue(name) || fallback).trim();
  return {
    s1: v("--series-1", "#3987e5"),
    s2: v("--series-2", "#d95926"),
    text: v("--text", "#e6e9ee"),
    dim: v("--text-dim", "#9aa4b2"),
    grid: v("--grid", "#384049"),
    surface: v("--panel", "#23272e"),
  };
}

const SVG_NS = "http://www.w3.org/2000/svg";
function svgEl(name, attrs = {}) {
  const el = document.createElementNS(SVG_NS, name);
  for (const [k, val] of Object.entries(attrs)) el.setAttribute(k, String(val));
  return el;
}

// Line chart: resolution (Å) against iteration. Two series max, one shared
// y-axis (never a second scale — two measures of different scale would be two
// charts). Lower Å is better, stated in the axis label rather than inverting
// the axis, which reads as a trick.
function drawResolutionChart(host, iterations) {
  host.innerHTML = "";
  const series = [
    { key: "resolution_A", label: "Current", color: "s1" },
    { key: "best_class_resolution_A", label: "Best class", color: "s2" },
  ].filter((sr) => iterations.some((p) => p[sr.key] != null));
  if (!series.length) {
    host.innerHTML = '<div class="progress-empty">No resolution numbers reported yet.</div>';
    return;
  }
  const c = themeColors();
  const W = 460, H = 140, ML = 46, MR = 58, MT = 22, MB = 26;
  const plotW = W - ML - MR, plotH = H - MT - MB;
  const its = iterations.map((p) => p.iteration);
  const xMin = Math.min(...its), xMax = Math.max(...its);
  const vals = [];
  series.forEach((sr) => iterations.forEach((p) => { if (p[sr.key] != null) vals.push(p[sr.key]); }));
  let yMin = Math.min(...vals), yMax = Math.max(...vals);
  if (yMax - yMin < 1e-9) { yMin -= 1; yMax += 1; }
  const pad = (yMax - yMin) * 0.1;
  yMin -= pad; yMax += pad;
  const X = (i) => ML + (xMax === xMin ? plotW / 2 : ((i - xMin) / (xMax - xMin)) * plotW);
  const Y = (v) => MT + plotH - ((v - yMin) / (yMax - yMin)) * plotH;

  const svg = svgEl("svg", { viewBox: `0 0 ${W} ${H}`, class: "progress-chart", role: "img" });
  svg.appendChild(svgEl("title", {})).textContent = "Resolution by iteration (lower Å is better)";

  // recessive gridlines + y labels
  for (let t = 0; t <= 3; t++) {
    const v = yMin + ((yMax - yMin) * t) / 3, y = Y(v);
    svg.appendChild(svgEl("line", { x1: ML, y1: y, x2: ML + plotW, y2: y, stroke: c.grid, "stroke-width": 1, opacity: 0.5 }));
    const lab = svgEl("text", { x: ML - 6, y: y + 3, "text-anchor": "end", fill: c.dim, "font-size": 9 });
    lab.textContent = v.toFixed(1);
    svg.appendChild(lab);
  }
  const yTitle = svgEl("text", { x: 0, y: 9, fill: c.dim, "font-size": 9 });
  yTitle.textContent = "Resolution, Å (lower = better)";
  svg.appendChild(yTitle);

  // x labels: first and last iteration only, to stay uncluttered
  [xMin, xMax].forEach((i, idx) => {
    const t = svgEl("text", { x: X(i), y: H - 8, "text-anchor": idx ? "end" : "start", fill: c.dim, "font-size": 9 });
    t.textContent = `it ${i}`;
    svg.appendChild(t);
  });

  series.forEach((sr) => {
    const pts = iterations.filter((p) => p[sr.key] != null);
    if (!pts.length) return;
    const d = pts.map((p, i) => `${i ? "L" : "M"}${X(p.iteration).toFixed(1)},${Y(p[sr.key]).toFixed(1)}`).join(" ");
    svg.appendChild(svgEl("path", {
      d, fill: "none", stroke: c[sr.color], "stroke-width": 2,
      "stroke-linejoin": "round", "stroke-linecap": "round",
    }));
    const last = pts[pts.length - 1];
    // 2px surface ring so overlapping end markers stay separable
    svg.appendChild(svgEl("circle", {
      cx: X(last.iteration), cy: Y(last[sr.key]), r: 4,
      fill: c[sr.color], stroke: c.surface, "stroke-width": 2,
    }));
    // direct label on the final point (≤4 series, so both get one)
    const lab = svgEl("text", {
      x: X(last.iteration) + 8, y: Y(last[sr.key]) + 3, fill: c.text, "font-size": 10,
    });
    lab.textContent = `${last[sr.key].toFixed(1)} Å`;
    svg.appendChild(lab);
  });

  // hover: nearest iteration, crosshair + tooltip
  const hoverLine = svgEl("line", { y1: MT, y2: MT + plotH, stroke: c.dim, "stroke-width": 1, opacity: 0 });
  svg.appendChild(hoverLine);
  const hit = svgEl("rect", { x: ML, y: MT, width: plotW, height: plotH, fill: "transparent" });
  svg.appendChild(hit);
  const tip = document.createElement("div");
  tip.className = "progress-tooltip hidden";
  host.appendChild(svg);
  host.appendChild(tip);
  hit.addEventListener("mousemove", (ev) => {
    const box = svg.getBoundingClientRect();
    const px = ((ev.clientX - box.left) / box.width) * W;
    let nearest = iterations[0];
    iterations.forEach((p) => {
      if (Math.abs(X(p.iteration) - px) < Math.abs(X(nearest.iteration) - px)) nearest = p;
    });
    hoverLine.setAttribute("x1", X(nearest.iteration));
    hoverLine.setAttribute("x2", X(nearest.iteration));
    hoverLine.setAttribute("opacity", "0.6");
    tip.classList.remove("hidden");
    tip.style.left = `${(X(nearest.iteration) / W) * 100}%`;
    tip.innerHTML = `<b>Iteration ${nearest.iteration}</b>` +
      series.map((sr) => nearest[sr.key] == null ? "" :
        `<br><span class="tip-swatch" style="background:${c[sr.color]}"></span>${escapeHtml(sr.label)}: ${nearest[sr.key].toFixed(2)} Å`).join("");
  });
  hit.addEventListener("mouseleave", () => {
    hoverLine.setAttribute("opacity", "0");
    tip.classList.add("hidden");
  });

  if (series.length >= 2) {
    const legend = document.createElement("div");
    legend.className = "progress-legend";
    legend.innerHTML = series.map((sr) =>
      `<span><span class="tip-swatch" style="background:${c[sr.color]}"></span>${escapeHtml(sr.label)}</span>`).join("");
    host.appendChild(legend);
  }
}

// Line chart: one arbitrary numeric field against iteration -- a single-
// series sibling of drawResolutionChart, for values with their OWN unit
// (degrees, Å) that must not share an axis with resolution or with each
// other ("never a second scale" -- see drawResolutionChart's own comment).
// Used for the Progress tab's rotational/translational sampling-accuracy
// charts, whose numbers were already being parsed out of every iteration's
// model.star for the class list (see progress.py's accuracy_rotation_deg/
// accuracy_translation_A) but never plotted before.
function drawAccuracyChart(host, iterations, { key, label, unit = "", color = "s1" }) {
  host.innerHTML = "";
  const pts = iterations.filter((p) => p[key] != null);
  if (!pts.length) {
    host.innerHTML = '<div class="progress-empty">Not reported for this job.</div>';
    return;
  }
  const c = themeColors();
  const W = 460, H = 120, ML = 46, MR = 20, MT = 18, MB = 26;
  const plotW = W - ML - MR, plotH = H - MT - MB;
  const xMin = Math.min(...iterations.map((p) => p.iteration));
  const xMax = Math.max(...iterations.map((p) => p.iteration));
  let yMin = Math.min(...pts.map((p) => p[key])), yMax = Math.max(...pts.map((p) => p[key]));
  if (yMax - yMin < 1e-9) { yMin -= 1; yMax += 1; }
  const pad = (yMax - yMin) * 0.1;
  yMin -= pad; yMax += pad;
  const X = (i) => ML + (xMax === xMin ? plotW / 2 : ((i - xMin) / (xMax - xMin)) * plotW);
  const Y = (v) => MT + plotH - ((v - yMin) / (yMax - yMin)) * plotH;

  const svg = svgEl("svg", { viewBox: `0 0 ${W} ${H}`, class: "progress-chart", role: "img" });
  svg.appendChild(svgEl("title", {})).textContent = `${label} by iteration`;

  for (let t = 0; t <= 2; t++) {
    const v = yMin + ((yMax - yMin) * t) / 2, y = Y(v);
    svg.appendChild(svgEl("line", { x1: ML, y1: y, x2: ML + plotW, y2: y, stroke: c.grid, "stroke-width": 1, opacity: 0.5 }));
    const lab = svgEl("text", { x: ML - 6, y: y + 3, "text-anchor": "end", fill: c.dim, "font-size": 9 });
    lab.textContent = v.toFixed(2);
    svg.appendChild(lab);
  }
  [xMin, xMax].forEach((i, idx) => {
    const t = svgEl("text", { x: X(i), y: H - 8, "text-anchor": idx ? "end" : "start", fill: c.dim, "font-size": 9 });
    t.textContent = `it ${i}`;
    svg.appendChild(t);
  });

  const d = pts.map((p, i) => `${i ? "L" : "M"}${X(p.iteration).toFixed(1)},${Y(p[key]).toFixed(1)}`).join(" ");
  svg.appendChild(svgEl("path", {
    d, fill: "none", stroke: c[color], "stroke-width": 2,
    "stroke-linejoin": "round", "stroke-linecap": "round",
  }));
  const last = pts[pts.length - 1];
  svg.appendChild(svgEl("circle", {
    cx: X(last.iteration), cy: Y(last[key]), r: 4, fill: c[color], stroke: c.surface, "stroke-width": 2,
  }));
  const lab = svgEl("text", { x: X(last.iteration) + 8, y: Y(last[key]) + 3, fill: c.text, "font-size": 10 });
  lab.textContent = `${last[key].toFixed(2)}${unit}`;
  svg.appendChild(lab);

  const hoverLine = svgEl("line", { y1: MT, y2: MT + plotH, stroke: c.dim, "stroke-width": 1, opacity: 0 });
  svg.appendChild(hoverLine);
  const hit = svgEl("rect", { x: ML, y: MT, width: plotW, height: plotH, fill: "transparent" });
  svg.appendChild(hit);
  const tip = document.createElement("div");
  tip.className = "progress-tooltip hidden";
  host.appendChild(svg);
  host.appendChild(tip);
  hit.addEventListener("mousemove", (ev) => {
    const box = svg.getBoundingClientRect();
    const px = ((ev.clientX - box.left) / box.width) * W;
    let nearest = pts[0];
    pts.forEach((p) => { if (Math.abs(X(p.iteration) - px) < Math.abs(X(nearest.iteration) - px)) nearest = p; });
    hoverLine.setAttribute("x1", X(nearest.iteration));
    hoverLine.setAttribute("x2", X(nearest.iteration));
    hoverLine.setAttribute("opacity", "0.6");
    tip.classList.remove("hidden");
    tip.style.left = `${(X(nearest.iteration) / W) * 100}%`;
    tip.innerHTML = `<b>Iteration ${nearest.iteration}</b><br>${escapeHtml(label)}: ${nearest[key].toFixed(2)}${unit}`;
  });
  hit.addEventListener("mouseleave", () => {
    hoverLine.setAttribute("opacity", "0");
    tip.classList.add("hidden");
  });
}

// Bar chart: share of particles per class, latest iteration. One series, so no
// legend — the heading names it.
function drawClassDistributionChart(host, classes) {
  host.innerHTML = "";
  if (!classes.length) {
    host.innerHTML = '<div class="progress-empty">No class distribution reported yet.</div>';
    return;
  }
  const c = themeColors();
  const W = 460, barH = 13, gap = 4, ML = 34, MR = 46, MT = 6;
  const H = MT + classes.length * (barH + gap);
  const plotW = W - ML - MR;
  const maxV = Math.max(...classes.map((k) => k.distribution), 0.0001);
  const svg = svgEl("svg", { viewBox: `0 0 ${W} ${H}`, class: "progress-chart", role: "img" });
  svg.appendChild(svgEl("title", {})).textContent = "Share of particles per class";
  const tip = document.createElement("div");
  tip.className = "progress-tooltip hidden";

  classes.forEach((k, i) => {
    const y = MT + i * (barH + gap);
    const w = Math.max(1, (k.distribution / maxV) * plotW);
    const lab = svgEl("text", { x: ML - 6, y: y + barH - 4, "text-anchor": "end", fill: c.dim, "font-size": 9 });
    lab.textContent = `#${k.index}`;
    svg.appendChild(lab);
    // 4px rounded data-end, anchored to the baseline
    const bar = svgEl("rect", { x: ML, y, width: w, height: barH, rx: 4, fill: c.s1 });
    svg.appendChild(bar);
    const val = svgEl("text", { x: ML + w + 6, y: y + barH - 4, fill: c.text, "font-size": 10 });
    val.textContent = `${(k.distribution * 100).toFixed(1)}%`;
    svg.appendChild(val);
    bar.addEventListener("mouseenter", () => {
      tip.classList.remove("hidden");
      tip.style.left = "10%";
      tip.innerHTML = `<b>Class ${k.index}</b><br>${(k.distribution * 100).toFixed(1)}% of particles` +
        (k.resolution_A != null ? `<br>${k.resolution_A.toFixed(2)} Å` : "");
    });
    bar.addEventListener("mouseleave", () => tip.classList.add("hidden"));
  });
  host.appendChild(svg);
  host.appendChild(tip);
}

// A distinct hue per class, spread evenly around the wheel -- Class2D
// routinely has 20-100+ classes, far more than the theme's fixed
// --series-1/--series-2 pair covers, so colors are generated rather than
// looked up. Fixed saturation/lightness read reasonably against both
// dark and light --panel (a filled area's contrast partner is the grid/
// border around it, not the page background, unlike a thin line).
// Okabe & Ito (2008)'s colorblind-safe qualitative palette -- chosen
// specifically to stay distinguishable under the common forms of color
// vision deficiency (deuteranopia/protanopia, ~8% of men), unlike an
// arbitrary hue-wheel rotation (the previous approach here), which sweeps
// straight through the red/orange/green region that collapses to
// near-identical browns for exactly that group. Omits the original
// palette's black (this app supports a dark theme, where black is
// invisible against the chart background). A chart can have more classes
// than the palette has entries (Class2D routinely has 20-50+), so beyond
// one full pass through it this cycles with a lightness shift rather than
// picking a new hue -- any new hue eventually re-enters the unsafe region,
// while a lightness shift never does.
const COLORBLIND_SAFE_PALETTE = [
  "#e69f00", "#56b4e9", "#009e73", "#f0e442", "#0072b2", "#d55e00", "#cc79a7",
];
function _shadeHex(hex, percent) {
  const n = parseInt(hex.slice(1), 16);
  const clamp = (v) => Math.max(0, Math.min(255, v));
  const r = clamp(((n >> 16) & 0xff) + Math.round(255 * (percent / 100)));
  const g = clamp(((n >> 8) & 0xff) + Math.round(255 * (percent / 100)));
  const b = clamp((n & 0xff) + Math.round(255 * (percent / 100)));
  return `#${((1 << 24) + (r << 16) + (g << 8) + b).toString(16).slice(1)}`;
}
function classColor(index, _total) {
  const n = COLORBLIND_SAFE_PALETTE.length;
  const i = Math.max(0, index - 1);
  const base = COLORBLIND_SAFE_PALETTE[i % n];
  const pass = Math.floor(i / n);
  if (pass === 0) return base;
  return _shadeHex(base, pass % 2 === 1 ? -22 : 22);
}

// Stacked-area chart: each class's share of particles, across every
// iteration (the Analyze popup's 2D/3D Classification tabs -- see
// openAnalyzePopup) -- distinct from drawClassDistributionChart above
// (a bar chart of the LATEST iteration only, used by the Progress tab).
// `classes` is {classIndex: [fraction_per_iteration, ...]}, each array
// parallel to `iterations`. Bands are drawn bottom-to-top in class-index
// order, each one's bottom edge riding on the running total of every class
// stacked below it -- reused as the next band's own bottom, alongside its
// own top -- so no matter how the shares shift, the stack always fills
// 0-100%.
function drawClassDistributionSeriesChart(host, iterations, classes) {
  host.innerHTML = "";
  const classIndices = Object.keys(classes).map(Number).sort((a, b) => a - b);
  if (!iterations.length || !classIndices.length) {
    host.innerHTML = '<div class="progress-empty">No class-distribution history reported yet.</div>';
    return;
  }
  const c = themeColors();
  const W = 460, H = 160, ML = 40, MR = 20, MT = 18, MB = 26;
  const plotW = W - ML - MR, plotH = H - MT - MB;
  const n = iterations.length;
  const xMin = iterations[0], xMax = iterations[n - 1];
  const X = (i) => ML + (xMax === xMin ? plotW / 2 : ((i - xMin) / (xMax - xMin)) * plotW);
  const Y = (v) => MT + plotH - v * plotH; // v is a 0..1 fraction of the stack

  const svg = svgEl("svg", { viewBox: `0 0 ${W} ${H}`, class: "progress-chart", role: "img" });
  svg.appendChild(svgEl("title", {})).textContent = "Class distribution by iteration";

  for (let t = 0; t <= 4; t++) {
    const v = t / 4, y = Y(v);
    svg.appendChild(svgEl("line", { x1: ML, y1: y, x2: ML + plotW, y2: y, stroke: c.grid, "stroke-width": 1, opacity: 0.5 }));
    const lab = svgEl("text", { x: ML - 6, y: y + 3, "text-anchor": "end", fill: c.dim, "font-size": 9 });
    lab.textContent = `${(v * 100).toFixed(0)}%`;
    svg.appendChild(lab);
  }
  [xMin, xMax].forEach((i, idx) => {
    const t = svgEl("text", { x: X(i), y: H - 8, "text-anchor": idx ? "end" : "start", fill: c.dim, "font-size": 9 });
    t.textContent = `it ${i}`;
    svg.appendChild(t);
  });

  const cumTop = iterations.map(() => 0);
  classIndices.forEach((classIdx) => {
    const values = classes[classIdx];
    const bands = iterations.map((it, i) => {
      const v = values[i] != null ? values[i] : 0;
      const bottom = cumTop[i];
      const top = bottom + v;
      cumTop[i] = top;
      return { it, bottom, top };
    });
    const topPath = bands.map((b, i) => `${i ? "L" : "M"}${X(b.it).toFixed(1)},${Y(b.top).toFixed(1)}`).join(" ");
    const bottomPath = bands.slice().reverse()
      .map((b) => `L${X(b.it).toFixed(1)},${Y(b.bottom).toFixed(1)}`).join(" ");
    svg.appendChild(svgEl("path", {
      d: `${topPath} ${bottomPath} Z`,
      fill: classColor(classIdx, classIndices.length), opacity: 0.85,
      stroke: c.surface, "stroke-width": 0.5,
    }));
  });
  host.appendChild(svg);

  // Hover: nearest iteration's classes, largest share first, capped at 8 --
  // this chart routinely has far more classes than a tooltip can usefully
  // list one-per-line.
  const MAX_TOOLTIP_CLASSES = 8;
  const hoverLine = svgEl("line", { y1: MT, y2: MT + plotH, stroke: c.dim, "stroke-width": 1, opacity: 0 });
  svg.appendChild(hoverLine);
  const hit = svgEl("rect", { x: ML, y: MT, width: plotW, height: plotH, fill: "transparent" });
  svg.appendChild(hit);
  const tip = document.createElement("div");
  tip.className = "progress-tooltip hidden";
  host.appendChild(tip);
  hit.addEventListener("mousemove", (ev) => {
    const box = svg.getBoundingClientRect();
    const px = ((ev.clientX - box.left) / box.width) * W;
    let nearestI = 0;
    iterations.forEach((it, i) => {
      if (Math.abs(X(it) - px) < Math.abs(X(iterations[nearestI]) - px)) nearestI = i;
    });
    const nearestIt = iterations[nearestI];
    hoverLine.setAttribute("x1", X(nearestIt));
    hoverLine.setAttribute("x2", X(nearestIt));
    hoverLine.setAttribute("opacity", "0.6");
    tip.classList.remove("hidden");
    tip.style.left = `${(X(nearestIt) / W) * 100}%`;
    const ranked = classIndices
      .map((classIdx) => ({ classIdx, v: classes[classIdx][nearestI] }))
      .filter((r) => r.v != null)
      .sort((a, b) => b.v - a.v);
    const shown = ranked.slice(0, MAX_TOOLTIP_CLASSES)
      .map((r) => `<br><span class="tip-swatch" style="background:${classColor(r.classIdx, classIndices.length)}"></span>` +
        `Class ${r.classIdx}: ${(r.v * 100).toFixed(1)}%`)
      .join("");
    const more = ranked.length > MAX_TOOLTIP_CLASSES
      ? `<br><span class="tip-more">+${ranked.length - MAX_TOOLTIP_CLASSES} more</span>` : "";
    tip.innerHTML = `<b>Iteration ${nearestIt}</b>${shown}${more}`;
  });
  hit.addEventListener("mouseleave", () => {
    hoverLine.setAttribute("opacity", "0");
    tip.classList.add("hidden");
  });
}

// Multi-line chart: FSC (or SSNR) against resolution shell, one line per
// class -- the Analyze popup's 3D Classification/3D Refine tabs (see
// renderAnalyzeClassificationTab). `classes` is {classIndex: {resolution:
// [...], fsc: [...], ssnr: [...]}}, all three arrays parallel (one entry per
// Fourier shell, ascending index = ascending resolution = descending Å).
// X is plotted by SHELL INDEX, not by the Å value directly: shells are
// evenly spaced in frequency (1/Å), which is what a real FSC plot's x-axis
// actually is -- Å values only label the two ends, the same "first/last
// iteration" labeling convention drawResolutionChart already uses, just
// applied to shells instead.
function drawClassFscChart(host, classes, { metric = "fsc" } = {}) {
  host.innerHTML = "";
  const classIndices = Object.keys(classes).map(Number).sort((a, b) => a - b);
  const series = classIndices
    .map((idx) => ({ idx, resolution: classes[idx].resolution, values: classes[idx][metric] }))
    .filter((s) => s.values && s.values.length);
  if (!series.length) {
    host.innerHTML = `<div class="progress-empty">No ${metric === "fsc" ? "FSC" : "SSNR"} data in this iteration.</div>`;
    return;
  }
  const c = themeColors();
  const W = 460, H = 160, ML = 40, MR = 20, MT = 18, MB = 30;
  const plotW = W - ML - MR, plotH = H - MT - MB;
  const n = Math.max(...series.map((s) => s.values.length));
  const yRef = metric === "fsc" ? 0.143 : 1.0; // gold-standard threshold vs. SSNR=1
  let yMax = Math.max(yRef, ...series.flatMap((s) => s.values)) * 1.08;
  const yMin = Math.min(0, ...series.flatMap((s) => s.values));
  const X = (i) => ML + (n <= 1 ? plotW / 2 : (i / (n - 1)) * plotW);
  const Y = (v) => MT + plotH - ((v - yMin) / (yMax - yMin)) * plotH;

  const svg = svgEl("svg", { viewBox: `0 0 ${W} ${H}`, class: "progress-chart", role: "img" });
  svg.appendChild(svgEl("title", {})).textContent =
    metric === "fsc" ? "Gold-standard FSC by resolution shell" : "SSNR by resolution shell";

  for (let t = 0; t <= 3; t++) {
    const v = yMin + ((yMax - yMin) * t) / 3, y = Y(v);
    svg.appendChild(svgEl("line", { x1: ML, y1: y, x2: ML + plotW, y2: y, stroke: c.grid, "stroke-width": 1, opacity: 0.5 }));
    const lab = svgEl("text", { x: ML - 6, y: y + 3, "text-anchor": "end", fill: c.dim, "font-size": 9 });
    lab.textContent = v.toFixed(2);
    svg.appendChild(lab);
  }
  const refY = Y(yRef);
  svg.appendChild(svgEl("line", {
    x1: ML, y1: refY, x2: ML + plotW, y2: refY, stroke: c.dim, "stroke-width": 1, "stroke-dasharray": "3,3",
  }));
  const refLab = svgEl("text", { x: ML + plotW, y: refY - 3, "text-anchor": "end", fill: c.dim, "font-size": 8 });
  refLab.textContent = metric === "fsc" ? "0.143" : "SSNR = 1";
  svg.appendChild(refLab);

  const resArr = series[0].resolution;
  [0, resArr.length - 1].forEach((i, idx) => {
    const t = svgEl("text", { x: X(i), y: H - 8, "text-anchor": idx ? "end" : "start", fill: c.dim, "font-size": 9 });
    t.textContent = `${resArr[i].toFixed(1)} Å`;
    svg.appendChild(t);
  });

  series.forEach((s) => {
    const color = classColor(s.idx, classIndices.length);
    const d = s.values.map((v, i) => `${i ? "L" : "M"}${X(i).toFixed(1)},${Y(v).toFixed(1)}`).join(" ");
    svg.appendChild(svgEl("path", {
      d, fill: "none", stroke: color, "stroke-width": 1.5, "stroke-linejoin": "round", "stroke-linecap": "round",
    }));
  });
  host.appendChild(svg);

  // Hover: nearest shell's classes, largest value first -- same cap-and-rank
  // pattern as drawClassDistributionSeriesChart's tooltip, for the same
  // reason (routinely more classes than a tooltip can list one-per-line).
  const MAX_TOOLTIP_CLASSES = 8;
  const hoverLine = svgEl("line", { y1: MT, y2: MT + plotH, stroke: c.dim, "stroke-width": 1, opacity: 0 });
  svg.appendChild(hoverLine);
  const hit = svgEl("rect", { x: ML, y: MT, width: plotW, height: plotH, fill: "transparent" });
  svg.appendChild(hit);
  const tip = document.createElement("div");
  tip.className = "progress-tooltip hidden";
  host.appendChild(tip);
  hit.addEventListener("mousemove", (ev) => {
    const box = svg.getBoundingClientRect();
    const px = ((ev.clientX - box.left) / box.width) * W;
    let nearestI = 0;
    for (let i = 1; i < n; i++) {
      if (Math.abs(X(i) - px) < Math.abs(X(nearestI) - px)) nearestI = i;
    }
    hoverLine.setAttribute("x1", X(nearestI));
    hoverLine.setAttribute("x2", X(nearestI));
    hoverLine.setAttribute("opacity", "0.6");
    tip.classList.remove("hidden");
    tip.style.left = `${(X(nearestI) / W) * 100}%`;
    const ranked = series
      .filter((s) => s.values[nearestI] != null)
      .map((s) => ({ idx: s.idx, v: s.values[nearestI] }))
      .sort((a, b) => b.v - a.v);
    const shown = ranked.slice(0, MAX_TOOLTIP_CLASSES)
      .map((r) => `<br><span class="tip-swatch" style="background:${classColor(r.idx, classIndices.length)}"></span>` +
        `Class ${r.idx}: ${r.v.toFixed(3)}`)
      .join("");
    const more = ranked.length > MAX_TOOLTIP_CLASSES
      ? `<br><span class="tip-more">+${ranked.length - MAX_TOOLTIP_CLASSES} more</span>` : "";
    tip.innerHTML = `<b>${resArr[nearestI].toFixed(1)} Å</b>${shown}${more}`;
  });
  hit.addEventListener("mouseleave", () => {
    hoverLine.setAttribute("opacity", "0");
    tip.classList.add("hidden");
  });
}

// Line chart: DefocusU/DefocusV against micrograph order, for the CTF QC tab.
// Same shape as drawResolutionChart (two series, one shared y-axis, hover
// crosshair) but plotted against micrograph INDEX rather than iteration --
// CTF Estimation has no notion of iterations, just the order RELION joined
// the micrographs in.
function drawDefocusTrendChart(host, micrographs) {
  host.innerHTML = "";
  const series = [
    { key: "defocus_u", label: "Defocus U", color: "s1" },
    { key: "defocus_v", label: "Defocus V", color: "s2" },
  ].filter((sr) => micrographs.some((m) => m[sr.key] != null));
  if (!series.length) {
    host.innerHTML = '<div class="progress-empty">No defocus numbers reported.</div>';
    return;
  }
  const c = themeColors();
  const W = 460, H = 140, ML = 54, MR = 20, MT = 22, MB = 26;
  const plotW = W - ML - MR, plotH = H - MT - MB;
  const n = micrographs.length;
  const vals = [];
  series.forEach((sr) => micrographs.forEach((m) => { if (m[sr.key] != null) vals.push(m[sr.key]); }));
  let yMin = Math.min(...vals), yMax = Math.max(...vals);
  if (yMax - yMin < 1e-9) { yMin -= 1; yMax += 1; }
  const pad = (yMax - yMin) * 0.1;
  yMin -= pad; yMax += pad;
  const X = (i) => ML + (n <= 1 ? plotW / 2 : (i / (n - 1)) * plotW);
  const Y = (v) => MT + plotH - ((v - yMin) / (yMax - yMin)) * plotH;
  // Defocus values run into the tens of thousands (Å) — µm reads far easier.
  const um = (v) => (v / 10000).toFixed(2);

  const svg = svgEl("svg", { viewBox: `0 0 ${W} ${H}`, class: "progress-chart", role: "img" });
  svg.appendChild(svgEl("title", {})).textContent = "Defocus by micrograph order";

  for (let t = 0; t <= 3; t++) {
    const v = yMin + ((yMax - yMin) * t) / 3, y = Y(v);
    svg.appendChild(svgEl("line", { x1: ML, y1: y, x2: ML + plotW, y2: y, stroke: c.grid, "stroke-width": 1, opacity: 0.5 }));
    const lab = svgEl("text", { x: ML - 6, y: y + 3, "text-anchor": "end", fill: c.dim, "font-size": 9 });
    lab.textContent = `${um(v)}`;
    svg.appendChild(lab);
  }
  const yTitle = svgEl("text", { x: 0, y: 9, fill: c.dim, "font-size": 9 });
  yTitle.textContent = "Defocus, µm";
  svg.appendChild(yTitle);
  [0, n - 1].forEach((i, idx) => {
    if (i < 0) return;
    const t = svgEl("text", { x: X(i), y: H - 8, "text-anchor": idx ? "end" : "start", fill: c.dim, "font-size": 9 });
    t.textContent = `#${i + 1}`;
    svg.appendChild(t);
  });

  series.forEach((sr) => {
    const pts = micrographs.map((m, i) => [i, m[sr.key]]).filter(([, v]) => v != null);
    if (!pts.length) return;
    const d = pts.map(([i, v], k) => `${k ? "L" : "M"}${X(i).toFixed(1)},${Y(v).toFixed(1)}`).join(" ");
    svg.appendChild(svgEl("path", { d, fill: "none", stroke: c[sr.color], "stroke-width": 1.5, opacity: 0.85 }));
  });

  const hoverLine = svgEl("line", { y1: MT, y2: MT + plotH, stroke: c.dim, "stroke-width": 1, opacity: 0 });
  svg.appendChild(hoverLine);
  const hit = svgEl("rect", { x: ML, y: MT, width: plotW, height: plotH, fill: "transparent" });
  svg.appendChild(hit);
  const tip = document.createElement("div");
  tip.className = "progress-tooltip hidden";
  host.appendChild(svg);
  host.appendChild(tip);
  hit.addEventListener("mousemove", (ev) => {
    const box = svg.getBoundingClientRect();
    const px = ((ev.clientX - box.left) / box.width) * W;
    let nearest = 0, best = Infinity;
    for (let i = 0; i < n; i++) {
      const dist = Math.abs(X(i) - px);
      if (dist < best) { best = dist; nearest = i; }
    }
    const m = micrographs[nearest];
    hoverLine.setAttribute("x1", X(nearest));
    hoverLine.setAttribute("x2", X(nearest));
    hoverLine.setAttribute("opacity", "0.6");
    tip.classList.remove("hidden");
    tip.style.left = `${(X(nearest) / W) * 100}%`;
    tip.innerHTML = `<b>${escapeHtml(m.name)}</b>` +
      series.map((sr) => m[sr.key] == null ? "" :
        `<br><span class="tip-swatch" style="background:${c[sr.color]}"></span>${escapeHtml(sr.label)}: ${um(m[sr.key])} µm`).join("");
  });
  hit.addEventListener("mouseleave", () => {
    hoverLine.setAttribute("opacity", "0");
    tip.classList.add("hidden");
  });

  const legend = document.createElement("div");
  legend.className = "progress-legend";
  legend.innerHTML = series.map((sr) =>
    `<span><span class="tip-swatch" style="background:${c[sr.color]}"></span>${escapeHtml(sr.label)}</span>`).join("");
  host.appendChild(legend);
}

// Histogram: bins a flat array of numbers into ~14 buckets and draws vertical
// bars. Used for the CTF QC tab's defocus/astigmatism/max-resolution/FOM
// distributions -- one series each, so no legend, just a hover tooltip
// giving the bucket's range and count.
function drawHistogramChart(host, values, { unit = "", color = "s1" } = {}) {
  host.innerHTML = "";
  const nums = values.filter((v) => v != null && Number.isFinite(v));
  if (!nums.length) {
    host.innerHTML = '<div class="progress-empty">No values reported.</div>';
    return;
  }
  const c = themeColors();
  const W = 460, H = 130, ML = 34, MR = 12, MT = 10, MB = 28;
  const plotW = W - ML - MR, plotH = H - MT - MB;
  let vMin = Math.min(...nums), vMax = Math.max(...nums);
  if (vMax - vMin < 1e-9) { vMin -= 0.5; vMax += 0.5; }
  const NBINS = Math.min(14, Math.max(5, Math.round(Math.sqrt(nums.length))));
  const binW = (vMax - vMin) / NBINS;
  const counts = new Array(NBINS).fill(0);
  nums.forEach((v) => {
    let idx = Math.floor((v - vMin) / binW);
    if (idx >= NBINS) idx = NBINS - 1;
    if (idx < 0) idx = 0;
    counts[idx]++;
  });
  const maxCount = Math.max(...counts, 1);
  const barGap = 2;
  const barW = plotW / NBINS - barGap;
  const X = (i) => ML + i * (plotW / NBINS) + barGap / 2;
  const Y = (v) => MT + plotH - (v / maxCount) * plotH;

  const svg = svgEl("svg", { viewBox: `0 0 ${W} ${H}`, class: "progress-chart", role: "img" });
  svg.appendChild(svgEl("title", {})).textContent = "Distribution";
  const tip = document.createElement("div");
  tip.className = "progress-tooltip hidden";

  for (let t = 0; t <= 2; t++) {
    const v = (maxCount * t) / 2, y = Y(v);
    svg.appendChild(svgEl("line", { x1: ML, y1: y, x2: ML + plotW, y2: y, stroke: c.grid, "stroke-width": 1, opacity: 0.5 }));
    const lab = svgEl("text", { x: ML - 6, y: y + 3, "text-anchor": "end", fill: c.dim, "font-size": 9 });
    lab.textContent = Math.round(v);
    svg.appendChild(lab);
  }
  [vMin, vMax].forEach((v, idx) => {
    const t = svgEl("text", {
      x: idx ? ML + plotW : ML, y: H - 6,
      "text-anchor": idx ? "end" : "start", fill: c.dim, "font-size": 9,
    });
    t.textContent = `${v.toFixed(1)}${unit}`;
    svg.appendChild(t);
  });

  counts.forEach((count, i) => {
    const y = Y(count);
    const bar = svgEl("rect", { x: X(i), y, width: Math.max(1, barW), height: MT + plotH - y, fill: c[color] });
    svg.appendChild(bar);
    bar.addEventListener("mouseenter", () => {
      tip.classList.remove("hidden");
      tip.style.left = `${((X(i) + barW / 2) / W) * 100}%`;
      const lo = vMin + i * binW, hi = lo + binW;
      tip.innerHTML = `<b>${count}</b> micrograph${count === 1 ? "" : "s"}<br>${lo.toFixed(2)}–${hi.toFixed(2)}${unit}`;
    });
    bar.addEventListener("mouseleave", () => tip.classList.add("hidden"));
  });
  host.appendChild(svg);
  host.appendChild(tip);
}

// Heatmap: particle count per (rot, tilt) bin -- the classic "is the sphere
// actually covered, or stuck in a couple of preferred views" viewing-
// direction QC plot. Grid cells rather than a projected sphere: this
// codebase's whole charting approach is small hand-rolled SVG, and a flat
// rot-x-tilt grid needs no projection math to read correctly, at the cost
// of the poles looking stretched (the same tradeoff an equirectangular map
// makes) -- an acceptable one for spotting a missing wedge of orientations,
// which is what this plot is actually for.
// Status line / empty state shared by the Progress tab and the 3D popup.
// Particles RELION hasn't assigned an orientation yet (rot = tilt = psi = 0)
// are left out of the plot server-side; say so rather than silently dropping.
function orientationStatusText(data) {
  const unassigned = data.n_unassigned
    ? ` (${data.n_unassigned.toLocaleString()} not yet assigned, not shown)` : "";
  return `iteration ${data.iteration} · ${data.n_particles.toLocaleString()} particles${unassigned}`;
}

function orientationUnavailableHtml(data) {
  if (data.n_unassigned) {
    return `<div class="progress-empty">Iteration ${data.iteration}: none of its ${data.n_unassigned.toLocaleString()} particles has been assigned an orientation yet.</div>`;
  }
  return data.iteration != null
    ? `<div class="progress-empty">Iteration ${data.iteration}'s data.star has no orientation columns yet.</div>`
    : '<div class="progress-empty">No completed iteration to read yet.</div>';
}

function drawOrientationHeatmap(host, data) {
  host.innerHTML = "";
  const { counts, n_rot_bins: nRot, n_tilt_bins: nTilt } = data;
  const maxCount = Math.max(...counts.map((row) => Math.max(...row)), 1);
  if (maxCount <= 1 && counts.every((row) => row.every((v) => v === 0))) {
    host.innerHTML = '<div class="progress-empty">No orientation data in this iteration.</div>';
    return;
  }
  const c = themeColors();
  const W = 460, H = 200, ML = 54, MR = 12, MT = 10, MB = 30;
  const plotW = W - ML - MR, plotH = H - MT - MB;
  const cellW = plotW / nRot, cellH = plotH / nTilt;

  const svg = svgEl("svg", { viewBox: `0 0 ${W} ${H}`, class: "progress-chart", role: "img" });
  svg.appendChild(svgEl("title", {})).textContent = "Viewing-direction distribution";
  const tip = document.createElement("div");
  tip.className = "progress-tooltip hidden";

  // Accent-tinted intensity: 0 count stays the panel colour (invisible
  // against the chart background), highest count reaches full accent —
  // a single hue reads as "more/less", unlike a rainbow scale that implies
  // categories that don't exist here.
  const heat = (v) => {
    const t = v / maxCount;
    return `color-mix(in srgb, ${c.surface} ${(1 - t) * 100}%, ${c.s1} ${t * 100}%)`;
  };

  for (let ti = 0; ti < nTilt; ti++) {
    for (let ri = 0; ri < nRot; ri++) {
      const count = counts[ti][ri];
      const rect = svgEl("rect", {
        x: ML + ri * cellW, y: MT + ti * cellH,
        width: Math.ceil(cellW) + 0.5, height: Math.ceil(cellH) + 0.5,
        fill: count ? heat(count) : c.surface,
      });
      svg.appendChild(rect);
      if (count) {
        rect.addEventListener("mouseenter", () => {
          tip.classList.remove("hidden");
          tip.style.left = `${((ML + (ri + 0.5) * cellW) / W) * 100}%`;
          const rot = (ri / nRot) * 360 - 180, tilt = (ti / nTilt) * 180;
          tip.innerHTML = `<b>${count.toLocaleString()}</b> particle${count === 1 ? "" : "s"}` +
            `<br>rot ${rot.toFixed(0)}° · tilt ${tilt.toFixed(0)}°`;
        });
        rect.addEventListener("mouseleave", () => tip.classList.add("hidden"));
      }
    }
  }

  [-180, 0, 180].forEach((v) => {
    const x = ML + ((v + 180) / 360) * plotW;
    const t = svgEl("text", { x, y: H - 10, "text-anchor": "middle", fill: c.dim, "font-size": 9 });
    t.textContent = `${v}°`;
    svg.appendChild(t);
  });
  svg.appendChild((() => {
    const t = svgEl("text", { x: ML + plotW / 2, y: H - 1, "text-anchor": "middle", fill: c.dim, "font-size": 9 });
    t.textContent = "rot";
    return t;
  })());
  [0, 90, 180].forEach((v) => {
    const y = MT + (v / 180) * plotH;
    const t = svgEl("text", { x: ML - 6, y: y + 3, "text-anchor": "end", fill: c.dim, "font-size": 9 });
    t.textContent = `${v}°`;
    svg.appendChild(t);
  });
  const yTitle = svgEl("text", { x: 0, y: 9, fill: c.dim, "font-size": 9 });
  yTitle.textContent = "tilt";
  svg.appendChild(yTitle);

  host.appendChild(svg);
  host.appendChild(tip);
}

// ==========================================================================
// Theme (dark default / light alternative)
// The whole stylesheet is written against CSS variables, so switching themes
// is just stamping data-theme on <html>. Dark stays the default -- the light
// theme is opt-in and remembered.
// ==========================================================================
const THEME_STORAGE_KEY = "relion_us_theme";

function setTheme(theme, { persist = true } = {}) {
  const value = theme === "light" ? "light" : "dark";
  document.documentElement.setAttribute("data-theme", value);
  const btn = document.getElementById("themeBtn");
  if (btn) {
    // The button shows the CURRENT theme, and its title says what clicking does.
    btn.textContent = value === "light" ? "☀ Light" : "🌙 Dark";
    btn.title = value === "light" ? "Switch to the dark theme" : "Switch to the light theme";
  }
  if (persist) {
    try {
      localStorage.setItem(THEME_STORAGE_KEY, value);
    } catch (e) {
      // Non-fatal — the theme just won't be remembered across reloads.
    }
  }
  // Charts are drawn with resolved colours, so they need a repaint on switch.
  document.dispatchEvent(new CustomEvent("relion-us-theme-changed", { detail: { theme: value } }));
}

function currentTheme() {
  return document.documentElement.getAttribute("data-theme") === "light" ? "light" : "dark";
}

(function initTheme() {
  let stored = null;
  try {
    stored = localStorage.getItem(THEME_STORAGE_KEY);
  } catch (e) { /* storage unavailable */ }
  // A remembered choice always wins. With no choice stored we keep dark, which
  // is this app's designed default, rather than following the OS.
  setTheme(stored === "light" ? "light" : "dark", { persist: false });
  document.getElementById("themeBtn").addEventListener("click", () => {
    setTheme(currentTheme() === "light" ? "dark" : "light");
  });
})();

// The server can move to another project while this page sits open (a restart
// falls back to the default one, or another page switched it): re-read it
// whenever the page is looked at again, and reload what it shows if it changed.
window.addEventListener("focus", async () => {
  try {
    const proj = await api("/api/project");
    if (proj.path !== shownProjectPath) {
      await refreshProjectLabel();
      refreshCommandCenter();
    }
  } catch (err) { /* offline: the next focus tries again */ }
});

refreshProjectLabel();
refreshCommandCenter();
refreshPipelineSync();
refreshDrafts();
