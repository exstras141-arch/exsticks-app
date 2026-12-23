/* ExSticks INSIGHTS - a read-only window into the growth agent's brain.
 *
 * Everything comes from the private growth-agent repo through the same
 * browser-held GitHub token the other pages use. Nothing is ever written.
 */
"use strict";

const API = "https://api.github.com";
const REPO = "exstras141-arch/growth-agent";

const $ = (id) => document.getElementById(id);

function b64decode(b64) {
  const bin = atob(String(b64).replace(/\n/g, ""));
  const bytes = Uint8Array.from(bin, (c) => c.charCodeAt(0));
  return new TextDecoder().decode(bytes);
}

async function gh(path) {
  const tok = ($("token").value || "").trim();
  const headers = { Accept: "application/vnd.github+json" };
  if (tok) headers.Authorization = "Bearer " + tok;
  try {
    const r = await fetch(API + path, { headers });
    if (!r.ok) return null;
    return await r.json();
  } catch (e) {
    return null;
  }
}

async function readFile(path) {
  const d = await gh("/repos/" + REPO + "/contents/" + path);
  if (!d || !d.content) return null;
  try {
    return b64decode(d.content);
  } catch (e) {
    return null;
  }
}

/** All files matching a prefix inside a directory, newest name first. */
async function listFiles(dir, prefix) {
  const list = await gh("/repos/" + REPO + "/contents/" + dir);
  if (!Array.isArray(list)) return [];
  return list
    .filter((f) => f.name.startsWith(prefix) && f.name.endsWith(".md"))
    .map((f) => f.name)
    .sort()
    .reverse();
}

/** Fill a <select> with a folder's files and render the first one. */
async function fillPick(id, dir, prefix, onPick) {
  const sel = $(id);
  sel.innerHTML = "";
  const names = await listFiles(dir, prefix);
  if (!names.length) {
    sel.hidden = true;
    onPick(null);
    return;
  }
  for (const n of names.slice(0, 30)) {
    const o = document.createElement("option");
    o.value = dir + "/" + n;
    o.textContent = n.slice(prefix.length, -3) || n;
    sel.appendChild(o);
  }
  sel.hidden = false;
  sel.onchange = () => onPick(sel.value);
  onPick(sel.value);
}

function show(id, text, emptyText) {
  const el = $(id);
  el.textContent = text || emptyText;
  el.classList.toggle("empty", !text);
}

function sparkline(rows, key, label) {
  const vals = rows.map((r) => Number(r[key]) || 0);
  const max = Math.max(...vals, 1);
  return '<div class="spark"><span class="spark-label">' + label +
    '</span><div class="spark-bars">' +
    vals.map((v, i) => '<i style="height:' +
      Math.max(4, Math.round((v / max) * 100)) + '%" title="' +
      rows[i].date + ": " + v + '"></i>').join("") +
    "</div><b>" + vals[vals.length - 1] + "</b></div>";
}

async function loadMetrics() {
  const raw = await readFile("state/self_metrics.jsonl");
  if (!raw) {
    $("metrics").innerHTML = '<div class="muted">no metrics yet</div>';
    return;
  }
  const rows = raw.split("\n").filter(Boolean)
    .map((l) => { try { return JSON.parse(l); } catch (e) { return null; } })
    .filter(Boolean).slice(-21);
  $("metrics").innerHTML = [
    sparkline(rows, "sources", "new sources"),
    sparkline(rows, "wins", "pattern wins"),
    sparkline(rows, "lessons", "lessons"),
    sparkline(rows, "hooks", "hooks applied"),
  ].join("");
}

function esc(t) {
  return String(t == null ? "" : t).replace(/[&<>"']/g, (c) => (
    { "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));
}

async function loadVideos() {
  const box = $("vidTable");
  const raw = await readFile("state/analytics_snapshot.json");
  if (!raw) {
    box.innerHTML = '<div class="muted">no snapshot yet</div>';
    return;
  }
  let snap = null;
  try { snap = JSON.parse(raw); } catch (e) { snap = null; }
  const ch = ((snap || {}).channels || {}).exsticks2 || {};
  const vids = (((ch.insights || {}).videos) || []).filter((v) => v && v.title);
  if (!vids.length) {
    box.innerHTML = '<div class="muted">no per-video data yet</div>';
    return;
  }
  vids.sort((a, b) => String(b.published || "").localeCompare(String(a.published || "")));
  const sum = (k) => vids.reduce((n, v) => n + (Number(v[k]) || 0), 0);
  const link = (v, inner) => v.id
    ? '<a href="https://youtu.be/' + esc(v.id) + '" target="_blank" rel="noopener">' + inner + "</a>"
    : inner;
  box.innerHTML =
    '<div class="vtotal">' + vids.length + " videos &middot; " +
    sum("views").toLocaleString() + " views &middot; " + sum("likes") +
    " likes</div>" +
    vids.slice(0, 12).map((v) => {
      const date = v.published ? new Date(v.published).toLocaleDateString() : "";
      const title = String(v.title).replace(/#\w+/g, "").trim();
      return '<div class="vrow"><span class="vdate">' + esc(date) + "</span>" +
        '<span class="vtitle" title="' + esc(v.title) + '">' +
        link(v, esc(title)) + "</span>" +
        '<span class="vnum">' + esc(v.views != null ? v.views : "-") + "</span>" +
        '<span class="vnum">' + esc(v.likes != null ? v.likes : "-") + "</span>" +
        '<span class="vnum">' + esc(v.comments != null ? v.comments : "-") + "</span></div>";
    }).join("") +
  '<div class="vrow vhead"><span></span><span>title</span><span class="vnum">views</span>' +
  '<span class="vnum">likes</span><span class="vnum">comm</span></div>';
}

async function loadSources() {  const raw = await readFile("knowledge/sources.md");
  if (!raw) {
    show("sources", null, "no sources collected yet");
    return;
  }
  const lines = raw.split("\n").filter((l) => l.trim());
  show("sources", lines.slice(-40).reverse().join("\n"));
}

let loading = false;

async function load() {
  if (loading) return;
  const tok = ($("token").value || "").trim();
  if (!tok) {
    // one banner instead of a page of identical locked notes
    const lb = $("lockedBanner");
    if (lb) lb.hidden = false;
    document.querySelectorAll("main .card").forEach((c) => {
      if (c.id !== "setup") c.classList.add("locked");
    });
    for (const id of ["status", "playbook", "weekly", "digest", "self"]) {
      show(id, null, "");
    }
    $("metrics").innerHTML = "";
    show("sources", null, "");
    return;
  }
  const lb2 = $("lockedBanner");
  if (lb2) lb2.hidden = true;
  document.querySelectorAll("main .card.locked").forEach((c) =>
    c.classList.remove("locked"));
  loading = true;
  $("refreshBtn").disabled = true;
  try {
    const [status, playbook, self] = await Promise.all([
      readFile("STATUS.md"),
      readFile("knowledge/playbooks.md"),
      readFile("knowledge/self.md"),
    ]);
    show("status", status, "STATUS.md not readable");
    show("playbook", playbook, "no playbook yet");
    show("self", self, "no self-improvement entries yet");
    await fillPick("weeklyPick", "knowledge", "weekly-", async (path) => {
      show("weekly", path ? await readFile(path) : null,
        "no weekly strategy yet (it writes itself every Monday)");
    });
    await fillPick("digestPick", "journals", "digest-", async (path) => {
      show("digest", path ? await readFile(path) : null,
        "no digest yet (it writes itself at 07:00)");
    });
    await loadMetrics();
    await loadVideos();
    await loadSources();
  } finally {
    loading = false;
    $("refreshBtn").disabled = false;
  }
}

function init() {
  const local = localStorage.getItem("mf_token") || "";
  const session = sessionStorage.getItem("mf_token") || "";
  $("token").value = local || session;
  $("setup").hidden = true;
  const ub = $("unlockBtn");
  if (ub) ub.addEventListener("click", () => {
    $("setup").hidden = false;
    $("token").focus();
    $("setup").scrollIntoView({ block: "center", behavior: "smooth" });
  });
  // one-tap copy for every read-only text block
  for (const pre of document.querySelectorAll("pre.md")) {
    const h2 = pre.closest(".card") && pre.closest(".card").querySelector("h2");
    if (!h2 || h2.querySelector("button")) continue;
    const b = document.createElement("button");
    b.className = "ghost";
    b.textContent = "copy";
    b.addEventListener("click", async () => {
      try {
        await navigator.clipboard.writeText(pre.textContent);
        b.textContent = "copied";
        setTimeout(() => { b.textContent = "copy"; }, 1500);
      } catch (e) {
        b.textContent = "blocked";
      }
    });
    h2.appendChild(b);
  }
  $("gearBtn").addEventListener("click", () => {
    $("setup").hidden = !$("setup").hidden;
    if (!$("setup").hidden) $("token").focus();
  });
  $("token").addEventListener("change", () => {
    localStorage.setItem("mf_token", $("token").value.trim());
    load();
  });
  $("refreshBtn").addEventListener("click", load);
  if ("serviceWorker" in navigator) {
    window.addEventListener("load", () => {
      navigator.serviceWorker.register("sw.js").catch(() => {});
    });
  }
  load();
}

init();
