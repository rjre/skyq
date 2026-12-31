"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const { mergeScan } = require("../lib/autoscan");

const MAIN = { ip: "192.168.1.50", id: "M", name: "Sky Q Box 1", mini: false };
const MINI = { ip: "192.168.1.51", id: "A", name: "Sky Q Mini 1", mini: true };
const MINI2 = { ip: "192.168.1.52", id: "B", name: "Sky Q Mini 2", mini: true };

test("first scan saves the main box and every Mini", () => {
  const r = mergeScan({}, [MINI, MAIN, MINI2]);
  assert.deepEqual(r.config, {
    host: MAIN.ip,
    hostId: "M",
    boxes: [
      { name: MINI.name, host: MINI.ip, id: "A" },
      { name: MINI2.name, host: MINI2.ip, id: "B" },
    ],
  });
  assert.equal(r.added.length, 3);
});

test("rescanning changes nothing", () => {
  const { config } = mergeScan({}, [MAIN, MINI]);
  assert.deepEqual(mergeScan(config, [MINI, MAIN]), { config, added: [], moved: [], missing: [] });
});

test("boxes saved by address gain IDs; chosen names stay, address-only names are replaced", () => {
  const saved = {
    host: MAIN.ip,
    name: "Lounge",
    boxes: [{ name: "Bedroom", host: MINI.ip }, { name: MINI2.ip, host: MINI2.ip }],
  };
  const r = mergeScan(saved, [MAIN, MINI, MINI2]);
  assert.equal(r.config.name, "Lounge");
  assert.deepEqual(r.config.boxes, [
    { name: "Bedroom", host: MINI.ip, id: "A" },
    { name: MINI2.name, host: MINI2.ip, id: "B" },
  ]);
  assert.deepEqual(r.added, []);
});

test("names follow boxes that swapped addresses", () => {
  const saved = {
    host: MAIN.ip,
    hostId: "M",
    boxes: [{ name: "Bedroom", host: MINI.ip, id: "A" }, { name: "Kitchen", host: MINI2.ip, id: "B" }],
  };
  const r = mergeScan(saved, [MAIN, { ...MINI, ip: MINI2.ip }, { ...MINI2, ip: MINI.ip }]);
  assert.deepEqual(r.config.boxes, [
    { name: "Bedroom", host: MINI2.ip, id: "A" },
    { name: "Kitchen", host: MINI.ip, id: "B" },
  ]);
  assert.deepEqual(r.moved, ["Bedroom", "Kitchen"]);
});

test("boxes that don't answer are kept", () => {
  const { config } = mergeScan({}, [MAIN, MINI]);
  const r = mergeScan(config, []);
  assert.deepEqual(r.config, config);
  assert.deepEqual(r.missing, ["Main box", MINI.name]);
});

test("a moved main box is followed, but never replaced by a Mini", () => {
  const saved = { host: MAIN.ip, boxes: [] };
  assert.equal(mergeScan(saved, [{ ...MAIN, ip: "192.168.1.60" }]).config.host, "192.168.1.60");
  const r = mergeScan(saved, [MINI]);
  assert.equal(r.config.host, MAIN.ip);
  assert.equal(r.config.boxes.length, 1);
});

test("only Minis and no main box saves nothing", () => {
  assert.deepEqual(mergeScan({}, [MINI]).config, {});
});

test("addresses stay unique and the box limit holds", () => {
  const saved = { host: MAIN.ip, hostId: "M", boxes: [{ name: "Old", host: MINI.ip, id: "GONE" }] };
  const r = mergeScan(saved, [MAIN, MINI, MINI2], { maxBoxes: 1 });
  assert.deepEqual(r.config.boxes, [{ name: MINI.name, host: MINI.ip, id: "A" }]);
});
