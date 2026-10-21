"use strict";

// Small pure IPv4 helpers shared by the config validation and the discovery
// scanner. No I/O here so they're easy to unit test.

function parseIPv4(str) {
  if (typeof str !== "string") return null;
  const parts = str.trim().split(".");
  if (parts.length !== 4) return null;
  const octets = [];
  for (const part of parts) {
    if (!/^(0|[1-9]\d{0,2})$/.test(part)) return null;
    const n = Number(part);
    if (n > 255) return null;
    octets.push(n);
  }
  return octets;
}

function toInt(octets) {
  return ((octets[0] << 24) | (octets[1] << 16) | (octets[2] << 8) | octets[3]) >>> 0;
}

function fromInt(n) {
  return [n >>> 24, (n >>> 16) & 255, (n >>> 8) & 255, n & 255].join(".");
}

// RFC 1918 private ranges only: 10/8, 172.16/12, 192.168/16.
function isPrivateIPv4(str) {
  const o = parseIPv4(str);
  if (!o) return false;
  if (o[0] === 10) return true;
  if (o[0] === 172 && o[1] >= 16 && o[1] <= 31) return true;
  if (o[0] === 192 && o[1] === 168) return true;
  return false;
}

// Turns a dotted netmask ("255.255.252.0") into a prefix length, or null if
// it isn't a valid contiguous mask.
function netmaskToPrefix(mask) {
  const o = parseIPv4(mask);
  if (!o) return null;
  const n = toInt(o);
  const inverted = ~n >>> 0;
  if ((inverted & (inverted + 1)) !== 0) return null; // not contiguous ones
  let prefix = 0;
  for (let bit = 31; bit >= 0 && (n >>> bit) & 1; bit--) prefix++;
  return prefix;
}

const DEFAULT_PREFIX = 24;
const MIN_PREFIX = 22; // never scan more than a /22 (1022 hosts)

// Lists the host addresses to probe for an interface. Unknown/invalid masks
// fall back to the /24 the address sits in; masks wider than /22 are clamped
// to the /22 containing the address. Network and broadcast addresses are
// excluded, as is the interface's own address.
function subnetHosts(address, netmask, { minPrefix = MIN_PREFIX } = {}) {
  const o = parseIPv4(address);
  if (!o) return [];
  let prefix = netmaskToPrefix(netmask);
  if (prefix === null || prefix === 0) prefix = DEFAULT_PREFIX;
  if (prefix < minPrefix) prefix = minPrefix;
  if (prefix > 30) return [];

  const self = toInt(o);
  const mask = prefix === 0 ? 0 : (0xffffffff << (32 - prefix)) >>> 0;
  const network = (self & mask) >>> 0;
  const size = 2 ** (32 - prefix);
  const hosts = [];
  for (let i = 1; i < size - 1; i++) {
    const ip = network + i;
    if (ip !== self) hosts.push(fromInt(ip));
  }
  return hosts;
}

module.exports = { parseIPv4, isPrivateIPv4, netmaskToPrefix, subnetHosts };
