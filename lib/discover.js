"use strict";

const net = require("node:net");
const os = require("node:os");

const PORT = 9006;
const PROBE_TIMEOUT_MS = 400;
const CONCURRENCY = 40;

function localIPv4Subnets() {
  const nets = os.networkInterfaces();
  const subnets = new Set();
  for (const addrs of Object.values(nets)) {
    for (const addr of addrs || []) {
      if (addr.family === "IPv4" && !addr.internal) {
        const parts = addr.address.split(".");
        subnets.add(parts.slice(0, 3).join("."));
      }
    }
  }
  return [...subnets];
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
    return { ip, model: info.hardwareModel || info.manufacturer || "Sky Q box" };
  } catch {
    return null;
  } finally {
    clearTimeout(timer);
  }
}

async function discover() {
  const subnets = localIPv4Subnets();
  const candidates = [];
  for (const subnet of subnets) {
    const hosts = Array.from({ length: 254 }, (_, i) => `${subnet}.${i + 1}`);
    for (let i = 0; i < hosts.length; i += CONCURRENCY) {
      const batch = hosts.slice(i, i + CONCURRENCY);
      const results = await Promise.all(batch.map(probe));
      const open = results.filter(Boolean);
      const confirmed = await Promise.all(open.map(confirmSkyQ));
      candidates.push(...confirmed.filter(Boolean));
    }
  }
  return candidates;
}

module.exports = { discover };
