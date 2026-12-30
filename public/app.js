"use strict";

const state = {
  host: null,
  recordings: [],
  statusFilter: "all",
  searchTerm: "",
  sortBy: "date-desc",
  selected: new Set(),
  reconcileTimer: null,
};

const els = {
  tallyDot: document.getElementById("tally-dot"),
  tallyLabel: document.getElementById("tally-label"),
  storageMeter: document.getElementById("storage-meter"),
  storageFill: document.getElementById("storage-fill"),
  storageValue: document.getElementById("storage-value"),
  watchingPanel: document.getElementById("watching-panel"),
  watchingList: document.getElementById("watching-list"),
  recordingsList: document.getElementById("recordings-list"),
  search: document.getElementById("recordings-search"),
  filterTabs: document.querySelectorAll(".filter-tab"),
  sortSelect: document.getElementById("recordings-sort"),
  refreshBtn: document.getElementById("refresh-recordings"),
  selectAllCheckbox: document.getElementById("select-all-checkbox"),
  selectAllLabel: document.getElementById("select-all-label"),
  bulkBar: document.getElementById("bulk-bar"),
  bulkCount: document.getElementById("bulk-count"),
  bulkClearBtn: document.getElementById("bulk-clear"),
  bulkDeleteBtn: document.getElementById("bulk-delete"),
  openSettings: document.getElementById("open-settings"),
  closeSettings: document.getElementById("close-settings"),
  closeSettingsIcon: document.getElementById("close-settings-icon"),
  settingsBackdrop: document.getElementById("settings-backdrop"),
  nameInput: document.getElementById("name-input"),
  otherBoxes: document.getElementById("other-boxes"),
  addBoxBtn: document.getElementById("add-box-btn"),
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
  bindKeyboardShortcuts();

  const config = await api("/api/config");
  state.host = config.host;
  fillSettings(config);
  if (!state.host) {
    openSettings();
  } else {
    refreshStatus();
    refreshWatching();
    loadRecordings();
  }

  setInterval(refreshStatus, 8000);
  setInterval(() => {
    if (!document.hidden) refreshWatching();
  }, 15000);
  document.addEventListener("visibilitychange", () => {
    if (!document.hidden) refreshWatching();
  });
}

/* ---------- API helper ---------- */

// Every request carries X-Requested-With so the server's CSRF guard can tell
// it apart from a cross-site form post.
async function api(path, options = {}) {
  const headers = { "X-Requested-With": "skyq-dashboard", ...(options.headers || {}) };
  const res = await fetch(path, { ...options, headers });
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

  const isRecording = state.recordings.some((r) => r.status === "RECORDING");
  if (isRecording && status.online) {
    els.tallyDot.classList.add("is-recording");
  }
}

/* ---------- Now watching ---------- */

const WATCHING_LABELS = {
  live: "Live TV",
  recording: "Recording",
  app: "App",
  standby: "Standby",
  offline: "Offline",
};

const WATCHING_MESSAGES = {
  standby: "In standby",
  idle: "Nothing playing",
  offline: "Box isn't responding",
  unavailable: "On, but this box doesn't share what it's playing",
};

async function refreshWatching() {
  if (!state.host) return;
  try {
    const { boxes } = await api("/api/watching");
    els.watchingList.innerHTML = boxes.map(renderWatchingCard).join("");
  } catch {
    els.watchingList.innerHTML = `<li class="empty-state">Couldn't check what's playing. Trying again shortly.</li>`;
  }
  els.watchingPanel.hidden = false;
}

function renderWatchingCard(box) {
  const quiet = WATCHING_MESSAGES[box.state];
  const channel = [box.channelNumber, box.channel].filter(Boolean).join(" ");
  const title = quiet || box.title || channel || "Title not available";
  const episode = [box.season && `S${box.season}`, box.episode && `E${box.episode}`].filter(Boolean).join(" ");
  const time = (ms) => new Date(ms).toLocaleTimeString(undefined, { hour: "2-digit", minute: "2-digit" });
  const showTimes = box.state === "live" && box.startTime && box.endTime;
  const details = [
    title === channel ? "" : channel,
    episode,
    showTimes ? `${time(box.startTime)} to ${time(box.endTime)}` : "",
  ].filter(Boolean);
  const label = [WATCHING_LABELS[box.state], box.paused && "paused"].filter(Boolean).join(", ");
  const progress = showTimes
    ? Math.min(100, Math.max(0, ((Date.now() - box.startTime) / (box.endTime - box.startTime)) * 100))
    : null;

  return `
    <li class="watching-card">
      <div class="watching-head">
        <span>${escapeHtml(box.name)}</span>
        <span class="watching-state is-${escapeHtml(box.state)}">${escapeHtml(label)}</span>
      </div>
      <p class="watching-title${quiet ? " is-quiet" : ""}">${escapeHtml(title)}</p>
      ${details.length ? `<p class="watching-detail">${escapeHtml(details.join(" · "))}</p>` : ""}
      ${progress === null ? "" : `<div class="meter-track"><div class="meter-fill" style="width:${progress.toFixed(1)}%"></div></div>`}
    </li>`;
}

/* ---------- Remote ---------- */

function bindRemote() {
  document.querySelectorAll(".key[data-button]").forEach((btn) => {
    btn.addEventListener("click", () => pressButton(btn.dataset.button));
  });
}

function flashKey(button) {
  const btn = document.querySelector(`.key[data-button="${button}"]`);
  if (!btn) return;
  btn.classList.add("is-pressed");
  setTimeout(() => btn.classList.remove("is-pressed"), 150);
}

async function pressButton(button) {
  if (!state.host) return openSettings();
  flashKey(button);
  try {
    await api(`/api/remote/${encodeURIComponent(button)}`, { method: "POST" });
  } catch (err) {
    toast(err.message, true);
  }
}

/* ---------- Keyboard shortcuts ---------- */

const KEY_SHORTCUTS = {
  ArrowUp: "up",
  ArrowDown: "down",
  ArrowLeft: "left",
  ArrowRight: "right",
  Enter: "select",
  Backspace: "backup",
  " ": "pause",
  p: "play",
  s: "stop",
  r: "record",
  f: "fastforward",
  j: "rewind",
  g: "tvguide",
  h: "home",
  "/": "search",
  i: "i",
  "+": "channelup",
  "=": "channelup",
  "-": "channeldown",
};

function isTypingTarget(el) {
  return el && (el.tagName === "INPUT" || el.tagName === "TEXTAREA" || el.tagName === "SELECT");
}

function bindKeyboardShortcuts() {
  document.addEventListener("keydown", (e) => {
    if (!els.settingsBackdrop.hidden) return; // modal has its own handler
    if (isTypingTarget(document.activeElement)) return;
    if (e.altKey || e.ctrlKey || e.metaKey) return;

    if (e.key === "Escape") {
      e.preventDefault();
      pressButton("dismiss");
      return;
    }

    if (/^[0-9]$/.test(e.key)) {
      e.preventDefault();
      pressButton(e.key);
      return;
    }

    const button = KEY_SHORTCUTS[e.key];
    if (button) {
      e.preventDefault();
      pressButton(button);
    }
  });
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
      state.selected.clear();
      loadRecordings();
    });
  });
  els.sortSelect.addEventListener("change", (e) => {
    state.sortBy = e.target.value;
    renderRecordings();
  });
  els.selectAllCheckbox.addEventListener("change", (e) => {
    const visible = visibleRecordings().filter(isSelectable);
    if (e.target.checked) {
      visible.forEach((r) => state.selected.add(r.pvrid));
    } else {
      visible.forEach((r) => state.selected.delete(r.pvrid));
    }
    renderRecordings();
  });
  els.bulkClearBtn.addEventListener("click", () => {
    state.selected.clear();
    renderRecordings();
  });
  els.bulkDeleteBtn.addEventListener("click", handleBulkDelete);
}

function visibleRecordings() {
  const term = state.searchTerm;
  const items = state.recordings.filter(
    (r) => !term || (r.title || "").toLowerCase().includes(term) || (r.channel || "").toLowerCase().includes(term)
  );
  sortRecordings(items, state.sortBy);
  return items;
}

async function loadRecordings() {
  if (!state.host) return;
  clearTimeout(state.reconcileTimer);
  els.recordingsList.innerHTML = `<p class="empty-state">Loading&hellip;</p>`;
  try {
    const { recordings } = await api(`/api/recordings?status=${state.statusFilter}`);
    state.recordings = recordings;
    const validIds = new Set(recordings.map((r) => r.pvrid));
    state.selected.forEach((id) => {
      if (!validIds.has(id)) state.selected.delete(id);
    });
    renderRecordings();
  } catch (err) {
    els.recordingsList.innerHTML = `<p class="empty-state">${escapeHtml(err.message)}</p>`;
  }
}

function scheduleReconcile() {
  clearTimeout(state.reconcileTimer);
  state.reconcileTimer = setTimeout(loadRecordings, 4000);
}

function removeRecordingsLocally(pvrids) {
  const idSet = new Set(pvrids);
  state.recordings = state.recordings.filter((r) => !idSet.has(r.pvrid));
  idSet.forEach((id) => state.selected.delete(id));
  renderRecordings();
}

function renderRecordings() {
  const items = visibleRecordings();

  if (items.length === 0) {
    els.recordingsList.innerHTML = `<p class="empty-state">Nothing here.</p>`;
  } else {
    els.recordingsList.innerHTML = items.map(recordingCardHtml).join("");

    els.recordingsList.querySelectorAll("[data-delete]").forEach((btn) => {
      btn.addEventListener("click", () => handleDelete(btn.dataset.delete, btn.dataset.title));
    });
    els.recordingsList.querySelectorAll("[data-restore]").forEach((btn) => {
      btn.addEventListener("click", () => handleRestore(btn, btn.dataset.restore, btn.dataset.title));
    });
    els.recordingsList.querySelectorAll("[data-erase]").forEach((btn) => {
      btn.addEventListener("click", () => handleErase(btn, btn.dataset.erase, btn.dataset.title));
    });
    els.recordingsList.querySelectorAll("[data-select]").forEach((cb) => {
      cb.addEventListener("change", () => {
        if (cb.checked) state.selected.add(cb.dataset.select);
        else state.selected.delete(cb.dataset.select);
        updateBulkBar();
        syncSelectAllCheckbox(items);
      });
    });
  }

  els.selectAllLabel.hidden = isRecycleBin();
  updateBulkBar();
  syncSelectAllCheckbox(items);
}

function isRecycleBin() {
  return state.statusFilter === "deleted";
}

function isSelectable(r) {
  return r.status !== "SCHEDULED" && !r.deleteTime;
}

function syncSelectAllCheckbox(items) {
  const selectable = items.filter(isSelectable);
  els.selectAllCheckbox.checked =
    selectable.length > 0 && selectable.every((r) => state.selected.has(r.pvrid));
}

function updateBulkBar() {
  const n = state.selected.size;
  els.bulkBar.hidden = n === 0;
  els.bulkCount.textContent = `${n} selected`;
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
  const inBin = Boolean(r.deleteTime);
  const canDelete = isSelectable(r);
  const title = escapeHtml(r.title || "this recording");

  return `
    <article class="recording-card">
      ${
        canDelete
          ? `<label class="recording-select">
              <input type="checkbox" data-select="${escapeHtml(r.pvrid)}" ${state.selected.has(r.pvrid) ? "checked" : ""} />
            </label>`
          : ""
      }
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
          ${inBin ? `<span class="recording-deleted">Deleted ${formatWhen(r.deleteTime)}</span>` : ""}
        </div>
        ${r.synopsis ? `<p class="recording-synopsis">${escapeHtml(r.synopsis)}</p>` : ""}
      </div>
      <div class="recording-actions">
        ${
          canDelete
            ? `<button class="icon-btn" data-delete="${escapeHtml(r.pvrid)}" data-title="${title}">Delete</button>`
            : ""
        }
        ${
          inBin
            ? `<button class="icon-btn icon-btn-restore" data-restore="${escapeHtml(r.pvrid)}" data-title="${title}">Restore</button>
               <button class="icon-btn" data-erase="${escapeHtml(r.pvrid)}" data-title="${title}">Erase now</button>`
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
    removeRecordingsLocally([pvrid]);
    scheduleReconcile();
  } catch (err) {
    toast(err.message, true);
  }
}

async function handleRestore(btn, pvrid, title) {
  btn.disabled = true;
  try {
    await api(`/api/recordings/${encodeURIComponent(pvrid)}/undelete`, { method: "POST" });
    toast(`Restored "${title}"`);
    removeRecordingsLocally([pvrid]);
    scheduleReconcile();
  } catch (err) {
    btn.disabled = false;
    toast(err.message, true);
  }
}

// Erasing is permanent, so the first click only arms the button; a second
// click within a few seconds actually erases.
async function handleErase(btn, pvrid, title) {
  if (btn.dataset.armed !== "1") {
    btn.dataset.armed = "1";
    btn.classList.add("is-armed");
    btn.textContent = "Confirm erase";
    btn.setAttribute("aria-label", `Click again to permanently erase "${title}"`);
    btn.armTimer = setTimeout(() => {
      btn.dataset.armed = "";
      btn.classList.remove("is-armed");
      btn.textContent = "Erase now";
      btn.removeAttribute("aria-label");
    }, 4000);
    return;
  }

  clearTimeout(btn.armTimer);
  btn.disabled = true;
  try {
    await api(`/api/recordings/${encodeURIComponent(pvrid)}/erase`, { method: "POST" });
    toast(`Erased "${title}"`);
    removeRecordingsLocally([pvrid]);
    scheduleReconcile();
  } catch (err) {
    btn.disabled = false;
    toast(err.message, true);
  }
}

async function handleBulkDelete() {
  const ids = Array.from(state.selected);
  if (ids.length === 0) return;
  if (!confirm(`Delete ${ids.length} recording${ids.length === 1 ? "" : "s"}? This moves them to the box's recycle bin.`)) {
    return;
  }

  els.bulkDeleteBtn.disabled = true;
  const results = await Promise.allSettled(
    ids.map((id) => api(`/api/recordings/${encodeURIComponent(id)}/delete`, { method: "POST" }))
  );
  els.bulkDeleteBtn.disabled = false;

  const succeeded = ids.filter((_, i) => results[i].status === "fulfilled");
  const failed = ids.length - succeeded.length;

  if (succeeded.length) {
    removeRecordingsLocally(succeeded);
    toast(`Deleted ${succeeded.length} recording${succeeded.length === 1 ? "" : "s"}`);
  }
  if (failed) {
    toast(`${failed} recording${failed === 1 ? "" : "s"} failed to delete`, true);
  }

  scheduleReconcile();
}

/* ---------- Settings ---------- */

let lastFocusedBeforeModal = null;

function bindSettings() {
  els.openSettings.addEventListener("click", openSettings);
  els.closeSettings.addEventListener("click", closeSettings);
  els.closeSettingsIcon.addEventListener("click", closeSettings);
  els.settingsBackdrop.addEventListener("click", (e) => {
    if (e.target === els.settingsBackdrop) closeSettings();
  });
  els.settingsBackdrop.addEventListener("keydown", handleModalKeydown);
  els.hostInput.addEventListener("keydown", (e) => {
    if (e.key === "Enter") {
      e.preventDefault();
      saveHost();
    }
  });
  els.addBoxBtn.addEventListener("click", () => addBoxRow().querySelector("input").focus());
  els.saveHostBtn.addEventListener("click", saveHost);
  els.discoverBtn.addEventListener("click", runDiscover);
}

function handleModalKeydown(e) {
  if (e.key === "Escape") {
    e.preventDefault();
    closeSettings();
    return;
  }
  if (e.key !== "Tab") return;

  const focusable = Array.from(
    els.settingsBackdrop.querySelectorAll("button, input, [href], select, textarea, [tabindex]:not([tabindex='-1'])")
  ).filter((el) => !el.disabled && el.offsetParent !== null);
  if (focusable.length === 0) return;

  const first = focusable[0];
  const last = focusable[focusable.length - 1];
  if (e.shiftKey && document.activeElement === first) {
    e.preventDefault();
    last.focus();
  } else if (!e.shiftKey && document.activeElement === last) {
    e.preventDefault();
    first.focus();
  }
}

function openSettings() {
  lastFocusedBeforeModal = document.activeElement;
  els.settingsBackdrop.hidden = false;
  els.hostInput.focus();
}

function closeSettings() {
  els.settingsBackdrop.hidden = true;
  if (lastFocusedBeforeModal && typeof lastFocusedBeforeModal.focus === "function") {
    lastFocusedBeforeModal.focus();
  }
}

function fillSettings({ host, name, boxes }) {
  els.hostInput.value = host || "";
  els.nameInput.value = name || "";
  els.otherBoxes.innerHTML = "";
  boxes.forEach((box) => addBoxRow(box));
}

function addBoxRow({ name = "", host = "" } = {}) {
  const row = document.createElement("div");
  row.className = "box-row";
  row.innerHTML = `
    <input type="text" class="box-name" placeholder="Name" aria-label="Box name" maxlength="40" autocomplete="off" />
    <input type="text" class="box-host" placeholder="IP address" aria-label="Box IP address" inputmode="decimal" autocomplete="off" />
    <button class="btn btn-ghost btn-small" type="button">Remove</button>`;
  row.querySelector(".box-name").value = name;
  row.querySelector(".box-host").value = host;
  row.querySelector("button").addEventListener("click", () => {
    row.remove();
    els.addBoxBtn.focus();
  });
  els.otherBoxes.appendChild(row);
  return row;
}

function readBoxRows() {
  return Array.from(els.otherBoxes.querySelectorAll(".box-row"))
    .map((row) => ({
      name: row.querySelector(".box-name").value.trim(),
      host: row.querySelector(".box-host").value.trim(),
    }))
    .filter((box) => box.name || box.host);
}

async function saveHost() {
  const host = els.hostInput.value.trim();
  if (!host) return;
  try {
    const saved = await api("/api/config", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ host, name: els.nameInput.value, boxes: readBoxRows() }),
    });
    state.host = saved.host;
    fillSettings(saved);
    closeSettings();
    toast("Settings saved");
    refreshStatus();
    refreshWatching();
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
        .map((c) =>
            `<li><button type="button" data-ip="${escapeHtml(c.ip)}" data-mini="${Boolean(c.mini)}">${escapeHtml(c.ip)} — ${escapeHtml(c.model)}${c.mini ? " (Mini)" : ""}</button></li>`)
        .join("");
      els.discoverResults.querySelectorAll("button").forEach((btn) => {
        btn.addEventListener("click", () => {
          const { ip, mini } = btn.dataset;
          if (els.hostInput.value.trim() === ip || readBoxRows().some((b) => b.host === ip)) return;
          if (mini === "true") addBoxRow({ host: ip }).querySelector("input").focus();
          else els.hostInput.value = ip;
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
