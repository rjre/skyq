"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const { evaluateAlerts, initialAlertState, alertConfigFromEnv, sendNtfy } = require("../lib/alerts");

const quota = (used, max = 100) => ({ used, max, percentUsed: Math.round((used / max) * 100) });
const rec = (pvrid, status, extra = {}) => ({ pvrid, status, title: `Show ${pvrid}`, channel: "BBC One", ...extra });

test("quota alert fires once when the threshold is reached and re-arms below it", () => {
  let state = initialAlertState();
  let r = evaluateAlerts({ quota: quota(85), recordings: [] }, state);
  assert.equal(r.alerts.length, 0);

  r = evaluateAlerts({ quota: quota(91), recordings: [] }, r.state);
  assert.equal(r.alerts.length, 1);
  assert.equal(r.alerts[0].kind, "quota");

  r = evaluateAlerts({ quota: quota(95), recordings: [] }, r.state);
  assert.equal(r.alerts.length, 0, "no repeat while still over");

  r = evaluateAlerts({ quota: quota(89), recordings: [] }, r.state);
  r = evaluateAlerts({ quota: quota(92), recordings: [] }, r.state);
  assert.equal(r.alerts.length, 0, "hovering just under the threshold doesn't re-arm");

  r = evaluateAlerts({ quota: quota(80), recordings: [] }, r.state);
  r = evaluateAlerts({ quota: quota(90), recordings: [] }, r.state);
  assert.equal(r.alerts.length, 1, "re-arms after dropping clearly below");
  state = r.state;
  assert.equal(state.quotaAlerted, true);
});

test("quota threshold is configurable and uses unrounded usage", () => {
  const r = evaluateAlerts({ quota: quota(749, 1000), recordings: null }, initialAlertState(), { quotaThreshold: 75 });
  assert.equal(r.alerts.length, 0); // 74.9% rounds to 75 but hasn't reached it
  const r2 = evaluateAlerts({ quota: quota(750, 1000), recordings: null }, r.state, { quotaThreshold: 75 });
  assert.equal(r2.alerts.length, 1);
});

test("unreadable quota leaves the quota state unchanged", () => {
  const prev = { ...initialAlertState(), quotaAlerted: true };
  const r = evaluateAlerts({ quota: null, recordings: null }, prev);
  assert.equal(r.state.quotaAlerted, true);
  assert.equal(r.alerts.length, 0);
});

test("failures present on the first read are a baseline, later ones alert once", () => {
  let r = evaluateAlerts({ quota: null, recordings: [rec("A", "FAILED"), rec("B", "RECORDED")] }, initialAlertState());
  assert.equal(r.alerts.length, 0);

  r = evaluateAlerts(
    { quota: null, recordings: [rec("A", "FAILED"), rec("C", "FAILED", { failureReason: "Signal loss" })] },
    r.state
  );
  assert.equal(r.alerts.length, 1);
  assert.equal(r.alerts[0].pvrid, "C");
  assert.match(r.alerts[0].message, /Show C on BBC One failed \(Signal loss\)/);

  r = evaluateAlerts({ quota: null, recordings: [rec("A", "FAILED"), rec("C", "FAILED")] }, r.state);
  assert.equal(r.alerts.length, 0, "de-duplicated");
});

test("a failed read of recordings doesn't prime or reset the failure baseline", () => {
  let r = evaluateAlerts({ quota: null, recordings: null }, initialAlertState());
  assert.equal(r.state.primed, false);
  r = evaluateAlerts({ quota: null, recordings: [rec("A", "FAILED")] }, r.state);
  assert.equal(r.alerts.length, 0, "first successful read is the baseline");
  r = evaluateAlerts({ quota: null, recordings: null }, r.state);
  r = evaluateAlerts({ quota: null, recordings: [rec("A", "FAILED")] }, r.state);
  assert.equal(r.alerts.length, 0);
});

test("alertConfigFromEnv is disabled without ntfy settings and builds the topic URL", () => {
  assert.equal(alertConfigFromEnv({}), null);
  const cfg = alertConfigFromEnv({ NTFY_TOPIC: "my-skyq", ALERT_QUOTA_PERCENT: "85" });
  assert.equal(cfg.url, "https://ntfy.sh/my-skyq");
  assert.equal(cfg.quotaThreshold, 85);
  assert.equal(cfg.intervalMs, 15 * 60 * 1000);
  assert.equal(alertConfigFromEnv({ NTFY_URL: "http://ntfy.lan/", NTFY_TOPIC: "x" }).url, "http://ntfy.lan/x");
  assert.equal(alertConfigFromEnv({ NTFY_URL: "http://ntfy.lan/skyq" }).url, "http://ntfy.lan/skyq");
});

test("sendNtfy posts the message with title/priority headers", async () => {
  const calls = [];
  const fakeFetch = async (url, opts) => {
    calls.push({ url, opts });
    return { ok: true, status: 200 };
  };
  await sendNtfy(
    { url: "http://ntfy.invalid/t", token: "tok" },
    { title: "T", message: "M", priority: "high", tags: "warning" },
    fakeFetch
  );
  assert.equal(calls[0].url, "http://ntfy.invalid/t");
  assert.equal(calls[0].opts.body, "M");
  assert.equal(calls[0].opts.headers.Title, "T");
  assert.equal(calls[0].opts.headers.Authorization, "Bearer tok");
});
