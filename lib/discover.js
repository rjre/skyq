"use strict";

const net = require("node:net");
const os = require("node:os");
const { isPrivateIPv4, subnetHosts } = require("./ip");

const PORT = 9006;
const PROBE_TIMEOUT_MS = 400;
const CONCURRENCY = 40;

// Hosts to scan across all private, non-internal IPv4 interfaces. The scan is
// sized from each interface's netmask (capped at /22, /24 if unknown) and
// interfaces with public addresses are skipped entirely.
function scanTargets(interfaces = os.networkInterfaces()) {
  const hosts = new Set();
  for (const addrs of Object.values(interfaces)) {
    for (const addr of addrs || []) {
      if (addr.family !== "IPv4" && addr.family !== 4) continue;
      if (addr.internal || !isPrivateIPv4(addr.address)) continue;
      for (const ip of subnetHosts(addr.address, addr.netmask)) hosts.add(ip);
    }
  }
  return [...hosts];
}

function probe(ip) {
  return new Promise((resolve) => {
    const socket = new net.Socket();
    let done = false;
    const finish = (ok) => {
      if (done) return;
      done = true;
      socket.destroy();
      resolve(ok ? ip : null);
    };
    socket.setTimeout(PROBE_TIMEOUT_MS);
    socket.once("connect", () => finish(true));
    socket.once("timeout", () => finish(false));
    socket.once("error", () => finish(false));
    socket.connect(PORT, ip);
  });
}

async function confirmSkyQ(ip) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 1500);
  try {
    const res = await fetch(`http://${ip}:${PORT}/as/system/information`, {
      signal: controller.signal,
    });
    if (!res.ok) return null;
    const info = await res.json();
    return {
      ip,
      model: info.hardwareModel || info.manufacturer || "Sky Q box",
      mini: info.deviceType === "MULTIROOMSTB",
      id: info.deviceID || null,
      // "Sky Q Mini9874" -> "Sky Q Mini 9874"
      name: (info.airplayID || "").trim().replace(/([a-z])(\d+)$/i, "$1 $2").slice(0, 40) || null,
    };
  } catch {
    return null;
  } finally {
    clearTimeout(timer);
  }
}

async function discover() {
  const hosts = scanTargets();
  const candidates = [];
  for (let i = 0; i < hosts.length; i += CONCURRENCY) {
    const batch = hosts.slice(i, i + CONCURRENCY);
    const results = await Promise.all(batch.map(probe));
    const open = results.filter(Boolean);
    const confirmed = await Promise.all(open.map(confirmSkyQ));
    candidates.push(...confirmed.filter(Boolean));
  }
  return candidates;
}

// Returns a trigger function that re-runs discovery when the configured box
// stops answering (e.g. its DHCP lease changed). At most one run per
// `minIntervalMs`, never two at once, and the config is only updated when
// exactly one box is found at a different private address. Once other boxes are
// saved (`getOtherHosts`), those and any Mini are ruled out first, so the main
// box's address is never replaced with a Mini's.
function createAutoRediscover({
  discover: discoverFn = discover,
  getHost,
  getOtherHosts = () => [],
  onFound,
  minIntervalMs = 10 * 60 * 1000,
  now = Date.now,
}) {
  let lastRun = -Infinity;
  let running = null;
  return function trigger() {
    if (running) return running;
    if (now() - lastRun < minIntervalMs) return Promise.resolve(null);
    lastRun = now();
    running = (async () => {
      try {
        const others = getOtherHosts();
        const found = (await discoverFn()).filter(
          (box) => !others.includes(box.ip) && !(others.length > 0 && box.mini)
        );
        if (found.length !== 1) return null;
        const ip = found[0].ip;
        if (ip === getHost() || !isPrivateIPv4(ip)) return null;
        onFound(ip);
        return ip;
      } catch {
        return null;
      } finally {
        running = null;
      }
    })();
    return running;
  };
}

module.exports = { discover, scanTargets, subnetHosts, createAutoRediscover };
