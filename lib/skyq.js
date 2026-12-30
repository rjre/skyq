"use strict";

const net = require("node:net");
const WebSocket = require("ws");

// Remote-control button -> RCU command code, as used by the Sky Q "RCU over IP"
// protocol on the box's remote-control port (default 49160).
const BUTTONS = {
  power: 0,
  select: 1,
  backup: 2,
  dismiss: 2,
  channelup: 6,
  channeldown: 7,
  interactive: 8,
  sidebar: 8,
  help: 9,
  services: 10,
  search: 10,
  tvguide: 11,
  home: 11,
  i: 14,
  text: 15,
  up: 16,
  down: 17,
  left: 18,
  right: 19,
  red: 32,
  green: 33,
  yellow: 34,
  blue: 35,
  "0": 48,
  "1": 49,
  "2": 50,
  "3": 51,
  "4": 52,
  "5": 53,
  "6": 54,
  "7": 55,
  "8": 56,
  "9": 57,
  play: 64,
  pause: 65,
  stop: 66,
  record: 67,
  fastforward: 69,
  rewind: 71,
  boxoffice: 240,
  sky: 241,
};

const REST_TIMEOUT_MS = 6000;
const RCU_TIMEOUT_MS = 5000;

class SkyQError extends Error {
  constructor(message, code) {
    super(message);
    this.name = "SkyQError";
    this.code = code || "SKYQ_ERROR";
  }
}

class SkyQ {
  constructor({ host, jsonPort = 9006, rcuPort = 49160 }) {
    if (!host) throw new SkyQError("No Sky Q box host configured", "NO_HOST");
    this.host = host;
    this.jsonPort = jsonPort;
    this.rcuPort = rcuPort;
  }

  static get buttons() {
    return Object.keys(BUTTONS);
  }

  async _restGet(path) {
    const url = `http://${this.host}:${this.jsonPort}/as/${path}`;
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), REST_TIMEOUT_MS);
    try {
      const res = await fetch(url, { signal: controller.signal });
      if (!res.ok) {
        throw new SkyQError(`Box responded ${res.status} for ${path}`, "BAD_STATUS");
      }
      return await res.json();
    } catch (err) {
      if (err.name === "AbortError") {
        throw new SkyQError("Box did not respond in time (is it in standby / off?)", "TIMEOUT");
      }
      if (err instanceof SkyQError) throw err;
      throw new SkyQError(`Could not reach box at ${this.host}: ${err.message}`, "UNREACHABLE");
    } finally {
      clearTimeout(timer);
    }
  }

  async _restWrite(path, method) {
    const url = `http://${this.host}:${this.jsonPort}/as/${path}`;
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), REST_TIMEOUT_MS);
    try {
      const res = await fetch(url, { method, signal: controller.signal });
      return res.status;
    } catch (err) {
      if (err.name === "AbortError") {
        throw new SkyQError("Box did not respond in time (is it in standby / off?)", "TIMEOUT");
      }
      throw new SkyQError(`Could not reach box at ${this.host}: ${err.message}`, "UNREACHABLE");
    } finally {
      clearTimeout(timer);
    }
  }

  getSystemInformation() {
    return this._restGet("system/information");
  }

  getDeviceInformation() {
    return this._restGet("system/deviceinformation");
  }

  async getQuota() {
    const resp = await this._restGet("pvr/storage");
    if (!resp || resp.userQuotaMax === undefined) return null;
    return {
      max: resp.userQuotaMax,
      used: resp.userQuotaUsed,
      percentUsed: resp.userQuotaMax
        ? Math.round((resp.userQuotaUsed / resp.userQuotaMax) * 100)
        : 0,
    };
  }

  // The box's own channel list, for turning a service id into a name.
  async getChannels() {
    const info = await this.getDeviceInformation();
    const resp = await this._restGet(
      `services/${encodeURIComponent(info.bouquet)}/${encodeURIComponent(info.subbouquet)}`
    );
    return ((resp && resp.services) || []).map((s) => ({ sid: String(s.sid), number: s.c, name: s.t }));
  }

  // Map of app id to display title.
  async getAppTitles() {
    const resp = await this._restGet("apps");
    return Object.fromEntries(((resp && resp.apps) || []).map((a) => [a.appId, a.title]));
  }

  async getActiveApp() {
    return new Promise((resolve) => {
      let settled = false;
      const finish = (value) => {
        if (settled) return;
        settled = true;
        resolve(value);
      };
      let ws;
      const timer = setTimeout(() => {
        try {
          ws && ws.close();
        } catch {
          /* ignore */
        }
        finish(null);
      }, 3000);
      try {
        ws = new WebSocket(`ws://${this.host}:${this.jsonPort}/as/apps/status`);
        ws.on("message", (raw) => {
          clearTimeout(timer);
          try {
            const data = JSON.parse(raw.toString());
            const visible = (data.apps || []).find((a) => a.status === "VISIBLE");
            finish(visible ? visible.appId : null);
          } catch {
            finish(null);
          }
          ws.close();
        });
        ws.on("error", () => {
          clearTimeout(timer);
          finish(null);
        });
      } catch {
        clearTimeout(timer);
        finish(null);
      }
    });
  }

  async getRecordings({ status = "all", pageSize = 200 } = {}) {
    const items = [];
    let offset = 0;
    for (;;) {
      const resp = await this._restGet(`pvr/?limit=${pageSize}&offset=${offset}`);
      const page = (resp && resp.pvrItems) || [];
      items.push(...page);
      offset += page.length;
      const total = resp && resp.totalPvrItems;
      if (page.length === 0 || (typeof total === "number" && offset >= total)) break;
    }
    // status "deleted" lists the box's recycle bin (items with a delete time);
    // every other mode hides those.
    const wantDeleted = status === "deleted";
    return items
      .filter((item) => (wantDeleted ? Boolean(item.del) : !item.del))
      .filter((item) => {
        if (wantDeleted || status === "all") return item.status !== "SCHEDULED";
        return item.status === status;
      })
      .map(buildRecording)
      .sort((a, b) => (b.startTime || 0) - (a.startTime || 0));
  }

  async getRecordingDetails(pvrid) {
    const resp = await this._restGet(`pvr/details/${encodeURIComponent(pvrid)}`);
    if (!resp || !resp.details) return null;
    return buildRecording(resp.details);
  }

  async deleteRecording(pvrid) {
    const status = await this._restWrite(`pvr/action/delete?pvrid=${encodeURIComponent(pvrid)}`, "POST");
    return status === 200;
  }

  async undeleteRecording(pvrid) {
    const status = await this._restWrite(`pvr/action/undelete?pvrid=${encodeURIComponent(pvrid)}`, "POST");
    return status === 200;
  }

  async eraseRecording(pvrid) {
    const status = await this._restWrite(`pvr/action/erase?pvrid=${encodeURIComponent(pvrid)}`, "POST");
    return status === 200;
  }

  async press(sequence) {
    const buttons = Array.isArray(sequence) ? sequence : [sequence];
    for (const button of buttons) {
      const code = BUTTONS[String(button).toLowerCase()];
      if (code === undefined) {
        throw new SkyQError(`Unknown button "${button}"`, "BAD_BUTTON");
      }
      await sendRcuCommand(this.host, this.rcuPort, code);
      if (buttons.length > 1) await sleep(500);
    }
  }
}

function buildRecording(rec) {
  const status = rec.status;
  const { startTime, endTime } = buildTimes(status, rec);
  return {
    pvrid: rec.pvrid,
    title: rec.t,
    channel: rec.cn,
    synopsis: rec.sy,
    season: rec.seasonnumber ?? null,
    episode: rec.episodenumber ?? null,
    status,
    startTime,
    endTime,
    source: rec.src ?? null,
    failureReason: rec.fr ?? null,
    deleteTime: rec.del ? rec.del * 1000 : null,
    sizeKB: rec.finalsz ?? rec.predictedsz ?? null,
    sizeEstimated: rec.finalsz === undefined,
  };
}

function buildTimes(status, rec) {
  let start = 0;
  let end = 0;
  if (status === "RECORDING") {
    start = rec.ast || 0;
    if (!rec.fr || rec.fr === "N/A") {
      const used = Math.max(rec.ast || 0, rec.st || 0);
      end = used + (rec.schd || 0);
    } else {
      end = (rec.st || 0) + (rec.schd || 0);
    }
  } else if (status === "SCHEDULED") {
    start = rec.st || 0;
    end = start + (rec.schd || 0);
  } else {
    start = rec.ast || rec.st || 0;
    if (rec.finald) end = start + rec.finald;
    else if (rec.schd) end = start + rec.schd;
    else end = start;
  }
  return {
    startTime: start ? start * 1000 : null,
    endTime: end ? end * 1000 : null,
  };
}

function sendRcuCommand(host, port, code) {
  return new Promise((resolve, reject) => {
    const client = new net.Socket();
    let strlen = 12;
    const commandBytes = Buffer.from([
      4,
      1,
      0,
      0,
      0,
      0,
      Math.floor(224 + code / 16),
      code % 16,
    ]);

    const timer = setTimeout(() => {
      client.destroy();
      reject(new SkyQError("Timed out sending remote command", "TIMEOUT"));
    }, RCU_TIMEOUT_MS);

    client.on("data", (data) => {
      if (data.length < 24) {
        client.write(data.subarray(0, strlen));
        strlen = 1;
      } else {
        client.write(commandBytes);
        commandBytes[1] = 0;
        client.write(commandBytes);
        clearTimeout(timer);
        client.end();
      }
    });

    client.on("close", () => {
      clearTimeout(timer);
      resolve();
    });

    client.on("error", (err) => {
      clearTimeout(timer);
      reject(new SkyQError(`Could not reach box at ${host}: ${err.message}`, "UNREACHABLE"));
    });

    client.connect(port, host);
  });
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

module.exports = { SkyQ, SkyQError, BUTTONS, buildRecording, buildTimes, sendRcuCommand };
