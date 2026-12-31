"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const http = require("node:http");
const { createApp } = require("../server");
const { SkyQError } = require("../lib/skyq");

// Stubbed SkyQ client: records calls, never touches the network.
function makeStubClient(calls, { unreachable = false } = {}) {
  const fail = () => Promise.reject(new SkyQError("Could not reach box", "UNREACHABLE"));
  return {
    getSystemInformation: () => (unreachable ? fail() : Promise.resolve({ hardwareModel: "ES240" })),
    getQuota: () => Promise.resolve({ max: 100, used: 50, percentUsed: 50 }),
    getActiveApp: () => Promise.resolve(null),
    getRecordings: (opts) => {
      calls.push(["getRecordings", opts]);
      return Promise.resolve([]);
    },
    deleteRecording: (id) => (calls.push(["delete", id]), Promise.resolve(true)),
    undeleteRecording: (id) => (calls.push(["undelete", id]), Promise.resolve(true)),
    eraseRecording: (id) => (calls.push(["erase", id]), Promise.resolve(true)),
    press: (b) => (unreachable ? fail() : (calls.push(["press", b]), Promise.resolve())),
  };
}

async function startApp(t, opts = {}) {
  let config = { host: "192.168.1.50" };
  const calls = [];
  let unreachableCount = 0;
  const app = createApp({
    getConfig: () => config,
    setConfig: (c) => (config = c),
    makeClient: () => makeStubClient(calls, opts),
    discover: async () => opts.found || [],
    onUnreachable: () => unreachableCount++,
    watcher: { lookup: async (host, o) => ({ state: "idle", askedFor: [host, o.recordingsHost] }) },
  });
  const server = await new Promise((resolve) => {
    const s = app.listen(0, "127.0.0.1", () => resolve(s));
  });
  t.after(() => server.close());
  return {
    port: server.address().port,
    calls,
    getConfig: () => config,
    unreachableCount: () => unreachableCount,
  };
}

function request(port, method, path, { headers = {}, body } = {}) {
  return new Promise((resolve, reject) => {
    const payload = body === undefined ? null : JSON.stringify(body);
    const req = http.request(
      {
        host: "127.0.0.1",
        port,
        method,
        path,
        headers: {
          ...(payload ? { "Content-Type": "application/json", "Content-Length": Buffer.byteLength(payload) } : {}),
          ...headers,
        },
      },
      (res) => {
        let data = "";
        res.on("data", (c) => (data += c));
        res.on("end", () => {
          let json = null;
          try {
            json = JSON.parse(data);
          } catch {
            /* not json */
          }
          resolve({ status: res.statusCode, body: json });
        });
      }
    );
    req.on("error", reject);
    if (payload) req.write(payload);
    req.end();
  });
}

/* ---------- CSRF ---------- */

test("CSRF: same-origin POST is allowed", async (t) => {
  const s = await startApp(t);
  const r = await request(s.port, "POST", "/api/remote/select", {
    headers: { Origin: `http://127.0.0.1:${s.port}` },
  });
  assert.equal(r.status, 200);
  assert.deepEqual(s.calls, [["press", "select"]]);
});

test("CSRF: cross-origin POST is rejected even with X-Requested-With", async (t) => {
  const s = await startApp(t);
  for (const origin of ["http://evil.example", `http://127.0.0.1:${s.port + 1}`, "null"]) {
    const r = await request(s.port, "POST", "/api/remote/power", {
      headers: { Origin: origin, "X-Requested-With": "skyq-dashboard" },
    });
    assert.equal(r.status, 403, origin);
    assert.equal(r.body.code, "CSRF");
  }
  assert.deepEqual(s.calls, []);
});

test("CSRF: Referer is used when Origin is absent", async (t) => {
  const s = await startApp(t);
  const ok = await request(s.port, "POST", "/api/recordings/P1/delete", {
    headers: { Referer: `http://127.0.0.1:${s.port}/` },
  });
  assert.equal(ok.status, 200);
  const bad = await request(s.port, "POST", "/api/recordings/P1/erase", {
    headers: { Referer: "http://evil.example/page" },
  });
  assert.equal(bad.status, 403);
  assert.deepEqual(s.calls, [["delete", "P1"]]);
});

test("CSRF: header-less callers need X-Requested-With", async (t) => {
  const s = await startApp(t);
  const blocked = await request(s.port, "POST", "/api/remote/home");
  assert.equal(blocked.status, 403);
  const allowed = await request(s.port, "POST", "/api/remote/home", { headers: { "X-Requested-With": "curl" } });
  assert.equal(allowed.status, 200);
});

test("CSRF: GET requests are not affected", async (t) => {
  const s = await startApp(t);
  const r = await request(s.port, "GET", "/api/config", { headers: { Origin: "http://evil.example" } });
  assert.equal(r.status, 200);
  assert.equal(r.body.host, "192.168.1.50");
});

test("CSRF: cross-origin config change is blocked", async (t) => {
  const s = await startApp(t);
  const r = await request(s.port, "POST", "/api/config", {
    headers: { Origin: "http://evil.example" },
    body: { host: "192.168.1.66" },
  });
  assert.equal(r.status, 403);
  assert.equal(s.getConfig().host, "192.168.1.50");
});

/* ---------- Config validation ---------- */

test("POST /api/config accepts private IPv4 hosts", async (t) => {
  const s = await startApp(t);
  for (const host of ["10.0.0.5", "172.20.1.1", " 192.168.0.9 "]) {
    const r = await request(s.port, "POST", "/api/config", {
      headers: { "X-Requested-With": "test" },
      body: { host },
    });
    assert.equal(r.status, 200, host);
    assert.equal(s.getConfig().host, host.trim());
  }
});

test("POST /api/config rejects non-private or malformed hosts with 400", async (t) => {
  const s = await startApp(t);
  for (const host of ["8.8.8.8", "127.0.0.1", "172.32.0.1", "evil.example.com", "192.168.1.1/x", "", 42]) {
    const r = await request(s.port, "POST", "/api/config", {
      headers: { "X-Requested-With": "test" },
      body: { host },
    });
    assert.equal(r.status, 400, String(host));
    assert.equal(r.body.code, "BAD_HOST");
  }
  assert.equal(s.getConfig().host, "192.168.1.50");
});

/* ---------- Recycle bin and unreachable hook ---------- */

test("GET /api/recordings passes status=deleted through to the client", async (t) => {
  const s = await startApp(t);
  const r = await request(s.port, "GET", "/api/recordings?status=deleted");
  assert.equal(r.status, 200);
  assert.deepEqual(s.calls, [["getRecordings", { status: "deleted" }]]);
});

test("undelete and erase routes call the client", async (t) => {
  const s = await startApp(t);
  const headers = { "X-Requested-With": "test" };
  assert.equal((await request(s.port, "POST", "/api/recordings/P4/undelete", { headers })).status, 200);
  assert.equal((await request(s.port, "POST", "/api/recordings/P4/erase", { headers })).status, 200);
  assert.deepEqual(s.calls, [
    ["undelete", "P4"],
    ["erase", "P4"],
  ]);
});

test("UNREACHABLE errors trigger the rediscovery hook", async (t) => {
  const s = await startApp(t, { unreachable: true });
  const status = await request(s.port, "GET", "/api/status");
  assert.equal(status.body.online, false);
  const press = await request(s.port, "POST", "/api/remote/up", { headers: { "X-Requested-With": "test" } });
  assert.equal(press.status, 503);
  assert.equal(s.unreachableCount(), 2);
});

/* ---------- Multiple boxes ---------- */

test("extra boxes are saved, kept on host-only updates, and listed by /api/watching", async (t) => {
  const s = await startApp(t);
  const post = (body) => request(s.port, "POST", "/api/config", { headers: { "X-Requested-With": "test" }, body });

  const boxes = [{ name: " Bedroom ", host: "192.168.1.51" }];
  assert.equal((await post({ host: "192.168.1.50", name: "Lounge", boxes })).status, 200);
  assert.equal((await post({ host: "192.168.1.52" })).status, 200);
  assert.deepEqual(s.getConfig(), {
    host: "192.168.1.52",
    name: "Lounge",
    boxes: [{ name: "Bedroom", host: "192.168.1.51" }],
  });

  const { body } = await request(s.port, "GET", "/api/watching");
  assert.deepEqual(body.boxes, [
    { name: "Lounge", host: "192.168.1.52", main: true, state: "idle", askedFor: ["192.168.1.52", "192.168.1.52"] },
    { name: "Bedroom", host: "192.168.1.51", main: false, state: "idle", askedFor: ["192.168.1.51", "192.168.1.52"] },
  ]);
});

test("bad or duplicate extra boxes are rejected without saving", async (t) => {
  const s = await startApp(t);
  for (const boxes of ["x", [null], [{ host: "8.8.8.8" }], [{ host: "192.168.1.50" }]]) {
    const r = await request(s.port, "POST", "/api/config", {
      headers: { "X-Requested-With": "test" },
      body: { host: "192.168.1.50", boxes },
    });
    assert.equal(r.status, 400, JSON.stringify(boxes));
    assert.equal(r.body.code, "BAD_BOXES");
  }
  assert.deepEqual(s.getConfig(), { host: "192.168.1.50" });
});

test("autoscan saves every box found, and later saves keep the device IDs", async (t) => {
  const found = [
    { ip: "192.168.1.50", id: "M", name: "Sky Q Box", mini: false },
    { ip: "192.168.1.51", id: "A", name: "Sky Q Mini 1", mini: true },
  ];
  const s = await startApp(t, { found });
  const headers = { "X-Requested-With": "test" };
  const r = await request(s.port, "POST", "/api/autoscan", { headers });
  assert.equal(r.status, 200);
  const boxes = [{ name: "Sky Q Mini 1", host: "192.168.1.51" }];
  assert.deepEqual(r.body, {
    config: { host: "192.168.1.50", name: "", boxes },
    found: 2,
    added: ["Sky Q Mini 1"],
    moved: [],
    missing: [],
  });

  boxes[0].name = "Bedroom";
  await request(s.port, "POST", "/api/config", { headers, body: { host: "192.168.1.50", boxes } });
  assert.deepEqual(s.getConfig(), {
    host: "192.168.1.50",
    hostId: "M",
    boxes: [{ name: "Bedroom", host: "192.168.1.51", id: "A" }],
  });
});

test("autoscan that finds nothing leaves the config alone", async (t) => {
  const s = await startApp(t);
  const r = await request(s.port, "POST", "/api/autoscan", { headers: { "X-Requested-With": "test" } });
  assert.equal(r.body.found, 0);
  assert.deepEqual(s.getConfig(), { host: "192.168.1.50" });
});
