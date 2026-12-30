"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const { subnetHosts, scanTargets, createAutoRediscover } = require("../lib/discover");
const { isPrivateIPv4, netmaskToPrefix } = require("../lib/ip");

test("netmaskToPrefix parses contiguous masks only", () => {
  assert.equal(netmaskToPrefix("255.255.255.0"), 24);
  assert.equal(netmaskToPrefix("255.255.252.0"), 22);
  assert.equal(netmaskToPrefix("255.0.0.0"), 8);
  assert.equal(netmaskToPrefix("255.255.0.255"), null);
  assert.equal(netmaskToPrefix(undefined), null);
});

test("subnetHosts: /24 lists 253 hosts excluding network, broadcast and self", () => {
  const hosts = subnetHosts("192.168.1.42", "255.255.255.0");
  assert.equal(hosts.length, 253);
  assert.equal(hosts[0], "192.168.1.1");
  assert.equal(hosts[hosts.length - 1], "192.168.1.254");
  assert.ok(!hosts.includes("192.168.1.42"));
});

test("subnetHosts: smaller subnets are sized from the mask", () => {
  const hosts = subnetHosts("10.0.0.130", "255.255.255.192"); // /26 -> .129-.190
  assert.equal(hosts.length, 61);
  assert.equal(hosts[0], "10.0.0.129");
  assert.equal(hosts[hosts.length - 1], "10.0.0.190");
});

test("subnetHosts: wide masks are capped at /22", () => {
  const hosts = subnetHosts("10.1.6.9", "255.0.0.0");
  assert.equal(hosts.length, 1021);
  assert.equal(hosts[0], "10.1.4.1");
  assert.equal(hosts[hosts.length - 1], "10.1.7.254");
});

test("subnetHosts: unknown mask falls back to /24; tiny or bad input yields nothing", () => {
  assert.equal(subnetHosts("192.168.5.5", undefined).length, 253);
  assert.equal(subnetHosts("192.168.5.5", "garbage").length, 253);
  assert.deepEqual(subnetHosts("192.168.5.5", "255.255.255.255"), []);
  assert.deepEqual(subnetHosts("not-an-ip", "255.255.255.0"), []);
});

test("scanTargets skips internal and public interfaces and de-duplicates", () => {
  const targets = scanTargets({
    lo: [{ family: "IPv4", address: "127.0.0.1", netmask: "255.0.0.0", internal: true }],
    eth0: [{ family: "IPv4", address: "192.168.1.10", netmask: "255.255.255.0", internal: false }],
    wlan0: [{ family: "IPv4", address: "192.168.1.11", netmask: "255.255.255.0", internal: false }],
    wan: [{ family: "IPv4", address: "81.2.69.160", netmask: "255.255.255.0", internal: false }],
    v6: [{ family: "IPv6", address: "fe80::1", netmask: "ffff:ffff:ffff:ffff::", internal: false }],
  });
  assert.equal(targets.length, 254); // union of .1-.254, each interface excluding only itself
  assert.ok(targets.every((ip) => ip.startsWith("192.168.1.")));
});

test("isPrivateIPv4 accepts only RFC 1918 dotted quads", () => {
  for (const ok of ["10.0.0.1", "172.16.0.1", "172.31.255.254", "192.168.1.42"]) {
    assert.equal(isPrivateIPv4(ok), true, ok);
  }
  for (const bad of [
    "172.15.0.1",
    "172.32.0.1",
    "8.8.8.8",
    "127.0.0.1",
    "169.254.1.1",
    "192.169.1.1",
    "192.168.1",
    "192.168.1.256",
    "192.168.01.1",
    "192.168.1.1:9006",
    "evil.example.com",
    "",
  ]) {
    assert.equal(isPrivateIPv4(bad), false, bad);
  }
});

test("auto-rediscover updates host only when exactly one new box is found, and rate-limits", async () => {
  let clock = 0;
  let host = "192.168.1.20";
  let result = [{ ip: "192.168.1.30" }];
  let runs = 0;
  const trigger = createAutoRediscover({
    discover: async () => {
      runs++;
      return result;
    },
    getHost: () => host,
    onFound: (ip) => (host = ip),
    minIntervalMs: 1000,
    now: () => clock,
  });

  assert.equal(await trigger(), "192.168.1.30");
  assert.equal(host, "192.168.1.30");

  result = [{ ip: "192.168.1.40" }];
  clock = 500;
  assert.equal(await trigger(), null, "rate-limited");
  assert.equal(runs, 1);

  clock = 2000;
  result = [{ ip: "192.168.1.40" }, { ip: "192.168.1.41" }];
  assert.equal(await trigger(), null, "ambiguous: two boxes");
  assert.equal(host, "192.168.1.30");

  clock = 4000;
  result = [];
  assert.equal(await trigger(), null);
  assert.equal(runs, 3);
});

test("auto-rediscover shares one in-flight run", async () => {
  let release;
  let runs = 0;
  const trigger = createAutoRediscover({
    discover: () => {
      runs++;
      return new Promise((r) => (release = r));
    },
    getHost: () => "192.168.1.2",
    onFound: () => {},
    minIntervalMs: 0,
  });
  const a = trigger();
  const b = trigger();
  release([{ ip: "192.168.1.3" }]);
  assert.equal(await a, "192.168.1.3");
  assert.equal(await b, "192.168.1.3");
  assert.equal(runs, 1);
});

test("auto-rediscover never swaps the main box for a saved box or a Mini", async () => {
  const run = async (found) => {
    let picked = null;
    const trigger = createAutoRediscover({
      discover: async () => found,
      getHost: () => "192.168.1.50",
      getOtherHosts: () => ["192.168.1.51"],
      onFound: (ip) => (picked = ip),
    });
    await trigger();
    return picked;
  };
  const saved = { ip: "192.168.1.51" };
  const movedMini = { ip: "192.168.1.60", mini: true };
  assert.equal(await run([saved]), null);
  assert.equal(await run([movedMini]), null);
  assert.equal(await run([saved, movedMini, { ip: "192.168.1.70", mini: false }]), "192.168.1.70");
});
