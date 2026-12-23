/* ExSticks RUN - web edition.
 *
 * Same remote control as the Android app: POST a workflow_dispatch to
 * pipeline.yml, then poll /actions/runs until the run finishes.  Everything
 * runs in this browser straight against api.github.com - no server, no
 * secrets in the page.  The pipeline itself checks the channel before it
 * touches YouTube, so nothing here can double-post.
 */
"use strict";

const API = "https://api.github.com";
const PIPELINE = "pipeline.yml";
const POLL_MS = 5000;
const MAX_POLLS = 180; // 15 minutes, same as the app

const $ = (id) => document.getElementById(id);

/* GitHub file contents are base64 of UTF-8 bytes - atob alone mangles
 * emoji and non-ASCII (every brief title has them). */
function b64decode(b64) {
  const bin = atob(String(b64).replace(/\n/g, ""));
  const bytes = Uint8Array.from(bin, (c) => c.charCodeAt(0));
  return new TextDecoder().decode(bytes);
}
function b64encode(text) {
  const bytes = new TextEncoder().encode(text);
  let bin = "";
  for (const b of bytes) bin += String.fromCharCode(b);
  return btoa(bin);
}
const repoEl = $("repo");
const tokenEl = $("token");
const runBtn = $("runBtn");
const cancelBtn = $("cancelBtn");
const statusEl = $("status");
const logEl = $("log");
const runsEl = $("runs");
const chipsEl = $("chips");

let action = localStorage.getItem("mf_action") || "all";
let workflow = localStorage.getItem("mf_workflow") || PIPELINE;
let running = false;
let pollTimer = null;
let activeRunId = null;

/* ------------------------------------------------------------- storage */
function loadPrefs() {
  repoEl.value = localStorage.getItem("mf_repo") || "exstras141-arch/mindframe-studio";
  const local = localStorage.getItem("mf_token") || "";
  const session = sessionStorage.getItem("mf_token") || "";
  // a pasted token is never asked for twice: whichever storage has it wins
  $("remember").checked = local
    ? true
    : session ? false : localStorage.getItem("mf_remember") !== "0";
  tokenEl.value = local || session;
}

function savePrefs() {
  localStorage.setItem("mf_repo", repoEl.value.trim());
  const remember = $("remember").checked;
  localStorage.setItem("mf_remember", remember ? "1" : "0");
  if (remember) {
    localStorage.setItem("mf_token", tokenEl.value.trim());
    sessionStorage.removeItem("mf_token");
  } else {
    // session only: gone when the browser/tab closes
    sessionStorage.setItem("mf_token", tokenEl.value.trim());
    localStorage.removeItem("mf_token");
  }
}

/** Show who the token belongs to (or that GitHub rejects it). */
async function updateWho() {
  const el = $("whoami");
  const tok = (tokenEl.value || "").trim();
  if (!tok) {
    el.hidden = true;
    el.textContent = "";
    el.classList.remove("bad");
    return;
  }
  const r = await gh("GET", "/user");
  el.hidden = false;
  if (r.status === 200 && r.data && r.data.login) {
    el.classList.remove("bad");
    el.textContent = "signed in as " + r.data.login;
  } else {
    el.classList.add("bad");
    el.textContent = "token not accepted by GitHub";
  }
}

/* --------------------------------------------------------------- chrome */
function setStatus(text, kind) {
  statusEl.textContent = text;
  statusEl.className = "status " + (kind || "idle");
}

function openSetup() {
  $("setup").hidden = false;
  $("setup").scrollIntoView({ block: "center" });
  tokenEl.focus();
}

/** "no token yet - connect" hint that opens the setup when tapped. */
function tokenHint(container, what) {
  container.innerHTML = '<div class="muted">no token on this device yet - ' +
    '<a href="#" class="connect">connect</a> to see ' + what + '</div>';
  const a = container.querySelector(".connect");
  if (a) a.addEventListener("click", (e) => { e.preventDefault(); openSetup(); });
}

/* transient feedback, bottom of the screen */
function toast(text, kind) {
  const box = $("toasts");
  if (!box) return;
  const el = document.createElement("div");
  el.className = "toast " + (kind || "");
  el.textContent = text;
  box.appendChild(el);
  setTimeout(() => {
    el.classList.add("out");
    setTimeout(() => el.remove(), 300);
  }, 3200);
}

let helpOpener = null;

function openHelp() {
  helpOpener = document.activeElement;
  $("help").hidden = false;
  $("helpClose").focus();
}

function closeHelp() {
  $("help").hidden = true;
  if (helpOpener && helpOpener.focus) helpOpener.focus();
  helpOpener = null;
}

function log(text) {
  logEl.textContent += text;
  logEl.scrollTop = logEl.scrollHeight;
  $("logTools").hidden = false;
}

function setRunning(v) {
  running = v;
  runBtn.disabled = v;
  runBtn.setAttribute("aria-busy", String(v));
  runBtn.textContent = v ? "RUNNING..." : "RUN";
  document.title = v ? "RUNNING - ExSticks RUN" : "ExSticks RUN";
  cancelBtn.hidden = !(v && activeRunId);
  pollProgress();          // pick up fresh progress the moment RUN fires
}

/* ---------------------------------------------------------------- chips */
const CHANNELS = [
  {
    id: "exsticks", label: "ExSticks",
    repo: "exstras141-arch/mindframe-studio",
    workflows: [
      { file: "pipeline.yml", label: "pipeline",
        actions: ["all", "fallback", "render", "post", "verify", "learn", "analytics"] },
      { file: "build-apk.yml", label: "build APK", actions: [] },
    ],
  },
  {
    id: "extras", label: "Extras",
    repo: "exstras141-arch/news-studio",
    workflows: [{ file: "daily.yml", label: "daily", actions: [] }],
  },
  {
    id: "exdoc", label: "ExDoc",
    repo: "exstras141-arch/exdocumentary",
    workflows: [{ file: "exdocumentary.yml", label: "daily", actions: [] }],
  },
];
let channel = localStorage.getItem("mf_channel") || "exsticks";

function channelConfig() {
  return CHANNELS.find((c) => c.id === channel) || CHANNELS[0];
}

function buildActionChips() {
  const wf = channelConfig().workflows.find((w) => w.file === workflow);
  const actions = (wf && wf.actions) || [];
  chipsEl.innerHTML = "";
  if (!actions.length) {
    action = "all";
    return;
  }
  if (!actions.includes(action)) action = actions[0];
  for (const a of actions) {
    const b = document.createElement("button");
    b.className = "chip" + (a === action ? " on" : "");
    b.textContent = a;
    b.addEventListener("click", () => {
      action = a;
      localStorage.setItem("mf_action", a);
      for (const c of chipsEl.children) c.classList.toggle("on", c.textContent === a);
    });
    chipsEl.appendChild(b);
  }
}

function applyChannel() {
  const cfg = channelConfig();
  if (cfg.repo) repoEl.value = cfg.repo;
  savePrefs();

  const wfBox = $("wfchips");
  wfBox.innerHTML = "";
  if (!cfg.workflows.some((w) => w.file === workflow)) {
    workflow = cfg.workflows.length ? cfg.workflows[0].file : PIPELINE;
  }
  for (const wf of cfg.workflows) {
    const b = document.createElement("button");
    b.className = "chip wf" + (wf.file === workflow ? " on" : "");
    b.textContent = wf.label;
    b.addEventListener("click", () => {
      workflow = wf.file;
      localStorage.setItem("mf_workflow", workflow);
      for (const c of wfBox.children) c.classList.toggle("on", c === b);
      buildActionChips();
    });
    wfBox.appendChild(b);
  }
  buildActionChips();
  refreshRuns();
}

function buildChips() {
  // deep links: index.html?channel=extras&wf=daily.yml&action=all
  const params = new URLSearchParams(location.search);
  const wantCh = params.get("channel");
  if (wantCh && CHANNELS.some((c) => c.id === wantCh && !c.disabled)) {
    channel = wantCh;
  }
  const wantWf = params.get("wf");
  if (wantWf) workflow = wantWf;
  const wanted = params.get("action");
  if (wanted) action = wanted;

  const box = $("chans");
  box.innerHTML = "";
  for (const c of CHANNELS) {
    const b = document.createElement("button");
    b.className = "seg" + (c.id === channel ? " on" : "");
    b.textContent = c.label;
    b.disabled = !!c.disabled;
    b.title = c.disabled
      ? "ExDocumentary has no remote repo yet - it runs on the PC"
      : c.repo;
    b.addEventListener("click", () => {
      if (c.disabled) return;
      channel = c.id;
      localStorage.setItem("mf_channel", c.id);
      for (const x of box.children) x.classList.toggle("on", x === b);
      applyChannel();
    });
    box.appendChild(b);
  }
  applyChannel();
}

/* ----------------------------------------------------------- github api */
function updateQuota(remaining, limit) {
  const el = $("quota");
  if (!el) return;
  el.hidden = false;
  el.textContent = "GitHub API " + Number(remaining).toLocaleString() +
    " / " + Number(limit).toLocaleString() + " left this hour";
  el.classList.toggle("low", Number(remaining) < 100);
}

async function gh(method, path, body) {
  const headers = {
    Accept: "application/vnd.github+json",
    "X-GitHub-Api-Version": "2022-11-28",
  };
  const tok = tokenEl.value.trim();
  if (tok) headers.Authorization = "Bearer " + tok;
  const init = { method, headers };
  if (body !== undefined) {
    headers["Content-Type"] = "application/json";
    init.body = JSON.stringify(body);
  }
  let res;
  try {
    res = await fetch(API + path, init);
  } catch (e) {
    return { status: 0, data: null, error: String(e) };
  }
  const rem = res.headers.get("X-RateLimit-Remaining");
  if (rem !== null) updateQuota(rem, res.headers.get("X-RateLimit-Limit"));
  if (res.status === 403 && rem === "0") {
    const reset = Number(res.headers.get("X-RateLimit-Reset") || 0) * 1000;
    const when = reset
      ? new Date(reset).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" })
      : "soon";
    toast("GitHub API limit reached - it resets at " + when, "err");
  }
  let data = null;
  const text = await res.text();
  if (text) {
    try { data = JSON.parse(text); } catch (e) { data = { raw: text.slice(0, 400) }; }
  }
  return { status: res.status, data };
}

/* ------------------------------------------------------------------ run */
async function startRun() {
  if (running) return;
  const repo = repoEl.value.trim();
  const token = tokenEl.value.trim();

  if (!repo.includes("/") || repo.includes(" ")) {
    setStatus("Set the repository first, e.g. exstras141-arch/mindframe-studio", "err");
    return;
  }
  if (!token) {
    setStatus("Paste a GitHub token first (repo + workflow scope)", "err");
    $("setup").hidden = false;
    tokenEl.focus();
    return;
  }
  savePrefs();

  activeRunId = null;
  setRunning(true);
  logEl.textContent = "";
  setStatus("dispatching action=" + action + " ...", "busy");
  log("POST .../actions/workflows/" + workflow + "/dispatches  {" + action + "}\n");

  const since = Date.now() - 60000;
  const body = (() => {
    const wf = channelConfig().workflows.find((w) => w.file === workflow) || {};
    return (wf.actions || []).length
      ? { ref: "main", inputs: { action: action } }
      : { ref: "main" };
  })();

  const r = await gh("POST", "/repos/" + repo + "/actions/workflows/" + workflow + "/dispatches", body);

  if (r.status === 204) {
    setStatus("queued - waiting for a runner ...", "busy");
    log("204 accepted - the cloud is on it\n");
    await refreshRuns();
    watch(repo, since, 0);
  } else if (r.status === 404) {
    fail("404 - repository or workflow not found. Check owner/repo and that " +
         ".github/workflows/" + workflow + " is pushed.");
  } else if (r.status === 401 || r.status === 403) {
    fail(r.status + " - token rejected. Use a token with repo scope and Actions: write.");
  } else if (r.status === 0) {
    fail("network error: " + (r.error || "blocked") +
         " - check your connection (and that api.github.com is reachable).");
  } else {
    fail("HTTP " + r.status + ": " + JSON.stringify(r.data || {}).slice(0, 300));
  }
}

/** Poll the workflow run until it completes (or we time out). */
async function watch(repo, since, polls) {  if (pollTimer) clearTimeout(pollTimer);
  if (polls >= MAX_POLLS) {
    setRunning(false);
    setStatus("still running - open the run on GitHub for live logs", "busy");
    log("\ntimed out after 15 min (the render can take longer)\n");
    refreshRuns();
    return;
  }

  const g = await gh("GET", "/repos/" + repo + "/actions/runs?per_page=20");
  if (g.status !== 200) {
    log("status query HTTP " + g.status + "\n");
  } else {
    const run = findRun(g.data, since, workflow);
    if (!run) {
      setStatus("waiting for the runner to pick it up ...", "busy");
    } else {
      activeRunId = run.id;
      cancelBtn.hidden = !running;
      const openLogs = $("progLogs");
      openLogs.href = run.html_url;
      openLogs.hidden = false;
      const line = "run #" + run.run_number + " " + run.status +
        (run.conclusion ? " / " + run.conclusion : "");
      if (statusEl.textContent.indexOf(line) === -1) log(line + "\n");

      if (run.status === "completed") {
        setRunning(false);
        activeRunId = null;
        $("progLogs").hidden = true;
        if (run.conclusion === "success") {
          setStatus("DONE - the pipeline finished", "ok");
          log("\nSUCCESS\n" + run.html_url + "\n");
        } else {
          setStatus("FAILED (" + run.conclusion + ") - see the log", "err");
          log("\n" + String(run.conclusion).toUpperCase() + "\n" + run.html_url + "\n");
        }
        refreshRuns();
        return;
      }
      setStatus("running: " + run.status + " ...", "busy");
      refreshRuns();
    }
  }

  pollTimer = setTimeout(() => watch(repo, since, polls + 1), POLL_MS);
}

function findRun(data, since, wf) {
  const runs = (data && data.workflow_runs) || [];
  for (const r of runs) {
    if (r.event !== "workflow_dispatch") continue;
    // never latch onto a different workflow's run (e.g. build APK)
    if (wf && r.path && !r.path.endsWith("/" + wf) && !r.path.endsWith(wf)) continue;
    if (Date.parse(r.created_at) >= since) return r;
  }
  return null;
}

async function runAllChannels() {
  const tok = (tokenEl.value || "").trim();
  if (!tok) {
    setStatus("Paste a GitHub token first (repo + workflow scope)", "err");
    $("setup").hidden = false;
    tokenEl.focus();
    return;
  }
  const todo = CHANNELS.filter((c) => !c.disabled && c.workflows.length);
  const plan = todo.map((c) => c.label + " - " + (c.workflows[0] || {}).file
    + " @ " + c.repo).join("\n");
  const paused = ["autoState", "autoStateNews", "autoStateExdoc"].filter((id) => {
    const t = (($(id) || {}).textContent || "").toLowerCase();
    return t.includes("paus");
  }).length;
  const warn = paused
    ? "\n\nNote: " + paused + " channel automation(s) are PAUSED - a manual dispatch still runs."
    : "";
  if (!confirm("Dispatch every channel's daily workflow?\n\n" + plan + warn)) return;
  $("runAllBtn").disabled = true;
  setStatus("dispatching all channels ...", "busy");
  const results = [];
  for (const c of todo) {
    const wf = c.workflows[0].file;
    const r = await gh("POST", "/repos/" + c.repo +
      "/actions/workflows/" + wf + "/dispatches", { ref: "main" });
    results.push(c.label + ": " + (r.status === 204 ? "queued" : "HTTP " + r.status));
  }
  $("runAllBtn").disabled = false;
  setStatus("run all - " + results.join(" | "), "busy");
  toast("dispatched - " + results.join(", "), "ok");
  refreshRuns();
}

/** After a reload, adopt a run that is still going: cancel + highlight work again. */
async function resumeActiveRun() {
  const repo = repoEl.value.trim();
  if (!tokenEl.value.trim() || !repo.includes("/") || running) return;
  const r = await gh("GET", "/repos/" + repo + "/actions/runs?per_page=10");
  if (r.status !== 200 || !r.data) return;
  const run = (r.data.workflow_runs || []).find(
    (x) => x.status !== "completed" && x.event === "workflow_dispatch");
  if (!run) return;
  activeRunId = run.id;
  setRunning(true);
  log("reconnected to run #" + run.run_number + " (" + run.status + ")\n");
  watch(repo, Date.parse(run.created_at) - 1000, 0);
}

async function cancelRun() {
  const repo = repoEl.value.trim();
  if (!activeRunId) return;
  if (!confirm("Cancel this run?")) return;
  setStatus("cancelling run #" + activeRunId + " ...", "busy");
  const r = await gh("DELETE", "/repos/" + repo + "/actions/runs/" + activeRunId);
  if (r.status === 204) {
    log("cancel requested\n");
    setRunning(false);
    activeRunId = null;
    setStatus("run cancelled", "ok");
    toast("run cancelled", "ok");
  } else {
    fail("cancel failed - HTTP " + r.status);
  }
  refreshRuns();
}

function fail(msg) {
  setRunning(false);
  activeRunId = null;
  setStatus("FAILED: " + msg, "err");
  log("\n" + msg + "\n");
  toast(msg.length > 90 ? msg.slice(0, 90) + "..." : msg, "err");
}

/* ----------------------------------------------------------- run history */
const runJobs = new Map();   // run id -> jobs (cached once the run is done)
const runTiming = new Map(); // run id -> billable runner minutes
const openRunIds = new Set(); // runs expanded in the history, survives refreshes

function stepDuration(step) {
  if (!step.started_at || !step.completed_at) return "";
  const s = (Date.parse(step.completed_at) - Date.parse(step.started_at)) / 1000;
  if (!isFinite(s) || s < 0) return "";
  return s < 60 ? Math.round(s) + "s"
                : Math.floor(s / 60) + "m " + Math.round(s % 60) + "s";
}

function stepHtml(step) {
  const st = step.conclusion || step.status || "queued";
  const icon = st === "success" ? "\u2713"
    : st === "failure" ? "\u2717"
    : st === "in_progress" ? "\u25CF"
    : st === "skipped" || st === "cancelled" ? "\u2013" : "\u25CB";
  return '<div class="step ' + st + '"><span class="sicon">' + icon +
    '</span><span class="sname">' + esc(step.name) +
    '</span><span class="sdur">' + stepDuration(step) + "</span></div>";
}

async function loadRunDetail(item, run, repo) {
  const box = document.createElement("div");
  box.className = "runjobs";
  box.innerHTML = '<div class="muted">loading steps&hellip;</div>';
  item.classList.add("open");
  item.setAttribute("aria-expanded", "true");
  item.appendChild(box);

  let jobs = runJobs.get(run.id);
  if (!jobs || run.status !== "completed") {
    // a running run is re-read every refresh so its steps stay live
    const r = await gh("GET", "/repos/" + repo + "/actions/runs/" + run.id + "/jobs");
    jobs = (r.status === 200 && r.data && r.data.jobs) || [];
    if (run.status === "completed") runJobs.set(run.id, jobs);
  }
  if (!item.contains(box)) return;                 // closed while loading
  if (!jobs.length) {
    box.innerHTML = '<div class="muted">no job details yet</div>';
    return;
  }
  let bill = runTiming.get(run.id);
  if (bill === undefined) {
    // private repos bill Actions minutes - show what this run used
    bill = null;
    const tm = await gh("GET", "/repos/" + repo + "/actions/runs/" + run.id + "/timing");
    if (tm.status === 200 && tm.data) {
      const ms = Number(tm.data.ubuntu_ms || tm.data.total_ms || 0);
      if (ms > 0) bill = Math.max(1, Math.round(ms / 60000));
    }
    if (run.status === "completed") runTiming.set(run.id, bill);
  }
  if (!item.contains(box)) return;
  const head = '<div class="grow-sub">' +
    (run.display_title && run.display_title !== run.name
      ? esc(run.display_title) + " &middot; " : "") +
    "attempt " + (run.run_attempt || 1) +
    (bill ? " &middot; " + bill + " min billed" : "") + "</div>";
  box.innerHTML = head + jobs.map((job) =>
    '<div class="job"><div class="jobname">' + esc(job.name) +
    '</div>' + (job.steps || []).map(stepHtml).join("") + "</div>").join("");
}

function toggleRunDetail(item, run, repo) {
  if (openRunIds.has(run.id)) {
    openRunIds.delete(run.id);
    const open = item.querySelector(".runjobs");
    if (open) open.remove();
    item.classList.remove("open");
    item.setAttribute("aria-expanded", "false");
    return;
  }
  openRunIds.add(run.id);
  loadRunDetail(item, run, repo);
}

function relTime(iso) {
  const s = (Date.now() - Date.parse(iso)) / 1000;
  if (!isFinite(s)) return "";
  if (s < 90) return "just now";
  if (s < 3600) return Math.round(s / 60) + "m ago";
  if (s < 86400) return Math.round(s / 3600) + "h ago";
  return Math.round(s / 86400) + "d ago";
}

function duration(run) {
  if (run.status !== "completed" || !run.updated_at) return "";
  const s = (Date.parse(run.updated_at) - Date.parse(run.created_at)) / 1000;
  if (!isFinite(s) || s < 0) return "";
  return s < 60 ? Math.round(s) + "s" : Math.round(s / 60) + "m";
}

async function refreshRuns() {
  const repo = repoEl.value.trim();
  if (!repo.includes("/")) return;
  if (!tokenEl.value.trim()) {
    tokenHint(runsEl, "the run history");
    return;
  }
  runsEl.innerHTML = '<div class="skel"></div><div class="skel"></div><div class="skel"></div>';
  const r = await gh("GET", "/repos/" + repo + "/actions/runs?per_page=8&page=" + runsPage);
  if (r.status === 401 || r.status === 403) {
    runsEl.innerHTML = '<div class="runrow muted">token rejected - fix the token to see runs</div>';
    return;
  }
  if (r.status !== 200) {
    runsEl.innerHTML = '<div class="runrow muted">HTTP ' + r.status +
      ' loading runs failed - <a href="#" id="runsRetry">retry</a></div>';
    const retry = $("runsRetry");
    if (retry) retry.addEventListener("click", (ev) => { ev.preventDefault(); refreshRuns(); });
    return;
  }
  const page = (r.data && r.data.workflow_runs) || [];
  runsHasMore = page.length === 8;
  lastRuns = runsPage === 1
    ? page
    : lastRuns.concat(page.filter((x) => !lastRuns.some((y) => y.id === x.id)));
  renderRuns();
}

let lastRuns = [];
let runFilter = localStorage.getItem("mf_runfilter") || "all";
let runWf = localStorage.getItem("mf_runwf") || "all";
let runsPage = 1;
let runsHasMore = false;

function runMatches(run) {
  if (runFilter !== "all") {
    if (runFilter === "running") {
      if (run.status === "completed") return false;
    } else {
      const st = run.status === "completed" ? run.conclusion : run.status;
      if (st !== runFilter) return false;
    }
  }
  if (runWf !== "all" && run.name !== runWf) return false;
  return true;
}

function renderRuns() {
  const repo = repoEl.value.trim();
  // keep the workflow filter in step with the runs actually present
  const wfSel = $("runWf");
  const names = [...new Set(lastRuns.map((r) => r.name))].sort();
  wfSel.innerHTML = '<option value="all">all workflows</option>' +
    names.map((n) => '<option value="' + esc(n) + '">' + esc(n) + "</option>").join("");
  wfSel.value = names.includes(runWf) ? runWf : "all";
  runWf = wfSel.value;
  if (!lastRuns.length) {
    runsEl.innerHTML = '<div class="runrow muted">no runs yet - dispatch an action above and it shows here</div>';
    return;
  }
  const shown = lastRuns.filter(runMatches);
  if (!shown.length) {
    runsEl.innerHTML = '<div class="runrow muted">no ' + runFilter +
      " runs in the last " + lastRuns.length + "</div>";
    return;
  }
  runsEl.innerHTML = "";
  for (const run of shown) {
    const item = document.createElement("div");
    item.className = "runitem" + (run.id === activeRunId ? " active" : "");
    item.tabIndex = 0;
    item.setAttribute("role", "button");
    item.setAttribute("aria-expanded", "false");
    item.title = "tap for the steps of this run";
    item.addEventListener("click", (ev) => {
      if (ev.target.closest("a")) return;          // let the logs link work
      toggleRunDetail(item, run, repo);
    });
    item.addEventListener("keydown", (ev) => {
      if (ev.key === "Enter" || ev.key === " ") {
        ev.preventDefault();
        toggleRunDetail(item, run, repo);
      }
    });

    const num = document.createElement("span");
    num.className = "num";
    num.textContent = "#" + run.run_number;

    const name = document.createElement("span");
    name.className = "name";
    const durTxt = duration(run);
    name.textContent = run.name + " \u00b7 " + relTime(run.created_at) +
      (durTxt ? " \u00b7 " + durTxt : "");
    name.title = new Date(run.created_at).toLocaleString();

    const badge = document.createElement("span");
    const st = run.status === "completed" ? run.conclusion : run.status;
    badge.className = "badge " + (st || "");
    badge.textContent = st || run.status;

    const link = document.createElement("a");
    link.href = run.html_url;
    link.target = "_blank";
    link.rel = "noopener";
    link.textContent = "logs \u2197";

    item.append(num, name, badge, link);
    if (run.status !== "completed") {
      // stop this exact run from the list (the AGENT box has stop #N too)
      const cancel = document.createElement("button");
      cancel.className = "ghost runcancel";
      cancel.textContent = "stop";
      cancel.title = "cancel run #" + run.run_number;
      cancel.addEventListener("click", async (ev) => {
        ev.stopPropagation();
        cancel.disabled = true;
        const r = await gh("POST", "/repos/" + repo + "/actions/runs/" + run.id + "/cancel");
        if (r.status === 202) {
          cancel.textContent = "stopping";
          toast("run #" + run.run_number + " cancellation requested", "ok");
          setTimeout(refreshRuns, 4000);
        } else {
          cancel.disabled = false;
          toast("could not cancel (HTTP " + r.status + ")", "err");
        }
      });
      item.append(cancel);
    }
    runsEl.appendChild(item);
    if (openRunIds.has(run.id)) loadRunDetail(item, run, repo);
  }
  if (runsHasMore) {
    const more = document.createElement("button");
    more.className = "ghost runmore";
    more.textContent = "load older runs";
    more.addEventListener("click", async () => {
      more.disabled = true;
      runsPage += 1;
      await refreshRuns();
    });
    runsEl.appendChild(more);
  }
}

/* ----------------------------------------------------------- automation */
const AUTOMATION_RAW = "https://raw.githubusercontent.com/"
  + "exstras141-arch/exsticks-app/main/state/automation.json";
const APP_CONTENTS = "/repos/exstras141-arch/exsticks-app"
  + "/contents/state/automation.json";
let autoState = null;

function renderAutomation(d) {
  autoState = d;
  const on = d.active !== false;
  const st = $("autoState");
  st.textContent = on ? "ACTIVE" : "PAUSED";
  st.className = "autostate " + (on ? "on" : "off");
  const btn = $("autoBtn");
  btn.setAttribute("aria-pressed", String(on));
  btn.classList.toggle("on", on);
  let detail = on
    ? "runs daily: render 17:00 \u00b7 upload 21:00 \u00b7 public 23:00 IST"
    : "paused \u2014 nothing will render or post until you resume";
  if (d.updated_at) {
    detail += " \u00b7 set " + String(d.updated_at).slice(0, 16)
      .replace("T", " ");
  }
  $("autoDetail").textContent = detail;
}

async function fetchAutomation() {
  // the contents API first - it is strongly consistent, while the raw
  // CDN can serve a stale copy for ~5 minutes after a toggle
  let d = null;
  const tok = (tokenEl.value || "").trim();
  if (tok) {
    const r = await gh("GET", APP_CONTENTS);
    if (r.status === 200 && r.data && r.data.content) {
      try {
        d = JSON.parse(b64decode(r.data.content));
      } catch (e) { /* corrupt - fall through to raw */ }
    }
  }
  if (!d) {
    try {
      const r = await fetch(AUTOMATION_RAW + "?ts=" + Date.now(),
                            { cache: "no-store" });
      if (!r.ok) throw new Error("HTTP " + r.status);
      d = await r.json();
    } catch (e) {
      $("autoState").textContent = "UNKNOWN";
      $("autoState").className = "autostate";
      $("autoDetail").textContent = "cannot read the switch (" + e.message
        + ") - pipeline keeps running on its last state";
      return;
    }
  }
  renderAutomation(d);
}

async function toggleAutomation() {
  const tok = (tokenEl.value || "").trim();
  if (!tok) {
    $("setup").hidden = false;
    tokenEl.focus();
    return;
  }
  const cur = autoState ? autoState.active !== false : true;
  const next = !cur;
  const ok = confirm(next
    ? "Resume the daily automation? Renders, uploads and publishing turn back on."
    : "Pause the daily automation? Nothing will render, upload or publish until you resume.");
  if (!ok) return;
  $("autoBtn").disabled = true;
  const r0 = await gh("GET", APP_CONTENTS);
  const body = {
    message: "automation " + (next ? "on" : "off") + " (website toggle)",
    content: b64encode(JSON.stringify({
      active: next,
      updated_at: new Date().toISOString(),
      by: "website",
    }, null, 2)),
  };
  if (r0.status === 200 && r0.data && r0.data.sha) body.sha = r0.data.sha;
  const r = await gh("PUT", APP_CONTENTS, body);
  $("autoBtn").disabled = false;
  if (r.status === 200 || r.status === 201) {
    renderAutomation({ active: next,
                       updated_at: new Date().toISOString(),
                       by: "website" });
  } else if (r.status === 401 || r.status === 403) {
    setStatus("token rejected - check the scope (repo+workflow)", "err");
  } else {
    setStatus("could not save the switch: HTTP " + r.status, "err");
    fetchAutomation();
  }
}

/* ---------------------------------------------- automation: Extras 1.0 */
const AUTOMATION_NEWS_RAW = "https://raw.githubusercontent.com/"
  + "exstras141-arch/exsticks-app/main/state/automation_news.json";
const APP_CONTENTS_NEWS = "/repos/exstras141-arch/exsticks-app"
  + "/contents/state/automation_news.json";
let autoNewsState = null;

function renderAutomationNews(d) {
  autoNewsState = d;
  const on = d.active !== false;
  const st = $("autoStateNews");
  st.textContent = on ? "ACTIVE" : "PAUSED";
  st.className = "autostate " + (on ? "on" : "off");
  const btn = $("autoBtnNews");
  btn.setAttribute("aria-pressed", String(on));
  btn.classList.toggle("on", on);
  let detail = on
    ? "cloud daily: render 17:00 \u00b7 upload 21:00 \u00b7 public 23:00 IST"
    : "paused \u2014 nothing will render or post until you resume";
  if (d.updated_at) {
    detail += " \u00b7 set " + String(d.updated_at).slice(0, 16)
      .replace("T", " ");
  }
  $("autoDetailNews").textContent = detail;
}

async function fetchAutomationNews() {
  let d = null;
  const tok = (tokenEl.value || "").trim();
  if (tok) {
    const r = await gh("GET", APP_CONTENTS_NEWS);
    if (r.status === 200 && r.data && r.data.content) {
      try {
        d = JSON.parse(atob(r.data.content.replace(/\n/g, "")));
      } catch (e) { /* corrupt - fall through to raw */ }
    }
  }
  if (!d) {
    try {
      const r = await fetch(AUTOMATION_NEWS_RAW + "?ts=" + Date.now(),
                            { cache: "no-store" });
      if (!r.ok) throw new Error("HTTP " + r.status);
      d = await r.json();
    } catch (e) {
      $("autoStateNews").textContent = "UNKNOWN";
      $("autoStateNews").className = "autostate";
      $("autoDetailNews").textContent = "cannot read the switch ("
        + e.message + ") - pipeline keeps running on its last state";
      return;
    }
  }
  renderAutomationNews(d);
}

async function toggleAutomationNews() {
  const tok = (tokenEl.value || "").trim();
  if (!tok) {
    $("setup").hidden = false;
    tokenEl.focus();
    return;
  }
  const cur = autoNewsState ? autoNewsState.active !== false : true;
  const next = !cur;
  const ok = confirm(next
    ? "Resume the Extras1.0 automation? Daily rendering, uploads and publishing turn back on."
    : "Pause the Extras1.0 automation? Nothing will render, upload or publish until you resume.");
  if (!ok) return;
  $("autoBtnNews").disabled = true;
  const r0 = await gh("GET", APP_CONTENTS_NEWS);
  const body = {
    message: "extras1.0 automation " + (next ? "on" : "off") + " (website toggle)",
    content: btoa(JSON.stringify({
      active: next,
      updated_at: new Date().toISOString(),
      by: "website",
    }, null, 2)),
  };
  if (r0.status === 200 && r0.data && r0.data.sha) body.sha = r0.data.sha;
  const r = await gh("PUT", APP_CONTENTS_NEWS, body);
  $("autoBtnNews").disabled = false;
  if (r.status === 200 || r.status === 201) {
    renderAutomationNews({ active: next,
                           updated_at: new Date().toISOString(),
                           by: "website" });
  } else if (r.status === 401 || r.status === 403) {
    alert("token rejected - check the scope (repo+workflow)");
  } else {
    alert("could not save the switch: HTTP " + r.status);
    fetchAutomationNews();
  }
}

/* ------------------------------------------- automation: ExDocumentary */
const AUTOMATION_EXDOC_RAW = "https://raw.githubusercontent.com/"
  + "exstras141-arch/exsticks-app/main/state/automation_exdoc.json";
const APP_CONTENTS_EXDOC = "/repos/exstras141-arch/exsticks-app"
  + "/contents/state/automation_exdoc.json";
let autoExdocState = null;

function renderAutomationExdoc(d) {
  autoExdocState = d;
  const on = d.active !== false;
  const st = $("autoStateExdoc");
  st.textContent = on ? "ACTIVE" : "PAUSED";
  st.className = "autostate " + (on ? "on" : "off");
  const btn = $("autoBtnExdoc");
  btn.setAttribute("aria-pressed", String(on));
  btn.classList.toggle("on", on);
  let detail = on
    ? "runs daily: render 17:00 \u00b7 upload 21:00 \u00b7 public 23:00 IST"
    : "paused \u2014 nothing will render or post until you resume";
  if (d.updated_at) {
    detail += " \u00b7 set " + String(d.updated_at).slice(0, 16)
      .replace("T", " ");
  }
  $("autoDetailExdoc").textContent = detail;
}

async function fetchAutomationExdoc() {
  let d = null;
  const tok = (tokenEl.value || "").trim();
  if (tok) {
    const r = await gh("GET", APP_CONTENTS_EXDOC);
    if (r.status === 200 && r.data && r.data.content) {
      try {
        d = JSON.parse(b64decode(r.data.content));
      } catch (e) { /* corrupt - fall through to raw */ }
    }
  }
  if (!d) {
    try {
      const r = await fetch(AUTOMATION_EXDOC_RAW + "?ts=" + Date.now(),
                            { cache: "no-store" });
      if (!r.ok) throw new Error("HTTP " + r.status);
      d = await r.json();
    } catch (e) {
      $("autoStateExdoc").textContent = "UNKNOWN";
      $("autoStateExdoc").className = "autostate";
      $("autoDetailExdoc").textContent = "cannot read the switch ("
        + e.message + ") - pipeline keeps running on its last state";
      return;
    }
  }
  renderAutomationExdoc(d);
}

async function toggleAutomationExdoc() {
  const tok = (tokenEl.value || "").trim();
  if (!tok) {
    $("setup").hidden = false;
    tokenEl.focus();
    return;
  }
  const cur = autoExdocState ? autoExdocState.active !== false : true;
  const next = !cur;
  const ok = confirm(next
    ? "Resume the ExDocumentary automation? Rendering and posting turn back on."
    : "Pause the ExDocumentary automation? Nothing will render or post until you resume.");
  if (!ok) return;
  $("autoBtnExdoc").disabled = true;
  const r0 = await gh("GET", APP_CONTENTS_EXDOC);
  const body = {
    message: "exdocumentary automation " + (next ? "on" : "off") + " (website toggle)",
    content: b64encode(JSON.stringify({
      active: next,
      updated_at: new Date().toISOString(),
      by: "website",
    }, null, 2)),
  };
  if (r0.status === 200 && r0.data && r0.data.sha) body.sha = r0.data.sha;
  const r = await gh("PUT", APP_CONTENTS_EXDOC, body);
  $("autoBtnExdoc").disabled = false;
  if (r.status === 200 || r.status === 201) {
    renderAutomationExdoc({ active: next,
                            updated_at: new Date().toISOString(),
                            by: "website" });
  } else if (r.status === 401 || r.status === 403) {
    alert("token rejected - check the scope (repo+workflow)");
  } else {
    alert("could not save the switch: HTTP " + r.status);
    fetchAutomationExdoc();
  }
}

/* ------------------------------------------------------------- progress */
const PROGRESS_REPO = "exstras141-arch/exsticks-app";
let progTimer = null;

async function fetchProgress() {
  if (tokenEl.value.trim()) {
    const r = await gh("GET", "/repos/" + PROGRESS_REPO +
                             "/contents/state/progress.json");
    if (r.status === 200 && r.data && r.data.content) {
      try {
        return JSON.parse(b64decode(r.data.content));
      } catch (e) { /* corrupt - ignore */ }
    }
  }
  // no token (or API failed): the exsticks-app repo is public, so the raw
  // file works anonymously - progress keeps updating without a token
  try {
    const r = await fetch("https://raw.githubusercontent.com/" + PROGRESS_REPO
      + "/main/state/progress.json?ts=" + Date.now(), { cache: "no-store" });
    if (r.ok) return await r.json();
  } catch (e) { /* offline - ignore */ }
  return null;
}

/** Coarse fallback: completed job steps of the active cloud run. */
async function cloudStepProgress() {
  const repo = repoEl.value.trim();
  if (!repo.includes("/")) return null;
  const runs = await gh("GET", "/repos/" + repo + "/actions/runs?per_page=6");
  if (runs.status !== 200) return null;
  const run = ((runs.data && runs.data.workflow_runs) || []).find(
    (r) => r.status !== "completed" && r.event === "workflow_dispatch");
  if (!run) return null;
  const jobs = await gh("GET", "/repos/" + repo + "/actions/runs/" +
                               run.id + "/jobs");
  if (jobs.status !== 200 || !jobs.data || !jobs.data.jobs) return null;
  const steps = jobs.data.jobs[0].steps || [];
  const done = steps.filter((s) => s.status === "completed").length;
  const cur = steps.find((s) => s.status === "in_progress");
  return {
    phase: "cloud run",
    pct: steps.length ? Math.round((done / steps.length) * 100) : 0,
    detail: "run #" + run.run_number + (cur ? " - " + cur.name : ""),
    source: "actions",
    updated_at: new Date().toISOString(),
  };
}

function renderProgress(p) {
  if (!p) return;
  const age = (Date.now() - Date.parse(p.updated_at || 0)) / 1000;
  const live = age < 180;
  const pct = Math.max(0, Math.min(100, Number(p.pct) || 0));
  const when = age < 90 ? Math.max(1, Math.round(age)) + "s ago"
                        : Math.round(age / 60) + "m ago";
  const fill = $("progFill");
  // older than 30 minutes: this is history, not current work. Showing it as
  // an active 0% bar was the "stuck progress bar" bug.
  if (age > 1800) {
    $("progPhase").textContent = "idle";
    $("progPct").textContent = "";
    $("progDetail").textContent = "no active run - last: "
      + (p.phase || "?") + " (" + pct + "%) " + when;
    fill.style.width = "0%";
    fill.classList.remove("busy");
    fill.classList.add("stale");
    return;
  }
  $("progPhase").textContent = (p.phase || "?") +
    (p.source ? " - " + p.source : "");
  $("progPct").textContent = pct + "%";
  // a live run that has not reported a pct yet: keep a visible sliver so the
  // busy stripes actually animate instead of an invisible 0% bar
  fill.style.width = (live && pct === 0 ? 8 : pct) + "%";
  fill.classList.toggle("stale", !live);
  fill.classList.toggle("busy", live);
  $("progDetail").textContent = (p.detail || "") +
    (live ? " - updated " + when : " - last update " + when);
}

async function pollProgress() {
  clearTimeout(progTimer);
  let p = await fetchProgress();
  const age = p ? (Date.now() - Date.parse(p.updated_at || 0)) / 1000 : 1e9;
  if (age > 60 && running) {
    const s = await cloudStepProgress();
    if (s) p = s;
  }
  renderProgress(p);
  progTimer = setTimeout(pollProgress, document.hidden ? 60000
                        : running ? 4000 : 20000);
}

/* ---------------------------------------------------------------- growth */
const GROWTH_REPO = "exstras141-arch/growth-agent";
const GROWTH_CHANNELS = [
  ["exsticks2", "ExSticks 2.0"],
  ["extras1", "Extras 1.0"],
  ["exdoc", "ExDocumentary"],
];

function fmtCount(n) {
  n = Number(n) || 0;
  if (n >= 1e6) return (n / 1e6).toFixed(1) + "M";
  if (n >= 1e3) return (n / 1e3).toFixed(1) + "K";
  return String(n);
}

async function growthFile(path) {
  const r = await gh("GET", "/repos/" + GROWTH_REPO + "/contents/" + path);
  if (r.status !== 200 || !r.data || !r.data.content) return null;
  try {
    return JSON.parse(b64decode(r.data.content));
  } catch (e) {
    return null;
  }
}

function esc(s) {
  return String(s == null ? "" : s).replace(/[&<>"']/g, (c) => ({
    "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;",
  }[c]));
}

/** Tiny bar chart of the channel's top videos (views), newest data first. */
function viewBars(c) {
  const vids = ((c && c.videos) || []).slice(0, 6);
  if (!vids.length) return "";
  const max = Math.max(...vids.map((v) => Number(v.views) || 0), 1);
  return '<div class="vbars" aria-label="top videos by views">' + vids.map((v) => {
    const h = Math.max(4, Math.round(((Number(v.views) || 0) / max) * 100));
    return '<div class="vbar" title="' + esc(v.title) + " - "
      + fmtCount(v.views) + ' views"><i style="height:' + h + '%"></i></div>';
  }).join("") + "</div>";
}

function topVideos(c) {
  const vids = ((c && c.videos) || []).slice(0, 5);
  if (!vids.length) return "";
  return '<details class="grow-more"><summary>top videos</summary><ul>' +
    vids.map((v) => '<li><span>' + esc(v.title) + '</span><b>' +
      fmtCount(v.views) + '</b></li>').join("") + '</ul></details>';
}

function briefSources(b) {
  const read = b.read || [];
  if (!read.length) return "";
  return '<details class="grow-more"><summary>sources</summary><ul>' +
    read.map((u) => '<li><a href="' + esc(u) + '" target="_blank" rel="noopener">' +
      esc(String(u).replace(/^https?:\/\//, "").slice(0, 64)) +
      '</a></li>').join("") + '</ul></details>';
}

function growthRow(label, b, c) {
  if (!b) {
    return '<div class="grow-row"><div class="grow-head"><b>' + label +
      '</b></div><div class="grow-sub">no brief yet</div></div>';
  }
  const s = b.stats || {};
  return '<div class="grow-row">' +
    '<div class="grow-head"><b>' + label + '</b><span class="grow-sub">' +
      (b.date || "") + '</span></div>' +
    '<div class="grow-line">' + (b.focus ? b.focus + " &mdash; " : "") +
      (b.upgrade || "") + '</div>' +
    '<div class="grow-sub">median ' + fmtCount(s.median_views) + ' views &middot; ' +
      fmtCount(s.videos) + ' videos &middot; ' + fmtCount(s.total_views) +
      ' total</div>' +
    viewBars(c) +
    topVideos(c) +
    briefSources(b) +
    '</div>';
}

function renderToday(briefs, kb) {
  const box = $("today");
  const grid = $("todayGrid");
  if (!box || !grid) return;
  const dot = (id) => {
    const el = document.getElementById(id);
    const t = (el ? el.textContent : "").toLowerCase();
    return t.includes("active") ? "on" : t.includes("paus") ? "off" : "unk";
  };
  const states = [dot("autoState"), dot("autoStateNews"), dot("autoStateExdoc")];
  grid.innerHTML = GROWTH_CHANNELS.map(([key, label], i) => {
    const b = briefs[i] || {};
    const s = b.stats || {};
    return '<a class="today-item" href="#growthCard">' +
      "<b><span class=\"tdot " + states[i] + "\"></span>" + label + "</b>" +
      '<span class="tline">' + esc(b.focus || "no brief yet") + "</span>" +
      '<span class="tline dim">' + esc(b.upgrade || "") + "</span>" +
      '<span class="tsub">' + fmtCount(s.median_views) + " median &middot; " +
      fmtCount(s.videos) + " videos</span>" +
      "</a>";
  }).join("");
  box.hidden = false;
}

function cacheSet(key, value) {
  try {
    localStorage.setItem("mf_cache_" + key, JSON.stringify({ at: Date.now(), v: value }));
  } catch (e) { /* full or private mode - fine */ }
}

function cacheGet(key) {
  try {
    return JSON.parse(localStorage.getItem("mf_cache_" + key));
  } catch (e) {
    return null;
  }
}

async function refreshGrowth() {
  const box = $("growth");
  const foot = $("growthFoot");
  if (!tokenEl.value.trim()) {
    tokenHint(box, "the growth briefs");
    foot.textContent = "";
    return;
  }
  box.innerHTML = '<div class="skel"></div><div class="skel"></div><div class="skel"></div>';
  // every request at once - the panel used to wait for each in turn
  const [briefs, kb, self] = await Promise.all([
    Promise.all(GROWTH_CHANNELS.map(([key]) =>
      growthFile("briefs/" + key + "/latest.json"))),
    growthFile("knowledge/knowledge.json"),
    growthFile("state/self.json"),
  ]);
  if (!briefs.some(Boolean)) {
    const cached = cacheGet("growth");
    if (cached && cached.v) {
      // offline (or GitHub down): show the last copy we had, and say so
      const [cb, ckb, cs] = cached.v;
      renderToday(cb, ckb || {});
      box.innerHTML = GROWTH_CHANNELS.map(([k, l], i) =>
        growthRow(l, cb[i], ((ckb || {}).channels || {})[k])).join("");
      const lastSelf = cs && cs.applied && cs.applied[cs.applied.length - 1];
      foot.innerHTML = '<div class="grow-sub">offline copy from ' +
        new Date(cached.at).toLocaleString() +
        (lastSelf ? ' \u00b7 last self-improvement: ' + esc(lastSelf.id) : "") +
        "</div>";
      return;
    }
    box.innerHTML = '<div class="muted">could not load the growth briefs - ' +
      '<a href="#" id="growthRetry">retry</a></div>';
    const retry = $("growthRetry");
    if (retry) retry.addEventListener("click", (ev) => { ev.preventDefault(); refreshGrowth(); });
    return;
  }
  cacheSet("growth", [briefs, kb || {}, self]);
  renderToday(briefs, kb || {});
  box.innerHTML = GROWTH_CHANNELS.map(
    ([key, label], i) => growthRow(label, briefs[i], ((kb || {}).channels || {})[key])).join("");
  const last = self && self.applied && self.applied[self.applied.length - 1];
  foot.innerHTML =
    (last
      ? '<div class="grow-sub">agent self-improvement: [' + esc(last.point) +
        "] " + esc(last.id) + " - " + esc(last.status) + "</div>"
      : "") +
    '<div class="grow-links">' +
    '<a href="https://github.com/exstras141-arch/growth-agent/blob/main/knowledge/playbooks.md" target="_blank" rel="noopener">playbook &#8599;</a>' +
    '<a href="https://github.com/exstras141-arch/growth-agent/blob/main/STATUS.md" target="_blank" rel="noopener">status &#8599;</a>' +
    "</div>";
}

/* ----------------------------------------------------------- diagnostics */
async function _check(label, fn) {
  try {
    const detail = await fn();
    return { label, ok: true, detail };
  } catch (e) {
    return { label, ok: false, detail: String((e && e.message) || e) };
  }
}

async function runDiagnostics() {
  const box = $("diag");
  const repo = repoEl.value.trim();
  const tok = (tokenEl.value || "").trim();
  box.innerHTML = '<div class="skel"></div><div class="skel"></div><div class="skel"></div>';
  const res = [];

  res.push(await _check("token", async () => {
    if (!tok) throw new Error("no token pasted");
    const r = await gh("GET", "/user");
    if (r.status !== 200) throw new Error("HTTP " + r.status);
    return "signed in as " + r.data.login;
  }));
  res.push(await _check("repo", async () => {
    if (!repo.includes("/")) throw new Error("set owner/repo");
    const r = await gh("GET", "/repos/" + repo);
    if (r.status !== 200) throw new Error("HTTP " + r.status);
    return r.data.full_name + (r.data.private ? " (private)" : "");
  }));
  res.push(await _check("workflows", async () => {
    const r = await gh("GET", "/repos/" + repo + "/actions/workflows");
    if (r.status !== 200) throw new Error("HTTP " + r.status);
    return r.data.workflows.length + ": " + r.data.workflows.map((w) => w.name).join(", ");
  }));

  for (const [name, file] of [["ExSticks switch", "automation.json"],
                              ["Extras switch", "automation_news.json"],
                              ["ExDoc switch", "automation_exdoc.json"]]) {
    res.push(await _check(name, async () => {
      const r = await gh("GET", "/repos/exstras141-arch/exsticks-app/contents/state/" + file);
      if (r.status !== 200) throw new Error("HTTP " + r.status);
      const d = JSON.parse(b64decode(r.data.content));
      return d.active === false ? "PAUSED" : "ACTIVE";
    }));
  }

  res.push(await _check("vault index", async () => {
    const r = await fetch("https://raw.githubusercontent.com/exstras141-arch/"
      + "exsticks-app/main/videos.json?ts=" + Date.now(), { cache: "no-store" });
    if (!r.ok) throw new Error("HTTP " + r.status);
    const d = await r.json();
    return (Array.isArray(d) ? d.length : 0) + " videos indexed";
  }));
  res.push(await _check("growth agent", async () => {
    const r = await gh("GET", "/repos/exstras141-arch/growth-agent/contents/STATUS.md");
    if (r.status !== 200) throw new Error("HTTP " + r.status);
    return "reachable";
  }));

  // per-channel health from the nightly snapshot: freshness + log errors
  let snap = null;
  try {
    const r = await gh("GET", "/repos/exstras141-arch/growth-agent/contents/state/analytics_snapshot.json");
    if (r.status === 200 && r.data && r.data.content) {
      snap = JSON.parse(b64decode(r.data.content));
    }
  } catch (e) { /* reported below */ }
  res.push(await _check("snapshot", async () => {
    if (!snap) throw new Error("cannot read analytics_snapshot.json");
    const ageH = Math.round((Date.now() - Date.parse(snap.date)) / 3600000);
    if (!isFinite(ageH)) return "present";
    if (ageH > 30) throw new Error(ageH + "h old - is the 23:30 PC push running?");
    return ageH + "h old";
  }));
  for (const [key, label] of GROWTH_CHANNELS) {
    const entry = ((snap || {}).channels || {})[key] || {};
    res.push(await _check(label + " logs", async () => {
      const le = entry.last_error;
      if (!le) return "no recent errors";
      const tail = le.tail || [];
      const head = tail.find((l) => /Error|Exception|FAILED/.test(l))
        || tail[tail.length - 1] || "?";
      throw new Error(le.at + " " + le.file + ": " + head.slice(0, 70));
    }));
  }

  box.innerHTML = res.map((r) =>
    '<div class="diag-row ' + (r.ok ? "ok" : "bad") + '">' +
    '<span class="dicon">' + (r.ok ? "\u2713" : "\u2717") + "</span>" +
    "<b>" + esc(r.label) + "</b>" +
    '<span class="ddetail">' + esc(r.detail) + "</span></div>").join("");
}

/* ------------------------------------------------------------------ init */
const PRODUCTION_RAW = "https://raw.githubusercontent.com/"
  + "exstras141-arch/exsticks-app/main/state/production_status.json";

// the daily slots (IST) - shown as a live countdown so the phone always
// answers "what happens next, and when?"
const DAY_SLOTS = [[17 * 60, "render"], [21 * 60, "upload"],
                   [23 * 60, "public"], [23 * 60 + 5, "verify"]];

function nextSlot(nowMin) {
  let mins = nowMin;
  if (mins == null) {
    const d = new Date();
    const ist = new Date(d.getTime() + d.getTimezoneOffset() * 60000 + 330 * 60000);
    mins = ist.getHours() * 60 + ist.getMinutes();
  }
  for (const [at, name] of DAY_SLOTS) {
    if (at > mins) return { name, at, inMin: at - mins };
  }
  return { name: "render", at: DAY_SLOTS[0][0], inMin: 24 * 60 - mins + DAY_SLOTS[0][0] };
}

function renderNextSlot() {
  const el = $("nextSlot");
  if (!el) return;
  const s = nextSlot();
  const hh = String(Math.floor(s.at / 60)).padStart(2, "0");
  const mm = String(s.at % 60).padStart(2, "0");
  const h = Math.floor(s.inMin / 60);
  const m = s.inMin % 60;
  el.textContent = "next \u00b7 " + s.name + " " + hh + ":" + mm + " IST \u00b7 in "
    + (h ? h + "h " : "") + m + "m";
}

function _esc(t) {
  return String(t == null ? "" : t).replace(/[&<>"']/g, (c) => (
    { "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));
}

// 19:30 production check (GrowthProduction task): is every channel's content
// in production? Public file, so it shows without a token.
async function loadProduction() {
  const chips = $("prodChips");
  const when = $("prodWhen");
  if (!chips) return;
  try {
    const r = await fetch(PRODUCTION_RAW + "?ts=" + Date.now(), { cache: "no-store" });
    if (!r.ok) throw new Error("HTTP " + r.status);
    const d = await r.json();
    const rows = Object.entries(d.channels || {});
    chips.innerHTML = rows.map(([name, c]) => {
      const short = String(name).replace(/[12]\.0$/, "");
      const v = c.verdict || "?";
      const cls = v === "IN PRODUCTION" ? "ok" : (v === "PAUSED" ? "pause" : "bad");
      const why = (c.reasons || []).join("; ") || v;
      const label = v === "IN PRODUCTION" ? "IN" : v;
      return '<span class="pchip ' + cls + '" title="' + _esc(why) + '">'
        + _esc(short) + ": " + _esc(label) + "</span>";
    }).join("") || '<span class="muted">no channels</span>';
    when.textContent = d.checked
      ? "checked " + new Date(d.checked).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" })
      : "";
  } catch (e) {
    chips.innerHTML = '<span class="muted">status unavailable</span>';
    when.textContent = "";
  }
}

/* ------------------------------------------------------------ team board */
// live view of the agent team: the growth agent's Boss mirrors its message
// bus into the public app repo, so this shows without any token and keeps
// refreshing for as long as the page is open.
// served by GitHub Pages, not raw.githubusercontent: the raw CDN can lag
// a publish by ~5 minutes, which left the board showing a stale team
const TEAM_RAW = "https://exstras141-arch.github.io/"
  + "exsticks-app/state/team_bus.json";

// the footer types itself out like a terminal readout; a new
// string restarts the typing, an identical one is left alone
let _footTimer = null;
function typeFooter(el, want) {
  if (el.dataset.full === want) return;
  el.dataset.full = want;
  if (_footTimer) clearInterval(_footTimer);
  let n = 0;
  el.textContent = "";
  _footTimer = setInterval(() => {
    n += 1;
    el.textContent = want.slice(0, n);
    if (n >= want.length) { clearInterval(_footTimer); _footTimer = null; }
  }, 16);
}

// pointer parallax: the screen leans toward the cursor like a real
// display on a desk; springs back when the pointer leaves
function wireMonitorTilt() {
  const mon = document.querySelector(".monitor");
  const scr = document.querySelector(".monitor-screen");
  if (!mon || !scr || !window.matchMedia("(hover: hover)").matches) return;
  mon.addEventListener("pointermove", (ev) => {
    const r = mon.getBoundingClientRect();
    const px = (ev.clientX - r.left) / r.width - 0.5;
    const py = (ev.clientY - r.top) / r.height - 0.5;
    scr.style.transform = "rotateX(" + (-py * 3.2).toFixed(2)
      + "deg) rotateY(" + (px * 4.2).toFixed(2) + "deg)";
    const sr = scr.getBoundingClientRect();
    scr.style.setProperty("--mx", (ev.clientX - sr.left) + "px");
    scr.style.setProperty("--my", (ev.clientY - sr.top) + "px");
    // sparkle trail: one small fading dot per move, capped
    if (Math.random() < 0.5) {
      const sp = document.createElement("span");
      sp.className = "spark";
      sp.style.left = (ev.clientX - sr.left + (Math.random() * 8 - 4)) + "px";
      sp.style.top = (ev.clientY - sr.top + (Math.random() * 8 - 4)) + "px";
      scr.appendChild(sp);
      setTimeout(() => sp.remove(), 800);
    }
  });
  const led = document.querySelector(".pwr");
  if (led) led.addEventListener("click", () => {
    mon.classList.toggle("standby");
  });
  mon.addEventListener("pointerleave", () => { scr.style.transform = ""; });
}

// the screen sleeps when the tab hides and wakes with a flash
function wireStandby() {
  const mon = document.querySelector(".monitor");
  if (!mon) return;
  document.addEventListener("visibilitychange", () => {
    if (document.hidden) {
      mon.classList.add("standby");
    } else {
      mon.classList.remove("standby", "wake");
      void mon.offsetWidth;
      mon.classList.add("wake");
      setTimeout(() => mon.classList.remove("wake"), 600);
    }
  });
}

// ages stay honest between polls: the timestamp is the truth,
// "just now" becomes "1m ago" by itself
function _tickAges() {
  const now = Date.now();
  document.querySelectorAll(".twhen[data-ts]").forEach((el) => {
    const ts = Date.parse(el.dataset.ts);
    if (isNaN(ts)) return;
    const min = (now - ts) / 60000;
    const dot = el.querySelector('.agedot');
    const ago = _ago(min);
    if (dot) {
      dot.className = 'agedot' + _ageClass(min);
      el.lastChild && (el.lastChild.textContent = ago);
    } else {
      el.textContent = ago;
    }
  });
}

// standing agents are on duty inside their window even when the last
// message is old - "idle" was misleading for a 24/7 cloud service
function _onDuty(duty) {
  if (!duty) return false;
  if (duty === "24/7") return true;
  const m = String(duty).match(/^(\d{1,2}):(\d{2})-(\d{1,2}):(\d{2})$/);
  if (!m) return false;
  const now = new Date();
  const ist = new Date(now.getTime() + now.getTimezoneOffset() * 60000
    + 330 * 60000);
  const mins = ist.getHours() * 60 + ist.getMinutes();
  const a = (+m[1]) * 60 + (+m[2]);
  const b = (+m[3]) * 60 + (+m[4]);
  return a <= b ? (mins >= a && mins < b) : (mins >= a || mins < b);
}

function _ageClass(min) {
  if (min == null) return "";
  if (min < 5) return " fresh";
  if (min < 60) return " warm";
  return "";
}

function _ago(min) {
  if (min == null) return "";
  if (min < 1) return "just now";
  if (min < 60) return Math.round(min) + "m ago";
  if (min < 48 * 60) return Math.round(min / 60) + "h ago";
  return Math.round(min / 1440) + "d ago";
}

// last text shown per role - a changed message animates word by word,
// an unchanged one stays still (no re-animation every 10s poll)
const _teamPrev = {};
// roles the user expanded - remembered across the 10s re-renders
// AND across reloads
const _expanded = (() => {
  try { return new Set(JSON.parse(localStorage.getItem("agentsOpen") || "[]")); }
  catch (e) { return new Set(); }
})();
function _saveExpanded() {
  try { localStorage.setItem("agentsOpen", JSON.stringify([..._expanded])); }
  catch (e) {}
}
function wireTeamTap() {
  const board = $("teamBoard");
  if (!board || board.dataset.tapWired) return;
  board.dataset.tapWired = "1";
  board.addEventListener("keydown", (ev) => {
    if (ev.key !== "Enter" && ev.key !== " ") return;
    const card = ev.target.closest(".teamcard[data-role]");
    if (!card) return;
    ev.preventDefault();
    card.click();
  });
  board.addEventListener("click", (ev) => {
    const card = ev.target.closest(".teamcard[data-role]");
    if (!card) return;
    const id = card.dataset.role;
    if (_expanded.has(id)) _expanded.delete(id); else _expanded.add(id);
    card.classList.toggle("expanded");
    _saveExpanded();
  });
}

// words as staggered spans: the message reads itself in, one word at a
// time, like live telemetry being written
function _animatedWords(text) {
  return String(text || "").split(/\s+/).filter(Boolean).map((w, i) =>
    '<span class="w" style="animation-delay:' + (i * 22) + 'ms">'
    + _esc(w) + "</span>").join(" ");
}

// terminal decode: a changed message resolves left to right out of
// scrambled glyphs, then settles to the real text
const _GLYPHS = "\u2593\u2592\u2591<>/#*";
function decodeText(el, final) {
  if (!el) return;
  const t0 = Date.now();
  const dur = Math.min(900, 220 + final.length * 9);
  const tick = () => {
    const p = Math.min(1, (Date.now() - t0) / dur);
    const n = Math.floor(final.length * p);
    let s = final.slice(0, n);
    for (let i = n; i < final.length; i++) {
      s += final[i] === " " ? " " : _GLYPHS[(Math.random() * _GLYPHS.length) | 0];
    }
    el.textContent = s;
    if (p < 1) setTimeout(tick, 45);
  };
  tick();
}

async function loadTeam() {
  const board = $("teamBoard");
  const foot = $("teamFoot");
  const dot = $("teamDot");
  if (!board) return;
  try {
    window._teamPolledAt = Date.now();
    const spin = $("teamSpin");
    if (spin) spin.classList.add("on");
    let r;
    try {
      r = await fetch(TEAM_RAW + "?ts=" + Date.now(), { cache: "no-store" });
    } finally {
      if (spin) spin.classList.remove("on");
    }
    if (!r.ok) throw new Error("HTTP " + r.status);
    const d = await r.json();
    const scan = $("teamScan");
    if (scan) {                       // restart the sweep
      scan.classList.remove("sweep");
      void scan.offsetWidth;
      scan.classList.add("sweep");
    }
    const roles = d.roles || [];
    board.innerHTML = roles.map((x, i) => {
      const last = x.last || {};
      const active = x.state === "active";
      const changed = last.text && _teamPrev[x.id] !== last.text;
      if (last.text) _teamPrev[x.id] = last.text;
      const msg = last.text
        ? '<div class="tmsg' + (changed ? " fresh" : "") + '"><b>'
          + _esc(last.kind || "") + "</b> "
          + '<span class="dec" data-final="' + _esc(last.text) + '">'
          + _esc(last.text) + "</span></div>"
          + '<div class="twhen" data-ts="' + _esc(last.ts || "") + '">'
          + '<span class="agedot' + _ageClass(x.age_min) + '"></span>'
          + _esc(_ago(x.age_min)) + "</div>"
        : '<div class="tmsg muted">no activity yet</div>';
      const withCaret = msg.includes('tmsg') && !msg.includes('muted')
        ? msg.replace('</div>', '<span class="caret"></span></div>')
        : msg;
      return '<div class="teamcard' + (active ? " active" : "")
        + (changed ? " knock" : "")
        + (_expanded.has(x.id) ? " expanded" : "")
        + '" data-role="' + _esc(x.id) + '"'
        + ' tabindex="0" role="button"'
        + ' style="animation-delay:' + (i * 40) + 'ms">'
        + '<div class="teamhead"><span class="tname'
        + (active ? " shine" : "") + '">' + _esc(x.name) + "</span>"
        + '<span class="lvl" title="' + (x.tasks || 0) + ' tasks done">LV '
        + (x.level || 1) + "</span>"
        + '<span class="xpbar" title="' + (x.xp || 0) + '/'
        + (x.xp_need || 10) + ' to the next level"><i style="width:'
        + Math.round(100 * (x.xp || 0) / (x.xp_need || 10)) + '%"></i></span>'
        + (changed ? '<span class="newpip">NEW</span>' : "")
        + '<span class="tstate '
        + (active ? "on" : (_onDuty(x.duty) ? "duty" : "off")) + '">'
        + (active ? "ACTIVE" : (_onDuty(x.duty) ? "ON DUTY" : "idle"))
        + "</span></div>"
        + '<div class="tjob">' + _esc(x.job || "") + "</div>"
        + withCaret + "</div>";
    }).join("") || '<div class="muted">no agents</div>';
    // resolve every changed message with the decode gesture
    board.querySelectorAll(".dec[data-final]").forEach((el) => {
      decodeText(el, el.dataset.final);
    });
    _chatRender(d.recent);
    const activeN = roles.filter((x) => x.state === "active").length;
    // bezel glow scales with the active count
    const mon = document.querySelector(".monitor");
    if (mon) mon.style.setProperty("--glowA", Math.min(1, activeN / 6).toFixed(2));
    // CRT glitch when anything changed (knock marks changed cards)
    if (board.querySelector(".teamcard.knock")) {
      const scr = document.querySelector(".monitor-screen");
      if (scr) {
        scr.classList.remove("glitch");
        void scr.offsetWidth;
        scr.classList.add("glitch");
      }
    }
    if (dot) dot.classList.toggle("on", activeN > 0);
    if (foot) {
      const want = (d.generated_at
        ? "live \u00b7 updated " + new Date(d.generated_at).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" })
          + " \u00b7 " + activeN + " active"
        : "live");
      typeFooter(foot, want);
    }
  } catch (e) {
    board.innerHTML = '<div class="muted">team bus unavailable</div>';
    if (dot) dot.classList.remove("on");
    if (foot) foot.textContent = "";
  }
}

/* ------------------------------------------------------------- team chat */
// the bus IS the chat: every agent's report is a message. The owner can
// reply - the message goes to state/chat.jsonl in the app repo, and the
// agents' next publish merges it onto the bus (team.py _merge_user_chat).
const CHAT_CONTENTS = "/repos/exstras141-arch/exsticks-app/contents/state/chat.jsonl";
const AVATAR_HUE = { boss: "#e8b64c", source: "#7fd6a8", script: "#9fb7d8",
  audio: "#e87fd6", visuals: "#7fc4d6", qc: "#d67f7f", errorfix: "#d6a97f",
  bug: "#7fd6a8", analytics: "#b79fe8", viral: "#e8d47f",
  visual_improver: "#7fd6d6", web: "#a8d67f", selfimprove: "#c9c9e8",
  user: "#3ddc84" };

let _chatFilter = "";
let _chatLast = [];
// sent from this device, not yet on the bus (the bus only learns them
// at the next publish) - kept so they never vanish mid-flight
let _outbox = [];
try { _outbox = JSON.parse(localStorage.getItem("chatOutbox") || "[]"); }
catch (e) { _outbox = []; }
function _saveOutbox() {
  try { localStorage.setItem("chatOutbox", JSON.stringify(_outbox)); }
  catch (e) {}
}
function _chatRender(recent) {
  const log = $("teamChat");
  if (!log) return;
  const all = (recent || []).filter((m) => m && m.text);
  _chatLast = all;
  const msgs = _chatFilter
    ? all.filter((m) => ((m.text || "") + " " + (m.role || ""))
        .toLowerCase().includes(_chatFilter))
    : all;
  // retire outbox rows once the bus echoes them
  const busTexts = new Set(all.map((m) => (m.text || "").trim()));
  const before = _outbox.length;
  _outbox = _outbox.filter((o) => !busTexts.has((o.text || "").trim()));
  if (_outbox.length !== before) _saveOutbox();
  for (const o of _outbox) {
    msgs.push({ ts: o.ts, role: "user", kind: "sent \u00b7 waiting for sync",
                text: o.text });
  }
  const cnt = $("chatCount");
  if (cnt) cnt.textContent = _chatFilter
    ? msgs.length + " of " + all.length : "";
  if (!msgs.length) {
    log.innerHTML = '<div class="muted">no messages yet</div>';
    return;
  }
  const nearBottom = log.scrollHeight - log.scrollTop - log.clientHeight < 60;
  let lastDay = "";
  let prev = null;
  log.innerHTML = msgs.map((m) => {
    const day = (m.ts || "").slice(0, 10);
    const sep = day !== lastDay
      ? '<div class="csep">' + _esc(day) + "</div>" : "";
    lastDay = day;
    const mine = m.role === "user";
    // same speaker again within 2 minutes: fold into the last bubble
    const grouped = prev && prev.role === m.role
      && Math.abs(Date.parse(m.ts) - Date.parse(prev.ts)) < 120000;
    prev = m;
    const name = mine ? "You" : (m.role || "?");
    const col = AVATAR_HUE[m.role] || "#8fa3c0";
    const ini = name.replace(/[^a-z]/gi, "").slice(0, 2).toUpperCase();
    const when = (m.ts || "").slice(11, 16);
    return sep + '<div class="cmsg' + (mine ? " mine" : "")
      + (grouped ? " grouped" : "") + '">'
      + '<span class="cavatar" style="background:' + col + '">' + _esc(ini) + "</span>"
      + '<div class="cbubble"><div class="chead" title="' + _esc(m.ts || "") + '"><b>' + _esc(name) + "</b> "
      + _esc(m.kind || "") + " \u00b7 " + _esc(when)
      + "</div>"
      + '<div class="ctext">' + _esc(m.text) + "</div></div></div>";
  }).join("");
  if (nearBottom) log.scrollTop = log.scrollHeight;
  const pill = $("jumpNew");
  if (pill) {
    if (nearBottom) { window._chatSeen = msgs.length; }
    const unseen = Math.max(0, msgs.length - (window._chatSeen || 0));
    pill.hidden = nearBottom;
    pill.textContent = unseen ? unseen + " new \u2193" : "latest \u2193";
    pill.onclick = () => { log.scrollTop = log.scrollHeight;
                          window._chatSeen = msgs.length;
                          pill.hidden = true; };
  }
}

async function sendChat() {
  const inp = $("chatInput");
  const tok = (tokenEl.value || "").trim();
  const text = (inp.value || "").trim();
  if (!text) return;
  if (!tok) {
    $("setup").hidden = false;
    tokenEl.focus();
    setStatus("paste the token once to send chat", "err");
    return;
  }
  $("chatSend").disabled = true;
  const r0 = await gh("GET", CHAT_CONTENTS);
  let rows = [];
  if (r0.status === 200 && r0.data && r0.data.content) {
    rows = b64decode(r0.data.content).splitlines().filter(Boolean);
  }
  rows.push(JSON.stringify({ ts: new Date().toISOString(), role: "user",
                             text }));
  const body = { message: "chat: " + text.slice(0, 60),
                 content: b64encode(rows.join("\n") + "\n") };
  if (r0.status === 200 && r0.data && r0.data.sha) body.sha = r0.data.sha;
  // optimistic: the bubble appears before the network answers
  inp.value = "";
  _chatRender([...(_chatLast || []), { ts: new Date().toISOString(),
    role: "user", kind: "sending", text }]);
  _outbox.push({ ts: new Date().toISOString(), text });
  _saveOutbox();
  const r = await gh("PUT", CHAT_CONTENTS, body);
  $("chatSend").disabled = false;
  if (r.status === 200 || r.status === 201) {
    setStatus("message sent - the agents see it at their next sync", "ok");
    _chatRender(_chatLast);
  } else if (r.status === 401 || r.status === 403) {
    setStatus("token rejected - check the scope (repo+workflow)", "err");
    _outbox = _outbox.filter((o) => o.text !== text); _saveOutbox();
    inp.value = text;               // keep the text to retry
  } else {
    setStatus("could not send: HTTP " + r.status, "err");
    _outbox = _outbox.filter((o) => o.text !== text); _saveOutbox();
    inp.value = text;
  }
}

/* --------------------------------------------------------- agent history */
function agentHistory() {
  try { return JSON.parse(localStorage.getItem("agentHist") || "[]"); }
  catch (e) { return []; }
}

function pushAgentHistory(cmd) {
  const h = agentHistory().filter((c) => c !== cmd);
  h.unshift(cmd);
  try { localStorage.setItem("agentHist", JSON.stringify(h.slice(0, 8))); }
  catch (e) { /* private mode - suggestions are a nicety */ }
  renderAgentHistory();
}

function renderAgentHistory() {
  const dl = $("agentHist");
  if (!dl) return;
  dl.innerHTML = agentHistory()
    .map((c) => '<option value="' + esc(c) + '"></option>').join("");
}

/** Cancel the active (or named) cloud run - "stop #39" from the AGENT box. */
async function cancelActiveCloudRun(text) {
  const repo = repoEl.value.trim();
  const token = tokenEl.value.trim();
  if (!repo.includes("/") || !token) {
    setStatus("token + repo needed to stop a run", "err");
    return;
  }
  const m = text.match(/#?(\d+)/);          // "stop #39" -> run 39
  const runs = await gh("GET", "/repos/" + repo + "/actions/runs?per_page=10");
  if (runs.status !== 200) { fail("cannot list runs (HTTP " + runs.status + ")"); return; }
  const active = ((runs.data && runs.data.workflow_runs) || [])
    .filter((r) => r.status !== "completed");
  const target = m ? active.find((r) => String(r.run_number) === m[1])
                   : active[active.length - 1];
  if (!target) {
    setStatus("no active run to stop" + (m ? " (#" + m[1] + ")" : ""), "idle");
    return;
  }
  const r = await gh("POST", "/repos/" + repo + "/actions/runs/" + target.id + "/cancel");
  if (r.status === 202) {
    setStatus("cancelling run #" + target.run_number +
      " - the next queued run starts automatically", "busy");
    toast("run #" + target.run_number + " cancellation requested", "ok");
    refreshRuns();
  } else {
    fail("HTTP " + r.status + " - could not cancel run #" + target.run_number);
  }
}

/** Send the AGENT box's command to the cloud pipeline (action=agent). */
async function sendAgentCommand() {
  const text = $("agentCmd").value.trim();
  if (!text) return;
  pushAgentHistory(text);
  // control words are handled here, not in the cloud
  if (/^(stop|cancel|abort|kill)\b/i.test(text)) {
    $("agentCmd").value = "";
    await cancelActiveCloudRun(text);
    return;
  }
  if (/^(continue|resume)\b/i.test(text)) {
    $("agentCmd").value = "";
    setStatus("a queued run starts automatically when the active one finishes - use 'stop #N' to end it early", "idle");
    return;
  }
  const repo = repoEl.value.trim();
  const token = tokenEl.value.trim();
  if (!repo.includes("/")) {
    setStatus("Set the repository first", "err");
    return;
  }
  if (!token) {
    setStatus("Paste a GitHub token first (repo + workflow scope)", "err");
    openSetup();
    return;
  }
  const since = Date.now() - 60000;
  setStatus("sending agent command: " + text, "busy");
  const r = await gh("POST", "/repos/" + repo + "/actions/workflows/" + workflow + "/dispatches",
                     { ref: "main", inputs: { action: "agent", command: text } });
  if (r.status === 204) {
    $("agentCmd").value = "";
    setStatus("agent command queued - the run appears below", "busy");
    // same progress machinery as RUN: the bar follows the agent run's
    // completed steps until watch() marks it done
    setRunning(true);
    await refreshRuns();
    watch(repo, since, 0);
  } else if (r.status === 404 || r.status === 422) {
    fail("HTTP " + r.status + " - this channel's workflow does not take agent commands yet");
  } else {
    fail("HTTP " + r.status + ": " + JSON.stringify(r.data || {}).slice(0, 200));
  }
}

// foldable panels: the action card shows options as buttons and the
// related information only after one is clicked (details on demand)
const PANELS = {
  wf: ["wfchips"],
  run: ["progress"],
  prod: ["prodCard", "nextSlot"],
  auto: ["autoCard", "autoCardNews", "autoCardExdoc"],
  runs: ["runsCard"],
  growth: ["growthCard"],
};

// offscreen cost control: the monitor pauses its animations when
// it leaves the viewport (IntersectionObserver -> .offscr)
function wireMonitorPerf() {
  const mon = document.querySelector(".monitor");
  if (!mon || !("IntersectionObserver" in window)) return;
  new IntersectionObserver((entries) => {
    for (const en of entries) mon.classList.toggle("offscr", !en.isIntersecting);
  }, { threshold: 0.05 }).observe(mon);
}

function wirePanelToggles() {
  const row = $("panelToggles");
  if (!row) return;
  const apply = (key, open) => {
    for (const id of PANELS[key] || []) {
      const el = $(id);
      if (el) el.classList.toggle("folded", !open);
    }
    const btn = row.querySelector('[data-panel="' + key + '"]');
    if (btn) {
      btn.classList.toggle("on", open);
      btn.setAttribute("aria-expanded", open ? "true" : "false");
    }
  };
  // remember what you opened: the picks survive a reload
  let saved = {};
  try { saved = JSON.parse(localStorage.getItem("panelOpen") || "{}"); }
  catch (e) { saved = {}; }
  const persist = () => {
    const st = {};
    row.querySelectorAll("[data-panel]").forEach((b) => {
      st[b.dataset.panel] = b.classList.contains("on");
    });
    try { localStorage.setItem("panelOpen", JSON.stringify(st)); } catch (e) {}
  };
  for (const key of Object.keys(PANELS)) apply(key, !!saved[key]);
  // a deep link like #chat or #prod opens what it names
  const hash = (location.hash || "").slice(1);
  if (hash && Object.prototype.hasOwnProperty.call(PANELS, hash)) {
    apply(hash, true);
  }
  const followHash = (h) => {
    if (h && Object.prototype.hasOwnProperty.call(PANELS, h)) apply(h, true);
    if (h === "agents" || h === "chat") {
      const target = $(h === "agents" ? "teamCard" : "chatCard");
      if (target) setTimeout(() => target.scrollIntoView({ block: "start", behavior: "smooth" }), 250);
    }
  };
  if (hash) followHash(hash);
  // the hash can change while the app is open (bookmark, back button)
  window.addEventListener("hashchange", () =>
    followHash((location.hash || "").slice(1)));
  row.addEventListener("click", (ev) => {
    const btn = ev.target.closest("[data-panel]");
    if (!btn) return;
    apply(btn.dataset.panel, !btn.classList.contains("on"));
    persist();
    history.replaceState(null, "", "#" + btn.dataset.panel);
  });
  // starting a run opens its status by itself
  const rb = $("runBtn");
  if (rb) rb.addEventListener("click", () => apply("run", true));
  const ra = $("runAllBtn");
  if (ra) ra.addEventListener("click", () => apply("run", true));
}

function wireWholeAppKeys() {
  document.addEventListener("keydown", (ev) => {
    const tag = (ev.target.tagName || "").toLowerCase();
    if (ev.key === "/" && tag !== "input" && tag !== "textarea") {
      const ci = $("chatInput");
      if (ci) { ev.preventDefault(); ci.focus(); }
    }
  });
  const cf = $("chatFilter");
  if (cf) cf.addEventListener("input", () => {
    _chatFilter = (cf.value || "").trim().toLowerCase();
    loadTeam();
  });
}

function init() {
  loadPrefs();
  buildChips();
  loadProduction();
  loadTeam();
  renderNextSlot();
  // the team board is always live: 10s refresh while the page is open,
  // and the monitor's clock ticks every second like a real display
  setInterval(() => { if (!document.hidden) loadTeam(); }, 10 * 1000);
  const _tick = () => {
    const c = $("teamClock");
    if (!c) return;
    const want = new Date().toLocaleTimeString([], { hour12: false });
    if (c.dataset.val === want) return;
    // split-flap: only changed digits flip
    const prev = c.dataset.val || "";
    c.dataset.val = want;
    c.innerHTML = want.split("").map((ch, i) =>
      '<span class="flipcell' + (prev[i] !== undefined && prev[i] !== ch ? " flip" : "") + '">' +
      (ch === " " ? "&nbsp;" : ch) + "</span>").join("");
  };
  _tick();
  setInterval(_tick, 1000);
  setInterval(_tickAges, 1000);
  wireMonitorTilt();
  wireStandby();
  wireTeamTap();
  wirePanelToggles();
  wireMonitorPerf();
  wireWholeAppKeys();
  setInterval(() => {
    const el = $("teamNext");
    if (!el || !window._teamPolledAt) return;
    const left = Math.max(0, 10 - Math.round((Date.now() - window._teamPolledAt) / 1000));
    el.textContent = left ? "refresh " + left + "s" : "refreshing\u2026";
  }, 1000);
  const _cs = $("chatSend");
  if (_cs) _cs.addEventListener("click", sendChat);
  const _cc = $("chatConnect");
  if (_cc) _cc.addEventListener("click", (ev) => {
    ev.preventDefault();
    $("setup").hidden = false; tokenEl.focus();
  });
  const _ci = $("chatInput");
  if (_ci) _ci.addEventListener("keydown", (ev) => {
    if (ev.key === "Enter") { ev.preventDefault(); sendChat(); }
  });
  setInterval(() => {
    if (!document.hidden) { loadProduction(); renderNextSlot(); }
  }, 60 * 1000);
  // the setup panel is gear-only: paste the token once, it stays on this
  // device until "forget token" - no need to see the panel again
  $("setup").hidden = true;
  $("gearBtn").addEventListener("click", () => {
    $("setup").hidden = !$("setup").hidden;
    if (!$("setup").hidden) tokenEl.focus();
  });
  $("installBtn").addEventListener("click", async () => {
    if (!installPrompt) return;
    installPrompt.prompt();
    await installPrompt.userChoice;
    installPrompt = null;
    $("installBtn").hidden = true;
  });
  $("autoBtn").addEventListener("click", toggleAutomation);
  renderAgentHistory();
  $("agentQuick").addEventListener("click", (e) => {
    const chip = e.target.closest(".qchip");
    if (!chip) return;
    $("agentCmd").value = chip.dataset.cmd || "";
    $("agentCmd").focus();
  });
  $("agentSend").addEventListener("click", sendAgentCommand);
  $("agentCmd").addEventListener("keydown", (e) => {
    if (e.key === "Enter") { e.preventDefault(); sendAgentCommand(); }
  });
  $("autoBtnNews").addEventListener("click", toggleAutomationNews);
  $("autoBtnExdoc").addEventListener("click", toggleAutomationExdoc);
  $("remember").addEventListener("change", savePrefs);
  $("tokEye").addEventListener("click", () => {
    const show = tokenEl.type === "password";
    tokenEl.type = show ? "text" : "password";
    $("tokEye").setAttribute("aria-pressed", String(show));
    tokenEl.focus();
  });
  $("onboard").hidden = !!tokenEl.value.trim();
  $("onboardBtn").addEventListener("click", openSetup);
  const syncGear = () => $("gearBtn").classList.toggle("saved", !!tokenEl.value.trim());
  syncGear();
  document.addEventListener("keydown", (e) => {
    const tag = (document.activeElement || {}).tagName || "";
    if ((e.ctrlKey || e.metaKey) && e.key === "Enter") { startRun(); return; }
    if (!$("help").hidden) {
      if (e.key === "Escape") { closeHelp(); return; }
      if (e.key === "Tab") {                    // keep focus inside the sheet
        const f = $("help").querySelectorAll("button, [href], input");
        if (!f.length) return;
        const first = f[0], last = f[f.length - 1];
        if (e.shiftKey && document.activeElement === first) {
          e.preventDefault(); last.focus();
        } else if (!e.shiftKey && document.activeElement === last) {
          e.preventDefault(); first.focus();
        }
      }
      return;
    }
    if (e.key === "?" && tag !== "INPUT" && tag !== "TEXTAREA") openHelp();
  });
  $("helpBtn").addEventListener("click", openHelp);
  $("helpClose").addEventListener("click", closeHelp);
  $("help").addEventListener("click", (e) => {
    if (e.target === $("help")) closeHelp();
  });
  $("forgetBtn").addEventListener("click", () => {
    localStorage.removeItem("mf_token");
    sessionStorage.removeItem("mf_token");
    tokenEl.value = "";
    $("gearBtn").classList.remove("saved");
    $("onboard").hidden = false;
    setStatus("token forgotten on this device", "ok");
    toast("token forgotten on this device", "ok");
    refreshRuns(); refreshGrowth();
  });
  fetchAutomation();
  setInterval(fetchAutomation, 60000);
  fetchAutomationNews();
  setInterval(fetchAutomationNews, 60000);
  fetchAutomationExdoc();
  setInterval(fetchAutomationExdoc, 60000);
  runBtn.addEventListener("click", startRun);
  $("runAllBtn").addEventListener("click", runAllChannels);
  cancelBtn.addEventListener("click", cancelRun);
  $("refreshBtn").addEventListener("click", refreshRuns);
  for (const b of $("runFilters").children) {
    b.classList.toggle("on", b.dataset.f === runFilter);
    b.setAttribute("aria-pressed", String(b.dataset.f === runFilter));
    b.addEventListener("click", () => {
      runFilter = b.dataset.f;
      localStorage.setItem("mf_runfilter", runFilter);
      for (const c of $("runFilters").children) {
        c.classList.toggle("on", c === b);
        c.setAttribute("aria-pressed", String(c === b));
      }
      renderRuns();
    });
  }
  $("runWf").addEventListener("change", () => {
    runWf = $("runWf").value;
    localStorage.setItem("mf_runwf", runWf);
    renderRuns();
  });
  $("growthRefresh").addEventListener("click", refreshGrowth);
  $("diagBtn").addEventListener("click", runDiagnostics);
  repoEl.addEventListener("change", () => { savePrefs(); refreshRuns(); });
  tokenEl.addEventListener("change", () => {
    savePrefs(); refreshRuns(); pollProgress(); refreshGrowth(); updateWho();
    $("gearBtn").classList.toggle("saved", !!tokenEl.value.trim());
    $("onboard").hidden = !!tokenEl.value.trim();
  });
  $("logClear").addEventListener("click", () => {
    logEl.textContent = "";
    $("logTools").hidden = true;
  });
  $("logCopy").addEventListener("click", async () => {
    try {
      await navigator.clipboard.writeText(logEl.textContent);
      $("logCopy").textContent = "copied";
      toast("output copied", "ok");
      setTimeout(() => { $("logCopy").textContent = "copy"; }, 1500);
    } catch (e) {
      $("logCopy").textContent = "copy failed";
      toast("could not copy - clipboard blocked", "err");
    }
  });
  const netState = () => { $("offline").hidden = navigator.onLine; };
  window.addEventListener("online", netState);
  window.addEventListener("offline", netState);
  netState();
  updateWho();
  refreshRuns();
  refreshGrowth();
  pollProgress();
  resumeActiveRun();
  // keep the history fresh while nothing is running (only on the first page -
  // a refresh must not collapse the older runs you loaded)
  setInterval(() => { if (!running && runsPage === 1) refreshRuns(); }, 60000);
}

if ("serviceWorker" in navigator) {
  window.addEventListener("load", () => {
    navigator.serviceWorker.register("sw.js").then((reg) => {
      // a new version is waiting: say it instead of silently running old code
      reg.addEventListener("updatefound", () => {
        const nw = reg.installing;
        if (!nw) return;
        nw.addEventListener("statechange", () => {
          if (nw.state === "installed" && navigator.serviceWorker.controller) {
            toast("new version ready - reopen the app to update", "ok");
          }
        });
      });
    }).catch(() => {});
  });
}

/* PWA install - the button appears only when the browser offers it */
let installPrompt = null;
window.addEventListener("beforeinstallprompt", (e) => {
  e.preventDefault();
  installPrompt = e;
  const b = $("installBtn");
  if (b) b.hidden = false;
});

/* init is wrapped so a broken component can never leave a blank page. */
try {
  init();
} catch (e) {
  console.error(e);
  const d = document.createElement("div");
  d.className = "boot-error";
  d.textContent = "The app hit an error while starting: " + e.message
    + " - reload the page.";
  document.body.prepend(d);
}
