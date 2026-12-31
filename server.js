"use strict";

const fs = require("node:fs");
const path = require("node:path");
const express = require("express");
const { SkyQ, SkyQError, BUTTONS } = require("./lib/skyq");
const { discover: discoverBoxes, createAutoRediscover } = require("./lib/discover");
const { mergeScan } = require("./lib/autoscan");
const { isPrivateIPv4 } = require("./lib/ip");
const { sameOriginGuard } = require("./lib/security");
const { createWatcher } = require("./lib/watching");
const { alertConfigFromEnv, startAlerts } = require("./lib/alerts");

const DATA_DIR = path.join(__dirname, "data");
const CONFIG_PATH = path.join(DATA_DIR, "config.json");
const PORT = process.env.PORT || 4200;

function loadConfig() {
  try {
    return JSON.parse(fs.readFileSync(CONFIG_PATH, "utf8"));
  } catch {
    return {};
  }
}

function saveConfig(config) {
  fs.mkdirSync(DATA_DIR, { recursive: true });
  fs.writeFileSync(CONFIG_PATH, JSON.stringify(config, null, 2));
}

const MAX_NAME_LENGTH = 40;
const MAX_BOXES = 10;

// All configured boxes, main box first. The main box stays in `config.host`;
// extra boxes (e.g. Minis) are `config.boxes`: [{ name, host }].
function listBoxes(config) {
  const extras = (config.boxes || []).map(({ name, host }) => ({ name, host, main: false }));
  return config.host ? [{ name: config.name || "Main box", host: config.host, main: true }, ...extras] : extras;
}

// What the browser sees of the config: device IDs stay on the server.
const publicConfig = ({ host, name, boxes }) => ({
  host: host || null,
  name: name || "",
  boxes: (boxes || []).map((b) => ({ name: b.name, host: b.host })),
});

const cleanName = (name) => (typeof name === "string" ? name.trim().slice(0, MAX_NAME_LENGTH) : "");

// Builds the Express app. Dependencies are injectable so tests can run it
// against an in-memory config and a stubbed Sky Q client.
function createApp({
  getConfig,
  setConfig,
  makeClient = (host) => new SkyQ({ host }),
  discover = discoverBoxes,
  onUnreachable = () => {},
  watcher = createWatcher(),
}) {
  function getClient() {
    const config = getConfig();
    if (!config.host) return null;
    return makeClient(config.host);
  }

  function noteError(err) {
    if (err instanceof SkyQError && err.code === "UNREACHABLE") onUnreachable(err);
  }

  function handle(res, err) {
    if (err instanceof SkyQError) {
      noteError(err);
      const statusByCode = { NO_HOST: 400, BAD_BUTTON: 400, TIMEOUT: 503, UNREACHABLE: 503, BAD_STATUS: 502 };
      res.status(statusByCode[err.code] || 500).json({ error: err.message, code: err.code });
      return;
    }
    console.error(err);
    res.status(500).json({ error: "Unexpected server error", code: "INTERNAL" });
  }

  const app = express();
  app.use(sameOriginGuard);
  app.use(express.json());
  app.use(express.static(path.join(__dirname, "public")));

  app.get("/api/config", (req, res) => {
    res.json(publicConfig(getConfig()));
  });

  app.post("/api/config", (req, res) => {
    const { host, name, boxes } = req.body || {};
    if (!host || typeof host !== "string") {
      return res.status(400).json({ error: "A box IP address is required", code: "BAD_HOST" });
    }
    const trimmed = host.trim();
    if (!isPrivateIPv4(trimmed)) {
      return res.status(400).json({
        error: "Box address must be a private IPv4 address (10.x, 172.16-31.x or 192.168.x)",
        code: "BAD_HOST",
      });
    }

    // `name` and `boxes` are optional; leaving them out keeps what's saved.
    // Device IDs belong to an address, so they survive only while it's unchanged.
    const current = getConfig();
    const next = { ...current, host: trimmed };
    if (trimmed !== current.host) delete next.hostId;
    if (name !== undefined) next.name = cleanName(name);
    if (boxes !== undefined) {
      if (!Array.isArray(boxes) || boxes.length > MAX_BOXES) {
        return res.status(400).json({ error: `Other boxes must be a list of up to ${MAX_BOXES}`, code: "BAD_BOXES" });
      }
      next.boxes = boxes.map((b) => {
        const boxHost = b && typeof b.host === "string" ? b.host.trim() : "";
        const known = (current.boxes || []).find((c) => c.host === boxHost);
        return { name: cleanName(b && b.name) || boxHost, host: boxHost, ...(known && known.id ? { id: known.id } : {}) };
      });
      const bad = next.boxes.find((b) => !isPrivateIPv4(b.host));
      if (bad) {
        return res.status(400).json({
          error: `"${bad.host}" is not a private IPv4 address (10.x, 172.16-31.x or 192.168.x)`,
          code: "BAD_BOXES",
        });
      }
    }
    const hosts = listBoxes(next).map((b) => b.host);
    if (new Set(hosts).size !== hosts.length) {
      return res.status(400).json({ error: "Each box needs a different IP address", code: "BAD_BOXES" });
    }
    setConfig(next);
    res.json(publicConfig(next));
  });

  app.post("/api/discover", async (req, res) => {
    try {
      const found = await discover();
      res.json({ candidates: found });
    } catch (err) {
      handle(res, err);
    }
  });

  // Scans the network and saves every box found, with no further input.
  app.post("/api/autoscan", async (req, res) => {
    try {
      const found = (await discover()).filter((box) => isPrivateIPv4(box.ip));
      // Read the config after the scan so edits made meanwhile aren't lost.
      const { config, added, moved, missing } = mergeScan(getConfig(), found, { maxBoxes: MAX_BOXES });
      if (found.length > 0 && config.host) setConfig(config);
      res.json({ config: publicConfig(config), found: found.length, added, moved, missing });
    } catch (err) {
      handle(res, err);
    }
  });

  app.get("/api/status", async (req, res) => {
    const client = getClient();
    if (!client) return res.status(400).json({ error: "No box configured yet", code: "NO_HOST" });

    const [system, quota, activeApp] = await Promise.all([
      client.getSystemInformation().catch((err) => {
        noteError(err);
        return null;
      }),
      client.getQuota().catch(() => null),
      client.getActiveApp().catch(() => null),
    ]);

    res.json({
      host: getConfig().host,
      online: Boolean(system),
      system: system
        ? {
            model: system.hardwareModel || null,
            manufacturer: system.manufacturer || null,
            uptimeSeconds: system.systemUptime ?? null,
            hdrCapable: Boolean(system.hdrCapable),
            uhdCapable: Boolean(system.uhdCapable),
          }
        : null,
      quota,
      activeApp,
    });
  });

  app.get("/api/watching", async (req, res) => {
    const config = getConfig();
    const boxes = await Promise.all(
      listBoxes(config).map(async (box) => ({
        ...box,
        ...(await watcher.lookup(box.host, { recordingsHost: config.host })),
      }))
    );
    res.json({ boxes });
  });

  app.get("/api/recordings", async (req, res) => {
    const client = getClient();
    if (!client) return res.status(400).json({ error: "No box configured yet", code: "NO_HOST" });
    try {
      const status = typeof req.query.status === "string" ? req.query.status : "all";
      const recordings = await client.getRecordings({ status });
      res.json({ recordings });
    } catch (err) {
      handle(res, err);
    }
  });

  app.post("/api/recordings/:pvrid/delete", async (req, res) => {
    const client = getClient();
    if (!client) return res.status(400).json({ error: "No box configured yet", code: "NO_HOST" });
    try {
      const ok = await client.deleteRecording(req.params.pvrid);
      res.json({ ok });
    } catch (err) {
      handle(res, err);
    }
  });

  app.post("/api/recordings/:pvrid/undelete", async (req, res) => {
    const client = getClient();
    if (!client) return res.status(400).json({ error: "No box configured yet", code: "NO_HOST" });
    try {
      const ok = await client.undeleteRecording(req.params.pvrid);
      res.json({ ok });
    } catch (err) {
      handle(res, err);
    }
  });

  app.post("/api/recordings/:pvrid/erase", async (req, res) => {
    const client = getClient();
    if (!client) return res.status(400).json({ error: "No box configured yet", code: "NO_HOST" });
    try {
      const ok = await client.eraseRecording(req.params.pvrid);
      res.json({ ok });
    } catch (err) {
      handle(res, err);
    }
  });

  app.get("/api/remote/buttons", (req, res) => {
    res.json({ buttons: Object.keys(BUTTONS) });
  });

  app.post("/api/remote/:button", async (req, res) => {
    const client = getClient();
    if (!client) return res.status(400).json({ error: "No box configured yet", code: "NO_HOST" });
    try {
      await client.press(req.params.button);
      res.json({ ok: true });
    } catch (err) {
      handle(res, err);
    }
  });

  return app;
}

function main() {
  let config = loadConfig();
  const getConfig = () => config;
  const setConfig = (next) => {
    config = next;
    saveConfig(config);
  };

  const isOff = (value) => /^(0|off|false|no)$/i.test(value || "");
  const autoRediscover = isOff(process.env.AUTO_REDISCOVER)
    ? () => {}
    : createAutoRediscover({
        getHost: () => config.host,
        getOtherHosts: () => (config.boxes || []).map((b) => b.host),
        onFound: (ip) => {
          console.log(`Box no longer answering at ${config.host}; found it at ${ip}, updating config`);
          setConfig({ ...config, host: ip });
        },
        minIntervalMs: (Number(process.env.REDISCOVER_INTERVAL_MINUTES) || 10) * 60 * 1000,
      });

  const app = createApp({
    getConfig,
    setConfig,
    onUnreachable: () => autoRediscover(),
    watcher: createWatcher({ epgEnabled: !isOff(process.env.EPG_LOOKUP) }),
  });

  const alertCfg = alertConfigFromEnv();
  if (alertCfg) {
    startAlerts(alertCfg, () => (config.host ? new SkyQ({ host: config.host }) : null));
    console.log(`Alerts enabled: checking every ${alertCfg.intervalMs / 60000} min, quota threshold ${alertCfg.quotaThreshold}%`);
  }

  app.listen(PORT, "0.0.0.0", () => {
    const nets = require("node:os").networkInterfaces();
    const lanIps = Object.values(nets)
      .flat()
      .filter((net) => net.family === "IPv4" && !net.internal)
      .map((net) => net.address);

    console.log(`Sky Q dashboard running at http://localhost:${PORT}`);
    for (const ip of lanIps) {
      console.log(`  also available at http://${ip}:${PORT}`);
    }
  });
}

if (require.main === module) main();

module.exports = { createApp };
