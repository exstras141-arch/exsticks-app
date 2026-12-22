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

/** Newest file matching a prefix inside a directory (e.g. knowledge/weekly-). */
async function newestFile(dir, prefix) {
  const list = await gh("/repos/" + REPO + "/contents/" + dir);
  if (!Array.isArray(list)) return null;
  const hits = list
    .filter((f) => f.name.startsWith(prefix) && f.name.endsWith(".md"))
    .map((f) => f.name)
    .sort();
  return hits.length ? dir + "/" + hits[hits.length - 1] : null;
}

function show(id, text, emptyText) {
  const el = $(id);
  el.textContent = text || emptyText;
  el.classList.toggle("empty", !text);
}

let loading = false;

async function load() {
  if (loading) return;
  const tok = ($("token").value || "").trim();
  if (!tok) {
    for (const id of ["status", "playbook", "weekly", "digest", "self"]) {
      show(id, null, "no token on this device yet - tap \u2699 and paste it once");
    }
    return;
  }
  loading = true;
  $("refreshBtn").disabled = true;
  try {
    const [status, playbook, weeklyPath, digestPath, self] = await Promise.all([
      readFile("STATUS.md"),
      readFile("knowledge/playbooks.md"),
      newestFile("knowledge", "weekly-"),
      newestFile("journals", "digest-"),
      readFile("knowledge/self.md"),
    ]);
    show("status", status, "STATUS.md not readable");
    show("playbook", playbook, "no playbook yet");
    if (weeklyPath) {
      show("weekly", await readFile(weeklyPath), "no weekly strategy yet");
    } else {
      show("weekly", null, "no weekly strategy yet (it writes itself every Monday)");
    }
    if (digestPath) {
      show("digest", await readFile(digestPath), "no digest yet");
    } else {
      show("digest", null, "no digest yet (it writes itself at 07:00)");
    }
    show("self", self, "no self-improvement entries yet");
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
