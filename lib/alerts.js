"use strict";

// Optional push alerts via ntfy (https://ntfy.sh or a self-hosted server).
// Disabled unless NTFY_URL and/or NTFY_TOPIC is set in the environment.

const QUOTA_REARM_MARGIN = 2; // percentage points below threshold before re-alerting

function alertConfigFromEnv(env = process.env) {
  const base = (env.NTFY_URL || "").trim();
  const topic = (env.NTFY_TOPIC || "").trim();
  if (!base && !topic) return null;
  const url = topic
    ? `${(base || "https://ntfy.sh").replace(/\/+$/, "")}/${encodeURIComponent(topic)}`
    : base;
  const threshold = Number(env.ALERT_QUOTA_PERCENT);
  const minutes = Number(env.ALERT_INTERVAL_MINUTES);
  return {
    url,
    token: env.NTFY_TOKEN || null,
    quotaThreshold: Number.isFinite(threshold) && threshold > 0 ? threshold : 90,
    intervalMs: (Number.isFinite(minutes) && minutes >= 1 ? minutes : 15) * 60 * 1000,
  };
}

function initialAlertState() {
  return { quotaAlerted: false, knownFailed: new Set(), primed: false };
}

function quotaPercent(quota) {
  if (!quota) return null;
  if (typeof quota.max === "number" && quota.max > 0 && typeof quota.used === "number") {
    return (quota.used / quota.max) * 100;
  }
  return typeof quota.percentUsed === "number" ? quota.percentUsed : null;
}

// Pure decision logic. Given the latest snapshot ({ quota, recordings }, either
// may be null when the box couldn't be read) and the previous state, returns
// the alerts to send and the next state. The quota alert fires once when the
// threshold is reached and re-arms after usage drops a little below it. FAILED
// recordings already present on the first successful read are treated as a
// baseline, not as new.
function evaluateAlerts(snapshot, prev = initialAlertState(), { quotaThreshold = 90 } = {}) {
  const alerts = [];
  const next = { quotaAlerted: prev.quotaAlerted, knownFailed: prev.knownFailed, primed: prev.primed };

  const pct = quotaPercent(snapshot && snapshot.quota);
  if (pct !== null) {
    if (pct >= quotaThreshold) {
      if (!prev.quotaAlerted) {
        alerts.push({
          kind: "quota",
          title: "Sky Q storage nearly full",
          message: `Recording storage is ${Math.round(pct)}% used (alert threshold ${quotaThreshold}%).`,
          priority: "high",
          tags: "warning",
        });
      }
      next.quotaAlerted = true;
    } else if (pct < quotaThreshold - QUOTA_REARM_MARGIN) {
      next.quotaAlerted = false;
    }
  }

  const recordings = snapshot && snapshot.recordings;
  if (Array.isArray(recordings)) {
    const failed = recordings.filter((r) => r.status === "FAILED");
    if (prev.primed) {
      for (const r of failed) {
        if (prev.knownFailed.has(r.pvrid)) continue;
        const reason = r.failureReason && r.failureReason !== "N/A" ? ` (${r.failureReason})` : "";
        alerts.push({
          kind: "failed",
          pvrid: r.pvrid,
          title: "Sky Q recording failed",
          message: `${r.title || "A recording"}${r.channel ? ` on ${r.channel}` : ""} failed${reason}.`,
          priority: "default",
          tags: "x",
        });
      }
    }
    next.knownFailed = new Set(failed.map((r) => r.pvrid));
    next.primed = true;
  }

  return { alerts, state: next };
}

async function sendNtfy(cfg, alert, fetchImpl = fetch) {
  const headers = {
    Title: alert.title,
    Priority: alert.priority || "default",
    Tags: alert.tags || "",
  };
  if (cfg.token) headers.Authorization = `Bearer ${cfg.token}`;
  const res = await fetchImpl(cfg.url, { method: "POST", headers, body: alert.message });
  if (!res.ok) throw new Error(`ntfy responded ${res.status}`);
}

// Starts the periodic check. `getClient` returns a SkyQ client or null.
function startAlerts(cfg, getClient, { log = console } = {}) {
  let state = initialAlertState();
  let busy = false;

  async function tick() {
    if (busy) return;
    const client = getClient();
    if (!client) return;
    busy = true;
    try {
      const [quota, recordings] = await Promise.all([
        client.getQuota().catch(() => null),
        client.getRecordings({ status: "all" }).catch(() => null),
      ]);
      const result = evaluateAlerts({ quota, recordings }, state, cfg);
      state = result.state;
      for (const alert of result.alerts) {
        await sendNtfy(cfg, alert).catch((err) => log.error(`Alert not sent: ${err.message}`));
      }
    } finally {
      busy = false;
    }
  }

  tick();
  const timer = setInterval(tick, cfg.intervalMs);
  timer.unref();
  return timer;
}

module.exports = { alertConfigFromEnv, evaluateAlerts, initialAlertState, sendNtfy, startAlerts };
