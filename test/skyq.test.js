"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const http = require("node:http");
const net = require("node:net");
const { SkyQ, SkyQError, buildTimes, buildRecording, sendRcuCommand } = require("../lib/skyq");
const PVR_ITEMS = require("./fixtures/pvr-items.json");

/* ---------- buildTimes ---------- */

test("buildTimes: RECORDING with no failure reason uses the later of ast/st plus schd", () => {
  const t = buildTimes("RECORDING", { ast: 1000, st: 900, schd: 600, fr: "N/A" });
  assert.deepEqual(t, { startTime: 1000 * 1000, endTime: (1000 + 600) * 1000 });

  const late = buildTimes("RECORDING", { ast: 1000, st: 1200, schd: 600 });
  assert.equal(late.endTime, (1200 + 600) * 1000);
});

test("buildTimes: RECORDING with a failure reason ends at st + schd", () => {
  const t = buildTimes("RECORDING", { ast: 1100, st: 1000, schd: 600, fr: "Signal loss" });
  assert.deepEqual(t, { startTime: 1100 * 1000, endTime: 1600 * 1000 });
});

test("buildTimes: SCHEDULED uses st and schd", () => {
  assert.deepEqual(buildTimes("SCHEDULED", { st: 2000, schd: 300 }), {
    startTime: 2000 * 1000,
    endTime: 2300 * 1000,
  });
});

test("buildTimes: other statuses prefer ast and finald, falling back to st/schd", () => {
  assert.deepEqual(buildTimes("RECORDED", { ast: 500, st: 400, finald: 100, schd: 999 }), {
    startTime: 500 * 1000,
    endTime: 600 * 1000,
  });
  assert.deepEqual(buildTimes("FAILED", { st: 400, schd: 50 }), {
    startTime: 400 * 1000,
    endTime: 450 * 1000,
  });
  assert.deepEqual(buildTimes("RECORDED", { st: 400 }), { startTime: 400 * 1000, endTime: 400 * 1000 });
  assert.deepEqual(buildTimes("RECORDED", {}), { startTime: null, endTime: null });
});

test("buildRecording maps del to deleteTime and size fields", () => {
  const rec = buildRecording(PVR_ITEMS[3]);
  assert.equal(rec.deleteTime, 1700500000 * 1000);
  assert.equal(rec.sizeKB, 2097152);
  assert.equal(rec.sizeEstimated, false);
  assert.equal(buildRecording(PVR_ITEMS[0]).deleteTime, null);
  assert.equal(buildRecording(PVR_ITEMS[1]).sizeEstimated, true);
});

/* ---------- getRecordings against a fake REST server ---------- */

function startFakeBox(items, { omitTotal = false } = {}) {
  const requests = [];
  const server = http.createServer((req, res) => {
    const url = new URL(req.url, "http://localhost");
    requests.push(url.pathname + url.search);
    if (url.pathname !== "/as/pvr/") {
      res.writeHead(404).end();
      return;
    }
    const limit = Number(url.searchParams.get("limit"));
    const offset = Number(url.searchParams.get("offset"));
    const body = { pvrItems: items.slice(offset, offset + limit) };
    if (!omitTotal) body.totalPvrItems = items.length;
    res.writeHead(200, { "Content-Type": "application/json" });
    res.end(JSON.stringify(body));
  });
  return new Promise((resolve) => {
    server.listen(0, "127.0.0.1", () => resolve({ server, port: server.address().port, requests }));
  });
}

test("getRecordings paginates until totalPvrItems is reached", async (t) => {
  const box = await startFakeBox(PVR_ITEMS);
  t.after(() => box.server.close());
  const client = new SkyQ({ host: "127.0.0.1", jsonPort: box.port });

  const recs = await client.getRecordings({ pageSize: 2 });
  assert.deepEqual(box.requests, [
    "/as/pvr/?limit=2&offset=0",
    "/as/pvr/?limit=2&offset=2",
    "/as/pvr/?limit=2&offset=4",
  ]);
  // "all" hides scheduled and deleted items, newest first.
  assert.deepEqual(
    recs.map((r) => r.pvrid),
    ["P5", "P2", "P1"]
  );
});

test("getRecordings stops on an empty page when the box omits totalPvrItems", async (t) => {
  const box = await startFakeBox(PVR_ITEMS, { omitTotal: true });
  t.after(() => box.server.close());
  const client = new SkyQ({ host: "127.0.0.1", jsonPort: box.port });

  const recs = await client.getRecordings({ pageSize: 4 });
  assert.equal(box.requests.length, 3); // 4 + 2 + empty
  assert.equal(recs.length, 3);
});

test("getRecordings filters by status and supports the deleted (recycle bin) mode", async (t) => {
  const box = await startFakeBox(PVR_ITEMS);
  t.after(() => box.server.close());
  const client = new SkyQ({ host: "127.0.0.1", jsonPort: box.port });

  const recorded = await client.getRecordings({ status: "RECORDED" });
  assert.deepEqual(recorded.map((r) => r.pvrid), ["P1"]);

  const scheduled = await client.getRecordings({ status: "SCHEDULED" });
  assert.deepEqual(scheduled.map((r) => r.pvrid), ["P3"]);

  const deleted = await client.getRecordings({ status: "deleted" });
  assert.deepEqual(deleted.map((r) => r.pvrid), ["P4"]);
  assert.equal(deleted[0].deleteTime, 1700500000 * 1000);
});

test("getRecordings surfaces bad HTTP status as a SkyQError", async (t) => {
  const server = http.createServer((req, res) => res.writeHead(500).end());
  await new Promise((r) => server.listen(0, "127.0.0.1", r));
  t.after(() => server.close());
  const client = new SkyQ({ host: "127.0.0.1", jsonPort: server.address().port });
  await assert.rejects(client.getRecordings(), (err) => err instanceof SkyQError && err.code === "BAD_STATUS");
});

/* ---------- RCU handshake against a fake net server ---------- */

// Mimics the box's VNC-style handshake: 12-byte version, 2-byte security
// types, 4-byte security result, then 24-byte server init. Each step waits for
// the client's reply so the chunks arrive separately.
function startFakeRcu() {
  const steps = [
    Buffer.from("SKY 000.001\n"),
    Buffer.from([1, 1]),
    Buffer.from([0, 0, 0, 0]),
    Buffer.alloc(24, 7),
  ];
  const received = [];
  let done;
  const finished = new Promise((r) => (done = r));
  const server = net.createServer((sock) => {
    let step = 0;
    const chunks = [];
    sock.on("data", (d) => {
      chunks.push(d);
      if (step < steps.length) sock.write(steps[step++]);
    });
    sock.on("end", () => {
      received.push(Buffer.concat(chunks));
      sock.end();
      done();
    });
    sock.write(steps[step++]);
  });
  return new Promise((resolve) => {
    server.listen(0, "127.0.0.1", () => resolve({ server, port: server.address().port, received, finished }));
  });
}

test("sendRcuCommand completes the handshake and sends the key down/up pair", async (t) => {
  const fake = await startFakeRcu();
  t.after(() => fake.server.close());

  const code = 67; // record
  await sendRcuCommand("127.0.0.1", fake.port, code);
  await fake.finished;

  const bytes = fake.received[0];
  const hi = Math.floor(224 + code / 16);
  const lo = code % 16;
  const expected = Buffer.concat([
    Buffer.from("SKY 000.001\n"), // version echoed (12 bytes)
    Buffer.from([1]), // 1 byte of security types echoed
    Buffer.from([0]), // 1 byte of security result echoed
    Buffer.from([4, 1, 0, 0, 0, 0, hi, lo]), // key down
    Buffer.from([4, 0, 0, 0, 0, 0, hi, lo]), // key up
  ]);
  assert.deepEqual(bytes, expected);
});

test("sendRcuCommand rejects with UNREACHABLE when nothing is listening", async () => {
  const server = net.createServer();
  await new Promise((r) => server.listen(0, "127.0.0.1", r));
  const port = server.address().port;
  await new Promise((r) => server.close(r));
  await assert.rejects(sendRcuCommand("127.0.0.1", port, 1), (err) => err.code === "UNREACHABLE");
});
