"use strict";

const state = {
  host: null,
  recordings: [],
  statusFilter: "all",
  searchTerm: "",
  sortBy: "date-desc",
};

const els = {
  tallyDot: document.getElementById("tally-dot"),
  tallyLabel: document.getElementById("tally-label"),
  storageMeter: document.getElementById("storage-meter"),
  storageFill: document.getElementById("storage-fill"),
  storageValue: document.getElementById("storage-value"),
  nowPlaying: document.getElementById("now-playing"),
  nowPlayingValue: document.getElementById("now-playing-value"),
  recordingsList: document.getElementById("recordings-list"),
  search: document.getElementById("recordings-search"),
  filterTabs: document.querySelectorAll(".filter-tab"),
  sortSelect: document.getElementById("recordings-sort"),
  refreshBtn: document.getElementById("refresh-recordings"),
  openSettings: document.getElementById("open-settings"),
  closeSettings: document.getElementById("close-settings"),
  settingsBackdrop: document.getElementById("settings-backdrop"),
  hostInput: document.getElementById("host-input"),
  saveHostBtn: document.getElementById("save-host-btn"),
  discoverBtn: document.getElementById("discover-btn"),
  discoverStatus: document.getElementById("discover-status"),
  discoverResults: document.getElementById("discover-results"),
  toastRegion: document.getElementById("toast-region"),
};

init();

async function init() {
  bindRemote();
  bindRecordingsToolbar();
  bindSettings();

  const config = await api("/api/config");
  state.host = config.host;
  if (!state.host) {
    openSettings();
  } else {
    els.hostInput.value = state.host;
    refreshStatus();
    loadRecordings();
  }

  setInterval(refreshStatus, 8000);
}

/* ---------- API helper ---------- */

async function api(path, options) {
  const res = await fetch(path, options);
  const body = await res.json().catch(() => ({}));
  if (!res.ok) {
    throw new Error(body.error || `Request failed (${res.status})`);
  }
  return body;
}

function toast(message, isError) {
  const el = document.createElement("div");
  el.className = "toast" + (isError ? " is-error" : "");
  el.textContent = message;
  els.toastRegion.appendChild(el);
  setTimeout(() => el.remove(), 4000);
}

/* ---------- Status strip ---------- */

async function refreshStatus() {
  if (!state.host) return;
  try {
    const status = await api("/api/status");
    renderStatus(status);
  } catch (err) {
    renderStatus({ online: false });
  }
}

function renderStatus(status) {
  els.tallyDot.classList.remove("is-online", "is-offline", "is-recording");
  if (status.online) {
    els.tallyDot.classList.add("is-online");
    const model = status.system && status.system.model;
    els.tallyLabel.textContent = model ? `Connected · ${model}` : "Connected";
  } else {
    els.tallyDot.classList.add("is-offline");
    els.tallyLabel.textContent = "Box unreachable";
  }

  if (status.quota) {
    els.storageMeter.hidden = false;
    els.storageFill.style.width = `${status.quota.percentUsed}%`;
    els.storageValue.textContent = `${status.quota.percentUsed}% used`;
  } else {
    els.storageMeter.hidden = true;
  }

  if (status.activeApp) {
    els.nowPlaying.hidden = false;
    els.nowPlayingValue.textContent = status.activeApp;
  } else {
    els.nowPlaying.hidden = true;
  }

  const isRecording = state.recordings.some((r) => r.status === "RECORDING");
  if (isRecording && status.online) {
    els.tallyDot.classList.add("is-recording");
  }
}

/* ---------- Remote ---------- */

function bindRemote() {
  document.querySelectorAll(".key[data-button]").forEach((btn) => {
    btn.addEventListener("click", () => pressButton(btn.dataset.button));
  });
}

async function pressButton(button) {
  if (!state.host) return openSettings();
  try {
    await api(`/api/remote/${encodeURIComponent(button)}`, { method: "POST" });
  } catch (err) {
    toast(err.message, true);
  }
}

/* ---------- Recordings ---------- */

function bindRecordingsToolbar() {
  els.refreshBtn.addEventListener("click", loadRecordings);
  els.search.addEventListener("input", (e) => {
    state.searchTerm = e.target.value.toLowerCase();
    renderRecordings();
  });
  els.filterTabs.forEach((tab) => {
    tab.addEventListener("click", () => {
      els.filterTabs.forEach((t) => t.classList.remove("is-active"));
      tab.classList.add("is-active");
      state.statusFilter = tab.dataset.status;
      loadRecordings();
    });
  });
  els.sortSelect.addEventListener("change", (e) => {
    state.sortBy = e.target.value;
    renderRecordings();
  });
}

async function loadRecordings() {
  if (!state.host) return;
  els.recordingsList.innerHTML = `<p class="empty-state">Loading&hellip;</p>`;
  try {
    const { recordings } = await api(`/api/recordings?status=${state.statusFilter}`);
    state.recordings = recordings;
    renderRecordings();
  } catch (err) {
    els.recordingsList.innerHTML = `<p class="empty-state">${escapeHtml(err.message)}</p>`;
  }
}

function renderRecordings() {
  const term = state.searchTerm;
  const items = state.recordings.filter(
    (r) => !term || (r.title || "").toLowerCase().includes(term) || (r.channel || "").toLowerCase().includes(term)
  );
  sortRecordings(items, state.sortBy);

  if (items.length === 0) {
    els.recordingsList.innerHTML = `<p class="empty-state">Nothing here.</p>`;
    return;
  }

  els.recordingsList.innerHTML = items.map(recordingCardHtml).join("");

  els.recordingsList.querySelectorAll("[data-delete]").forEach((btn) => {
    btn.addEventListener("click", () => handleDelete(btn.dataset.delete, btn.dataset.title));
  });
}

function sortRecordings(items, sortBy) {
  const [key, dir] = sortBy.split("-");
  const sign = dir === "asc" ? 1 : -1;
  items.sort((a, b) => {
    const av = key === "size" ? a.sizeKB || 0 : a.startTime || 0;
    const bv = key === "size" ? b.sizeKB || 0 : b.startTime || 0;
    return (av - bv) * sign;
  });
}

function recordingCardHtml(r) {
  const statusClass =
    r.status === "RECORDING" ? "status-recording" : r.status === "SCHEDULED" ? "status-scheduled" : "";
  const episode = r.season && r.episode ? `S${pad(r.season)}E${pad(r.episode)}` : "";
  const when = formatWhen(r.startTime, r.endTime);
  const canDelete = r.status !== "SCHEDULED";

  return `
    <article class="recording-card">
      <div class="recording-main">
        <div class="recording-title-row">
          <span class="recording-title">${escapeHtml(r.title || "Untitled")}</span>
          ${episode ? `<span class="recording-episode">${episode}</span>` : ""}
          <span class="status-pill ${statusClass}">${escapeHtml(r.status || "")}</span>
        </div>
        <div class="recording-meta">
          <span>${escapeHtml(r.channel || "")}</span>
          <span>${when}</span>
          ${r.sizeKB ? `<span>${r.sizeEstimated ? "~" : ""}${formatSize(r.sizeKB)}</span>` : ""}
        </div>
        ${r.synopsis ? `<p class="recording-synopsis">${escapeHtml(r.synopsis)}</p>` : ""}
      </div>
      <div class="recording-actions">
        ${
          canDelete
            ? `<button class="icon-btn" data-delete="${escapeHtml(r.pvrid)}" data-title="${escapeHtml(r.title || "this recording")}">Delete</button>`
            : ""
        }
      </div>
    </article>
  `;
}

async function handleDelete(pvrid, title) {
  if (!confirm(`Delete "${title}"? This moves it to the box's recycle bin.`)) return;
  try {
    await api(`/api/recordings/${encodeURIComponent(pvrid)}/delete`, { method: "POST" });
    toast(`Deleted "${title}"`);
    loadRecordings();
  } catch (err) {
    toast(err.message, true);
  }
}

/* ---------- Settings ---------- */

function bindSettings() {
  els.openSettings.addEventListener("click", openSettings);
  els.closeSettings.addEventListener("click", closeSettings);
  els.settingsBackdrop.addEventListener("click", (e) => {
    if (e.target === els.settingsBackdrop) closeSettings();
  });
  els.saveHostBtn.addEventListener("click", saveHost);
  els.discoverBtn.addEventListener("click", runDiscover);
}

function openSettings() {
  els.settingsBackdrop.hidden = false;
}

function closeSettings() {
  els.settingsBackdrop.hidden = true;
}

async function saveHost() {
  const host = els.hostInput.value.trim();
  if (!host) return;
  try {
    await api("/api/config", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ host }),
    });
    state.host = host;
    closeSettings();
    toast(`Connected to ${host}`);
    refreshStatus();
    loadRecordings();
  } catch (err) {
    toast(err.message, true);
  }
}

async function runDiscover() {
  els.discoverStatus.textContent = "Scanning your network… this can take a minute.";
  els.discoverResults.innerHTML = "";
  els.discoverBtn.disabled = true;
  try {
    const { candidates } = await api("/api/discover", { method: "POST" });
    if (candidates.length === 0) {
      els.discoverStatus.textContent = "No Sky Q box found. Make sure it's powered on and enter the IP manually.";
    } else {
      els.discoverStatus.textContent = `Found ${candidates.length} box${candidates.length === 1 ? "" : "es"}.`;
      els.discoverResults.innerHTML = candidates
        .map((c) => `<li><button data-ip="${escapeHtml(c.ip)}">${escapeHtml(c.ip)} — ${escapeHtml(c.model)}</button></li>`)
        .join("");
      els.discoverResults.querySelectorAll("button").forEach((btn) => {
        btn.addEventListener("click", () => {
          els.hostInput.value = btn.dataset.ip;
        });
      });
    }
  } catch (err) {
    els.discoverStatus.textContent = err.message;
  } finally {
    els.discoverBtn.disabled = false;
  }
}

/* ---------- Formatting ---------- */

function pad(n) {
  return String(n).padStart(2, "0");
}

function formatWhen(start, end) {
  if (!start) return "";
  const startDate = new Date(start);
  const dateStr = startDate.toLocaleDateString(undefined, { day: "numeric", month: "short" });
  const timeStr = startDate.toLocaleTimeString(undefined, { hour: "2-digit", minute: "2-digit" });
  if (!end) return `${dateStr}, ${timeStr}`;
  const mins = Math.max(0, Math.round((end - start) / 60000));
  return `${dateStr}, ${timeStr} · ${mins} min`;
}

function formatSize(kb) {
  const gb = kb / (1024 * 1024);
  if (gb >= 1) return `${gb.toFixed(1)} GB`;
  return `${Math.round(kb / 1024)} MB`;
}

function escapeHtml(str) {
  return String(str).replace(/[&<>"']/g, (c) => ({
    "&": "&amp;",
    "<": "&lt;",
    ">": "&gt;",
    '"': "&quot;",
    "'": "&#39;",
  })[c]);
}
