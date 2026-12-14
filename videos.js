/* ExSticks video vault - every rendered Short + mistake flagging.
 *
 * Index : videos.json in the public exsticks-app repo (no token needed).
 * Player: release assets of the public exsticks-vault repo.
 * Flags : GitHub issues labelled `video-issue` on the studio repo (token
 *         needed only for this - the agent picks them up via issue_sync).
 */
"use strict";

const API = "https://api.github.com";
const STUDIO = "exstras141-arch/mindframe-studio";
const INDEX_REPO = "exstras141-arch/exsticks-app";

const $ = (id) => document.getElementById(id);
let entries = [];
let openFlags = [];
let current = null;

/* --------------------------------------------------------------- setup */
function loadPrefs() {
  const t = localStorage.getItem("mf_token") || "";
  $("token").value = t;
  // setup stays hidden unless there is no token yet (or gear pressed)
  $("setup").hidden = !!t;
}
function savePrefs() {
  localStorage.setItem("mf_token", $("token").value.trim());
}

function gh(method, path, body) {
  const headers = {
    Accept: "application/vnd.github+json",
    "X-GitHub-Api-Version": "2022-11-28",
  };
  const tok = ($("token").value || "").trim();
  if (tok) headers.Authorization = "Bearer " + tok;
  const init = { method, headers };
  if (body !== undefined) {
    headers["Content-Type"] = "application/json";
    init.body = JSON.stringify(body);
  }
  return fetch(API + path, init).then(async (res) => {
    let data = null;
    const text = await res.text();
    if (text) {
      try { data = JSON.parse(text); } catch (e) { data = { raw: text }; }
    }
    return { status: res.status, data };
  }).catch((e) => ({ status: 0, data: null, error: String(e) }));
}

/* ------------------------------------------------------------- gallery */
async function loadIndex() {
  const g = $("gallery");
  const r = await gh("GET", "/repos/" + INDEX_REPO + "/contents/videos.json");
  if (r.status !== 200 || !r.data || !r.data.content) {
    g.innerHTML = '<div class="muted">no vault index yet - the first '
      + "render will appear here</div>";
    return;
  }
  try {
    entries = JSON.parse(atob(r.data.content.replace(/\n/g, "")));
  } catch (e) {
    g.innerHTML = '<div class="muted">index unreadable</div>';
    return;
  }
  entries.sort((a, b) => (b.date || "").localeCompare(a.date || ""));
  renderGallery();
}

function statusBadge(e) {
  if (e.status === "published" && e.youtube) {
    return '<a class="badge success" target="_blank" rel="noopener" href="https://youtu.be/'
      + e.youtube + '">published &#8599;</a>';
  }
  if (e.status === "scheduled") return '<span class="badge in_progress">scheduled 23:00</span>';
  if (e.status === "rendered") return '<span class="badge waiting">rendered</span>';
  return '<span class="badge">' + (e.status || "rendered") + "</span>";
}

function sourceBadge(e) {
  const s = e.source === "cloud" ? "cloud" : e.source === "archive" ? "youtube" : "pc";
  return '<span class="badge src-' + (e.source || "local") + '">' + s + "</span>";
}

function renderGallery() {
  const g = $("gallery");
  if (!entries.length) {
    g.innerHTML = '<div class="muted">no renders yet</div>';
    return;
  }
  g.innerHTML = "";
  for (const e of entries) {
    const card = document.createElement("div");
    card.className = "vcard";
    const flagN = openFlags.filter((f) => f.date === e.date).length;
    card.innerHTML =
      '<div class="vthumb" data-date="' + e.date + '">'
      + (e.thumb ? '<img loading="lazy" src="' + e.thumb + '" alt="">'
                 : '<div class="vthumb-empty">&#9654;</div>')
      + (e.video ? '<span class="vplay">&#9654;</span>' : "")
      + (flagN ? '<span class="vflag">' + flagN + " &#9873;</span>" : "")
      + "</div>"
      + '<div class="vinfo">'
      + '<div class="vdate">' + e.date + " " + sourceBadge(e) + " "
      + statusBadge(e) + "</div>"
      + '<div class="vtitle">' + escapeHtml(e.title || "Short") + "</div>"
      + "</div>";
    const thumb = card.querySelector(".vthumb");
    thumb.addEventListener("click", () => openPlayer(e));
    g.appendChild(card);
  }
}

function escapeHtml(s) {
  return String(s).replace(/[&<>"']/g, (c) => ({
    "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;",
  }[c]));
}

/* -------------------------------------------------------------- player */
function openPlayer(e) {
  current = e;
  $("mTitle").textContent = e.date + " - " + (e.title || "Short");
  const v = $("mVideo");
  if (e.video) {
    v.src = e.video;
    v.hidden = false;
    $("mMeta").innerHTML = sourceBadge(e) + " " + statusBadge(e)
      + (e.size ? " <span class='muted'>" + (e.size / 1e6).toFixed(1) + " MB</span>" : "");
  } else {
    // archive entries only survive on YouTube
    v.removeAttribute("src");
    v.hidden = true;
    $("mMeta").innerHTML = statusBadge(e)
      + ' <a class="badge success" target="_blank" rel="noopener" href="https://youtu.be/'
      + (e.youtube || "") + '">watch on YouTube &#8599;</a>';
  }
  $("fTime").value = "";
  $("fNote").value = "";
  $("fMsg").textContent = "";
  $("modal").hidden = false;
}

function closePlayer() {
  const v = $("mVideo");
  v.pause();
  v.removeAttribute("src");
  v.load();
  $("modal").hidden = true;
  current = null;
}

/* ---------------------------------------------------------------- flag */
async function sendFlag() {
  if (!current) return;
  const tok = ($("token").value || "").trim();
  if (!tok) {
    $("setup").hidden = false;
    $("fMsg").textContent = "paste the GitHub token first (setup above)";
    $("token").focus();
    return;
  }
  savePrefs();
  const note = $("fNote").value.trim();
  if (!note) {
    $("fMsg").textContent = "describe the mistake first";
    return;
  }
  const cat = $("fCat").value;
  const at = $("fTime").value || "-";
  $("fSend").disabled = true;
  $("fMsg").textContent = "flagging...";

  const body = [
    "date: " + current.date,
    "at: " + at,
    "category: " + cat,
    "note: " + note,
    "source: web vault",
    "title: " + (current.title || ""),
  ].join("\n");

  const r = await gh("POST", "/repos/" + STUDIO + "/issues", {
    title: "[video " + current.date + "] " + cat + " - " + note.slice(0, 60),
    body: body,
    labels: ["video-issue"],
  });
  $("fSend").disabled = false;
  if (r.status === 201) {
    $("fMsg").textContent = "flagged - issue #" + r.data.number
      + " (picked up by the next analysis)";
    openFlags.push({ date: current.date, issue: r.data.number,
                     category: cat, note: note, title: "" });
    renderGallery();
    renderFlags();
  } else if (r.status === 401 || r.status === 403) {
    $("fMsg").textContent = "token rejected - check the scope (repo+workflow)";
  } else {
    $("fMsg").textContent = "failed: HTTP " + r.status;
  }
}

/* --------------------------------------------------------------- flags */
async function loadFlags() {
  const box = $("flags");
  const tok = ($("token").value || "").trim();
  if (!tok) {
    openFlags = [];
    box.innerHTML = '<div class="muted">paste the token to see open flags</div>';
    renderGallery();
    return;
  }
  const r = await gh("GET", "/repos/" + STUDIO
    + "/issues?state=open&labels=video-issue&per_page=50");
  if (r.status !== 200) {
    box.innerHTML = '<div class="muted">could not load flags (HTTP '
      + r.status + ")</div>";
    return;
  }
  openFlags = (r.data || []).filter((i) => !i.pull_request).map((i) => {
    const m = {};
    for (const line of (i.body || "").split("\n")) {
      const mm = line.match(/^(\w+):\s*(.*)$/);
      if (mm) m[mm[1].toLowerCase()] = mm[2].trim();
    }
    return { issue: i.number, date: m.date || "", category: m.category || "",
             note: m.note || "", title: i.title || "" };
  });
  renderFlags();
  renderGallery();
}

function renderFlags() {
  const box = $("flags");
  if (!openFlags.length) {
    box.innerHTML = '<div class="muted">no open mistakes - nice</div>';
    return;
  }
  box.innerHTML = "";
  for (const f of openFlags) {
    const row = document.createElement("div");
    row.className = "flagrow-item";
    row.innerHTML = '<span class="badge in_progress">' + escapeHtml(f.category || "?")
      + "</span><span class='fdate'>" + escapeHtml(f.date || "-")
      + "</span><span class='fnote'>" + escapeHtml(f.note || f.title)
      + "</span><a href='https://github.com/" + STUDIO + "/issues/"
      + f.issue + "' target='_blank' rel='noopener'>#" + f.issue + " &#8599;</a>";
    box.appendChild(row);
  }
}

/* ---------------------------------------------------------------- init */
function init() {
  loadPrefs();
  $("gearBtn").addEventListener("click", () => {
    $("setup").hidden = !$("setup").hidden;
    if (!$("setup").hidden) $("token").focus();
  });
  $("token").addEventListener("change", () => { savePrefs(); loadFlags(); });
  $("refreshBtn").addEventListener("click", () => { loadIndex(); loadFlags(); });
  $("mClose").addEventListener("click", closePlayer);
  $("fSend").addEventListener("click", sendFlag);
  $("modal").addEventListener("click", (ev) => {
    if (ev.target === $("modal")) closePlayer();
  });
  // stamp the current player position into the flag
  $("mVideo").addEventListener("timeupdate", () => {
    $("fTime").value = $("mVideo").currentTime.toFixed(1) + "s";
  });
  loadIndex();
  loadFlags();
}

init();
