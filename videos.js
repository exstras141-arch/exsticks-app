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

/* GitHub file contents are base64 of UTF-8 bytes - decode properly so
 * emoji and non-ASCII titles survive. */
function b64decode(b64) {
  const bin = atob(String(b64).replace(/\n/g, ""));
  const bytes = Uint8Array.from(bin, (c) => c.charCodeAt(0));
  return new TextDecoder().decode(bytes);
}

function toast(text, kind) {
  const box = document.getElementById("toasts");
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
const COUNTS_URL = "https://raw.githubusercontent.com/exstras141-arch/"
  + "exsticks-app/main/counts.json";
const COUNTS_MS = 60000;          // browser refreshes every minute
let entries = [];
let counts = null;                // {youtube:{id:{views,likes}}, instagram:{...}}
let countsUpdated = "";
let segment = localStorage.getItem("mf_seg") || "youtube";
let query = localStorage.getItem("mf_vquery") || "";
let statusFilter = localStorage.getItem("mf_vstatus") || "all";
let vchannel = localStorage.getItem("mf_vchannel") || "exsticks2";

/* one vault per channel: ExSticks has the media index, the others log
 * what their studio posted (their repos carry the state files). */
const CHANNELS = [
  { id: "exsticks2", label: "ExSticks", media: true },
  // Extras and ExDoc now get real media entries from the vault push;
  // until the first entry lands they fall back to their studio log
  { id: "extras1", label: "Extras", media: true,
    repo: "exstras141-arch/news-studio", file: "state/insights.json",
    kind: "videos" },
  { id: "exdoc", label: "ExDoc", media: true,
    repo: "exstras141-arch/exdocumentary", file: "state/history.json",
    kind: "history" },
];
// an entry belongs to the channel that rendered it (old entries
// predate the field and are ExSticks')
function _chanOf(e) { return e.channel || "exsticks2"; }
let sort = localStorage.getItem("mf_vsort") || "new";
let openFlags = [];
let current = null;

/* --------------------------------------------------------------- setup */
function loadPrefs() {
  const local = localStorage.getItem("mf_token") || "";
  const session = sessionStorage.getItem("mf_token") || "";
  $("token").value = local || session;
  // setup is gear-only: the token is pasted once and kept on this device
  $("setup").hidden = true;
}
function openSetup() {
  $("setup").hidden = false;
  $("setup").scrollIntoView({ block: "center" });
  $("token").focus();
}

function savePrefs() {
  // follow the RUN page's "remember token" choice instead of always keeping it
  const remember = localStorage.getItem("mf_remember") !== "0";
  if (remember) {
    localStorage.setItem("mf_token", $("token").value.trim());
  } else {
    sessionStorage.setItem("mf_token", $("token").value.trim());
  }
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
  let data = null;

  // raw.githubusercontent carries no rate limit and never403s; the
  // contents API is only a fallback (unauthenticated quota is 60/hour
  // per IP and the gallery used to blank out when it ran out).
  try {
    // the Pages copy, not raw.githubusercontent: the raw CDN can lag a
    // push by minutes and the gallery showed yesterday's index
    const r = await fetch("https://exstras141-arch.github.io/"
      + "exsticks-app/videos.json?v=" + Date.now(), { cache: "no-store" });
    if (r.ok) data = await r.json();
  } catch (e) { data = null; }

  if (!data) {
    const r = await gh("GET", "/repos/" + INDEX_REPO + "/contents/videos.json");
    if (r.status === 200 && r.data && r.data.content) {
      try {
        data = JSON.parse(b64decode(r.data.content));
      } catch (e) { data = null; }
    }
  }

  if (!Array.isArray(data)) {
    g.innerHTML = '<div class="muted">no vault index yet - the first '
      + "render will appear here</div>";
    return;
  }
  entries = data;
  entries.sort((a, b) => (b.date || "").localeCompare(a.date || ""));
  applyChannel();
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

function igBadge(e) {
  if (!e.instagram) return "";
  return '<a class="badge ig" target="_blank" rel="noopener" href="'
    + (e.ig_url || "https://www.instagram.com/reel/" + e.instagram + "/")
    + '">reel &#8599;</a>';
}

function sourceBadge(e) {
  const s = e.source === "cloud" ? "cloud" : e.source === "archive" ? "youtube" : "pc";
  return '<span class="badge src-' + (e.source || "local") + '">' + s + "</span>";
}

/* -------------------------------------------------------- live counts */
function fmt(n) {
  n = Number(n) || 0;
  if (n >= 1e6) return (n / 1e6).toFixed(n >= 1e7 ? 0 : 1) + "M";
  if (n >= 1e3) return (n / 1e3).toFixed(n >= 1e4 ? 0 : 1) + "K";
  return String(n);
}

/* Under every card: the live view count for that platform, straight from
 * counts.json (refreshed by the automation every 30 minutes). */
function viewsHtml(e) {
  const yt = e.youtube && counts && counts.youtube
    ? counts.youtube[e.youtube] : null;
  const ig = e.instagram && counts && counts.instagram
    ? counts.instagram[e.instagram] : null;
  const gone = e.youtube && counts && counts.missing
    && counts.missing.indexOf(e.youtube) >= 0;
  const out = [];
  if (yt) out.push('<span class="vw yt">&#9654; <b>' + fmt(yt.views)
    + "</b> views</span>");
  if (ig) out.push('<span class="vw ig">&#128247; <b>' + fmt(ig.views)
    + "</b> views</span>");
  if (!out.length) {
    if (gone) return '<span class="vw none">video unavailable</span>';
    return '<span class="vw none">'
      + (e.status === "published" ? "views syncing&hellip;" : "not posted yet")
      + "</span>";
  }
  return out.join("");
}

async function loadCounts() {
  let data = null;
  try {
    // raw.githubusercontent is rate-limit free; the ?v= busts its CDN cache
    const r = await fetch(COUNTS_URL + "?v=" + Date.now(),
                          { cache: "no-store" });
    if (r.ok) data = await r.json();
  } catch (e) { data = null; }
  if (!data || !data.youtube) {
    // strong fallback: the contents API (consistent, but metered)
    const r = await gh("GET", "/repos/" + INDEX_REPO + "/contents/counts.json");
    if (r.status === 200 && r.data && r.data.content) {
      try {
        data = JSON.parse(b64decode(r.data.content));
      } catch (e) { data = null; }
    }
  }
  if (!data) return;
  const fresh = data.updated || "";
  if (counts && fresh && fresh === countsUpdated) return;   // nothing new
  counts = data;
  countsUpdated = fresh;
  const when = $("countsWhen");
  if (when) {
    when.textContent = fresh
      ? "live counts - updated " + fresh.replace("T", " ").slice(0, 16) + " UTC"
        + " (auto-refresh every 30 min)"
      : "live counts";
  }
  renderGallery();
}

/* ------------------------------------------------------------ segments */
function segCount(seg) {
  return entries.filter((e) => (seg === "instagram" ? !!e.instagram : true)
  ).length;
}

function renderSegs() {
  const yt = $("segYtN"), ig = $("segIgN");
  if (yt) yt.textContent = "(" + segCount("youtube") + ")";
  if (ig) ig.textContent = "(" + segCount("instagram") + ")";
  for (const b of document.querySelectorAll(".seg")) {
    b.classList.toggle("on", b.dataset.seg === segment);
    b.setAttribute("aria-selected", b.dataset.seg === segment ? "true" : "false");
  }
}

function inSegment(e) {
  // every Short lands on YouTube; Instagram only gets the posted Reels
  return segment === "instagram" ? !!e.instagram : true;
}

function viewsOf(e) {
  const id = segment === "youtube" ? e.youtube : e.instagram;
  const c = counts && counts[segment] && counts[segment][id];
  return c ? Number(c.views) || 0 : 0;
}

/** The gallery list after the segment, the search box and the sort. */
function visibleEntries() {
  let list = entries.filter(inSegment);
  if (statusFilter !== "all") {
    list = list.filter((e) => (e.status || "rendered") === statusFilter);
  }
  const q = query.trim().toLowerCase();
  if (q) {
    list = list.filter((e) =>
      ((e.title || "") + " " + (e.date || "")).toLowerCase().includes(q));
  }
  if (sort === "old") list.sort((a, b) => (a.date || "").localeCompare(b.date || ""));
  else if (sort === "views") list.sort((a, b) => viewsOf(b) - viewsOf(a));
  else list.sort((a, b) => (b.date || "").localeCompare(a.date || ""));
  return list;
}

function renderGallery() {
  const g = $("gallery");
  renderSegs();
  const shown = visibleEntries().filter((e) => _chanOf(e) === vchannel);
  if (!shown.length) {
    g.innerHTML = segment === "instagram"
      ? '<div class="muted">no Reels posted yet - the first one lands at '
        + "23:00 with the YouTube publish</div>"
      : '<div class="muted">no renders yet</div>';
    return;
  }
  g.innerHTML = "";
  for (const e of shown) {
    // one entry can carry two videos - the long (or full) one and the
    // Short. Each becomes its own card so BOTH are always visible.
    const items = [{ kind: "long", src: e.video || "", thumb: e.thumb || "" }];
    if (e.short || e.short_thumb) {
      items.push({ kind: "short", src: e.short || "",
                   thumb: e.short_thumb || "" });
    }
    for (const it of items) {
      const card = document.createElement("div");
      card.className = "vcard";
      const flagN = openFlags.filter((f) => f.date === e.date).length;
      card.innerHTML =
        '<div class="vthumb" data-date="' + e.date + '">'
        + '<span class="vkind ' + it.kind + '">'
        + (it.kind === "short" ? "SHORT" : "LONG") + "</span>"
        + (it.thumb ? '<img loading="lazy" src="' + it.thumb + '" alt="">'
                    : '<div class="vthumb-empty">&#9654;</div>')
        + (it.src ? '<span class="vplay">&#9654;</span>' : "")
        + (it.kind === "long" && flagN
           ? '<span class="vflag">' + flagN + " &#9873;</span>" : "")
        + "</div>"
        + '<div class="vinfo">'
        + '<div class="vdate">' + e.date
        + ' <span class="vkind-inline ' + it.kind + '">'
        + (it.kind === "short" ? "SHORT" : "LONG") + "</span> "
        + sourceBadge(e) + " "
        + statusBadge(e) + (it.kind === "long" ? igBadge(e) : "") + "</div>"
        + '<div class="vtitle">' + escapeHtml(e.title || "Short")
        + (it.kind === "short" ? " &middot; Short" : "") + "</div>"
        + '<div class="vviews">'
        + (it.kind === "long" ? viewsHtml(e) : "") + "</div>"
        + "</div>";
      const thumb = card.querySelector(".vthumb");
      const timg = thumb ? thumb.querySelector("img") : null;
      // the inline handlers are gone: assigned handlers below own the box
      if (thumb && it.thumb && !timg
          && !thumb.querySelector(".vthumb-empty")) {
        const ph0 = document.createElement("div");
        ph0.className = "vthumb-empty";
        ph0.innerHTML = "&#9654;";
        thumb.prepend(ph0);
      }
      if (timg) {
        const fallback = () => {
          if (thumb.querySelector(".vthumb-empty")) return;
          const ph = document.createElement("div");
          ph.className = "vthumb-empty";
          ph.innerHTML = "&#9654;";
          if (timg.isConnected) timg.replaceWith(ph);
          else thumb.prepend(ph);
        };
        timg.onerror = fallback;
        timg.onload = () => {
          if (timg.naturalWidth && timg.naturalWidth < 480) { fallback(); return; }
          // a landscape (long) thumb is letterboxed, never cropped -
          // the 9:16 box was cutting off most of the 16:9 frame
          if (timg.naturalHeight && timg.naturalWidth > timg.naturalHeight) {
            thumb.classList.add("land");
          }
        };
      }
      thumb.tabIndex = 0;
      thumb.setAttribute("role", "button");
      thumb.setAttribute("aria-label", "open " + (e.title || "Short"));
      const open = () => openPlayer(Object.assign({}, e, {
        video: it.src, thumb: it.thumb,
        title: (e.title || "Short") + (it.kind === "short" ? " - Short" : ""),
      }));
      thumb.addEventListener("click", open);
      thumb.addEventListener("keydown", (ev) => {
        if (ev.key === "Enter" || ev.key === " ") {
          ev.preventDefault();
          open();
        }
      });
      g.appendChild(card);
    }
  }
}

function escapeHtml(s) {
  return String(s).replace(/[&<>"']/g, (c) => ({
    "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;",
  }[c]));
}

function platformMeta(e) {
  const bits = [];
  const yt = e.youtube && counts && counts.youtube
    ? counts.youtube[e.youtube] : null;
  const ig = e.instagram && counts && counts.instagram
    ? counts.instagram[e.instagram] : null;
  if (yt) bits.push("YouTube: " + fmt(yt.views) + " views / "
    + fmt(yt.likes) + " likes");
  if (ig) bits.push("Instagram: " + fmt(ig.views) + " views / "
    + fmt(ig.likes) + " likes");
  if (e.instagram) {
    bits.push('<a class="badge ig" target="_blank" rel="noopener" href="'
      + (e.ig_url || "https://www.instagram.com/reel/" + e.instagram + "/")
      + '">open Reel &#8599;</a>');
  }
  return bits.length ? bits.join(" &middot; ") : "";
}

/* -------------------------------------------------------------- player */
let playerOpener = null;

function openPlayer(e) {
  playerOpener = document.activeElement;
  current = e;
  $("mTitle").textContent = e.date + " - " + (e.title || "Short");
  const v = $("mVideo");
  const live = platformMeta(e);
  if (e.video) {
    v.src = e.video;
    v.hidden = false;
    $("mMeta").innerHTML = sourceBadge(e) + " " + statusBadge(e) + " "
      + igBadge(e)
      + ' <a class="badge" download href="' + e.video + '">download mp4 &#8595;</a>'
      + (e.size ? " <span class='muted'>" + (e.size / 1e6).toFixed(1)
        + " MB</span>" : "")
      + (live ? "<br>" + live : "");
  } else {
    // archive entries only survive on YouTube
    v.removeAttribute("src");
    v.hidden = true;
    $("mMeta").innerHTML = statusBadge(e) + " " + igBadge(e)
      + ' <a class="badge success" target="_blank" rel="noopener" href="https://youtu.be/'
      + (e.youtube || "") + '">watch on YouTube &#8599;</a>'
      + (live ? "<br>" + live : "");
  }
  $("fTime").value = "";
  $("fNote").value = "";
  $("fMsg").textContent = "";
  $("modal").hidden = false;
  $("mClose").focus();
}

function closePlayer() {
  const v = $("mVideo");
  v.pause();
  v.removeAttribute("src");
  v.load();
  $("modal").hidden = true;
  if (playerOpener && playerOpener.focus) playerOpener.focus();
  playerOpener = null;
  current = null;
}

/* ---------------------------------------------------------------- flag */
async function sendFlag() {
  if (!current) return;
  const tok = ($("token").value || "").trim();
  if (!tok) {
    openSetup();
    $("fMsg").textContent = "paste the GitHub token first";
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

/* ---------------------------------------------------- channel vaults */
function buildChannels() {
  const box = $("vchans");
  box.innerHTML = "";
  for (const c of CHANNELS) {
    const b = document.createElement("button");
    b.className = "chanseg" + (c.id === vchannel ? " on" : "");
    b.dataset.id = c.id;
    b.textContent = c.label;
    b.addEventListener("click", () => {
      vchannel = c.id;
      localStorage.setItem("mf_vchannel", vchannel);
      applyChannel();
    });
    box.appendChild(b);
  }
  applyChannel();
}

function applyChannel() {
  const ch = CHANNELS.find((c) => c.id === vchannel) || CHANNELS[0];
  const hasMedia = (entries || []).some((e) => _chanOf(e) === ch.id);
  const media = !!ch.media && (hasMedia || !ch.repo);
  $("segs").hidden = !media;
  document.querySelector(".vaultbar").hidden = !media;
  $("countsWhen").hidden = !media;
  $("gallery").hidden = !media;
  $("chanlog").hidden = media;
  for (const b of $("vchans").children) {
    b.classList.toggle("on", b.dataset.id === ch.id);
  }
  if (media) {
    renderGallery();
  } else {
    loadChannelLog(ch);
  }
}

const CHANNEL_URL = {
  extras1: "https://www.youtube.com/@extras141",
  exdoc: "https://www.youtube.com/@exdocumentary141",
};

async function loadChannelLog(ch) {
  const box = $("chanlog");
  if (!($("token").value || "").trim()) {
    box.innerHTML = '<div class="muted">no token on this device yet - ' +
      '<a href="#" class="connect">connect</a> to see the ' + ch.label + ' log</div>';
    const a = box.querySelector(".connect");
    if (a) a.addEventListener("click", (ev) => { ev.preventDefault(); openSetup(); });
    return;
  }
  box.innerHTML = '<div class="skel"></div><div class="skel"></div>';
  const r = await gh("GET", "/repos/" + ch.repo + "/contents/" + ch.file);
  let data = null;
  if (r.status === 200 && r.data && r.data.content) {
    try {
      data = JSON.parse(b64decode(r.data.content));
    } catch (e) { data = null; }
  }
  if (!data) {
    box.innerHTML = '<div class="muted">could not read the ' + ch.label + " log</div>";
    return;
  }
  let rows = [];
  let summary = "";
  if (ch.kind === "videos") {
    rows = (data.videos || []).map((v) => ({ date: v.at, title: v.title,
      extra: fmt(v.views) + " views \u00b7 " + fmt(v.likes) + " likes" }));
    summary = (data.video_count || 0) + " videos \u00b7 " + fmt(data.total_views) +
      " views \u00b7 median " + fmt(data.median_views);
  } else if (Array.isArray(data)) {
    rows = data.map((h) => ({ date: h.date, title: h.title || h.id,
      extra: (h.status || "") + ((h.formats || []).length ? " \u00b7 " + h.formats.join("+") : "") }));
    summary = data.length + " ideas in the log";
  }
  rows.sort((a, b) => String(b.date || "").localeCompare(String(a.date || "")));
  const chanUrl = CHANNEL_URL[ch.id] || "";
  box.innerHTML =
    (summary ? '<div class="logsum">' + escapeHtml(summary) + '</div>' : "") +
    (rows.length
      ? rows.map((row) => '<div class="logrow"><span class="ldate">' +
          escapeHtml(row.date || "") + '</span><span class="ltitle">' +
          (chanUrl
            ? '<a target="_blank" rel="noopener" href="' + chanUrl + '/search?query=' +
              encodeURIComponent(row.title || "") + '">' + escapeHtml(row.title || "") + "</a>"
            : escapeHtml(row.title || "")) +
          '</span><span class="lbadge">' + escapeHtml(row.extra || "") +
          "</span></div>").join("")
      : '<div class="muted">nothing in the log yet</div>');
}

/* ---------------------------------------------------------------- init */
function init() {
  loadPrefs();
  $("gearBtn").addEventListener("click", () => {
    $("setup").hidden = !$("setup").hidden;
    if (!$("setup").hidden) $("token").focus();
  });
  $("helpBtn").addEventListener("click", openHelp);
  $("helpClose").addEventListener("click", closeHelp);
  $("help").addEventListener("click", (e) => {
    if (e.target === $("help")) closeHelp();
  });
  document.addEventListener("keydown", (e) => {
    const tag = (document.activeElement || {}).tagName || "";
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
    if (e.key === "?" && tag !== "INPUT" && tag !== "TEXTAREA"
        && $("modal").hidden) {
      openHelp();
    }
  });
  $("installBtn").addEventListener("click", async () => {
    if (!installPrompt) return;
    installPrompt.prompt();
    await installPrompt.userChoice;
    installPrompt = null;
    $("installBtn").hidden = true;
  });
  document.addEventListener("keydown", (e) => {
    const tag = (document.activeElement || {}).tagName || "";
    if (e.key === "/" && tag !== "INPUT" && tag !== "TEXTAREA") {
      e.preventDefault();
      $("vSearch").focus();
    }
  });
  $("token").addEventListener("change", () => { savePrefs(); loadFlags(); });
  $("vSearch").value = query;
  $("vSearch").addEventListener("input", () => {
    query = $("vSearch").value;
    localStorage.setItem("mf_vquery", query);
    renderGallery();
  });
  $("vSort").addEventListener("change", () => {
    sort = $("vSort").value;
    localStorage.setItem("mf_vsort", sort);
    renderGallery();
  });
  $("vStatus").value = statusFilter;
  $("vStatus").addEventListener("change", () => {
    statusFilter = $("vStatus").value;
    localStorage.setItem("mf_vstatus", statusFilter);
    renderGallery();
  });
  $("refreshBtn").addEventListener("click", () => { loadIndex(); loadFlags(); });
  $("mClose").addEventListener("click", closePlayer);
  document.addEventListener("keydown", (e) => {
    if ($("modal").hidden) return;
    if (e.key === "Escape") { closePlayer(); return; }
    const tag = (document.activeElement || {}).tagName || "";
    if ((e.key === "ArrowRight" || e.key === "ArrowLeft")
        && tag !== "INPUT" && tag !== "SELECT" && tag !== "TEXTAREA") {
      // step through the visible gallery without closing the player
      const list = visibleEntries();
      const i = list.indexOf(current);
      if (i >= 0 && list.length > 1) {
        const nx = list[(i + (e.key === "ArrowRight" ? 1 : -1) + list.length)
          % list.length];
        if (nx) openPlayer(nx);
      }
      return;
    }
    if (e.key !== "Tab") return;
    // trap focus inside the dialog
    const f = $("modal").querySelectorAll(
      "button, [href], input, select, textarea, video[controls]");
    if (!f.length) return;
    const first = f[0], last = f[f.length - 1];
    if (e.shiftKey && document.activeElement === first) {
      e.preventDefault(); last.focus();
    } else if (!e.shiftKey && document.activeElement === last) {
      e.preventDefault(); first.focus();
    }
  });
  $("fSend").addEventListener("click", sendFlag);
  $("modal").addEventListener("click", (ev) => {
    if (ev.target === $("modal")) closePlayer();
  });
  // stamp the current player position into the flag
  $("mVideo").addEventListener("timeupdate", () => {
    $("fTime").value = $("mVideo").currentTime.toFixed(1) + "s";
  });
  // YouTube / Instagram segments
  for (const b of document.querySelectorAll(".seg")) {
    b.addEventListener("click", () => {
      segment = b.dataset.seg;
      localStorage.setItem("mf_seg", segment);
      renderGallery();
    });
  }
  loadIndex();
  loadFlags();
  loadCounts();
  buildChannels();
  // live view counts: refresh every minute (the file itself is rewritten
  // by the automation every 30 minutes)
  setInterval(loadCounts, COUNTS_MS);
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

init();
