"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const http = require("node:http");
const { createWatcher, parseControlPath, parseCurrentUri, findProgramme } = require("../lib/watching");
const { SkyQ } = require("../lib/skyq");

const NOW = Date.UTC(2026, 0, 15, 20, 30);
const START = Date.UTC(2026, 0, 15, 20, 0) / 1000;
const EVENTS = [{ st: START, d: 3600, t: "The News", sy: "Headlines", seasonnumber: 2, episodenumber: 0 }];

const description = (deviceType, serviceId) => `<?xml version="1.0"?><root><device>
  <deviceType>${deviceType}</deviceType><serviceList>
  <service><serviceId>urn:nds-com:serviceId:Other</serviceId><controlURL>/wrong</controlURL></service>
  <service><serviceId>${serviceId}</serviceId><controlURL>/control/play</controlURL></service>
  </serviceList></device></root>`;
const SKY_CONTROL = description("urn:schemas-nds-com:device:SkyControl:2", "urn:nds-com:serviceId:SkyPlay");

// One local server stands in for the UPnP port and the online schedule.
async function startFake(t, opts = {}) {
  const fake = { uri: "xsi://7D2", transport: "PLAYING", events: EVENTS, requests: [], upnp: true, ...opts };
  const server = http.createServer((req, res) => {
    fake.requests.push(req.url);
    const send = (body) => res.end(body);
    if (req.url.startsWith("/as/schedule/")) {
      return send(JSON.stringify({ schedule: [{ events: fake.events }] }));
    }
    if (fake.upnp && req.url === "/description2.xml") return send(SKY_CONTROL);
    if (fake.upnp && req.url === "/control/play" && req.method === "POST") {
      return send(
        /#GetMediaInfo"$/.test(req.headers.soapaction)
          ? `<s:Envelope><s:Body><u:GetMediaInfoResponse><CurrentURI>${fake.uri}</CurrentURI></u:GetMediaInfoResponse></s:Body></s:Envelope>`
          : `<s:Envelope><CurrentTransportState>${fake.transport}</CurrentTransportState></s:Envelope>`
      );
    }
    res.writeHead(404).end();
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  t.after(() => server.close());
  fake.port = server.address().port;
  return fake;
}

function makeWatcher(fake, clientOverrides = {}, watcherOptions = {}) {
  const clients = [];
  const watcher = createWatcher({
    upnpPort: fake.port,
    epgBaseUrl: `http://127.0.0.1:${fake.port}`,
    now: () => NOW,
    makeClient: (host) => {
      clients.push(host);
      return {
        getSystemInformation: async () => ({ activeStandby: false }),
        getActiveApp: async () => "com.bskyb.epgui",
        getChannels: async () => [{ sid: "2002", number: "101", name: "BBC One" }],
        getAppTitles: async () => ({ "com.example.app": "Example" }),
        getRecordingDetails: async () => null,
        ...clientOverrides,
      };
    },
    ...watcherOptions,
  });
  return { watcher, clients };
}

test("parseControlPath only accepts SkyPlay on a SkyControl device", () => {
  assert.equal(parseControlPath(SKY_CONTROL), "/control/play");
  assert.equal(parseControlPath(description("urn:x:SkyServe:2", "urn:nds-com:serviceId:SkyPlay")), null);
  assert.equal(parseControlPath(description("urn:x:SkyControl:2", "urn:x:Else")), null);
});

test("parseCurrentUri recognises live TV, recordings and nothing", () => {
  assert.deepEqual(parseCurrentUri("xsi://7D2"), { kind: "live", sid: "2002" });
  assert.deepEqual(parseCurrentUri("file://pvr/2900001A"), { kind: "recording", pvrid: "P2900001A" });
  assert.equal(parseCurrentUri(""), null);
  assert.equal(parseCurrentUri(null), null);
});

test("findProgramme treats the end time as belonging to the next programme", () => {
  assert.equal(findProgramme(EVENTS, START * 1000).title, "The News");
  assert.equal(findProgramme(EVENTS, (START + 3600) * 1000), null);
});

test("live TV gives channel and programme", async (t) => {
  const fake = await startFake(t, { transport: "PAUSED_PLAYBACK" });
  const { watcher } = makeWatcher(fake);
  assert.deepEqual(await watcher.lookup("127.0.0.1"), {
    state: "live",
    paused: true,
    channel: "BBC One",
    channelNumber: "101",
    title: "The News",
    synopsis: "Headlines",
    season: 2,
    episode: null,
    startTime: START * 1000,
    endTime: (START + 3600) * 1000,
  });
  assert.ok(fake.requests.includes("/as/schedule/20260115/2002"));
});

test("epgEnabled: false makes no schedule request", async (t) => {
  const fake = await startFake(t);
  const { watcher } = makeWatcher(fake, {}, { epgEnabled: false });
  const r = await watcher.lookup("127.0.0.1");
  assert.equal(r.channel, "BBC One");
  assert.equal(r.title, undefined);
  assert.ok(!fake.requests.some((u) => u.startsWith("/as/schedule/")));
});

test("a recording is looked up on the main box", async (t) => {
  const fake = await startFake(t, { uri: "file://pvr/29000001" });
  const ids = [];
  const { watcher, clients } = makeWatcher(fake, {
    getRecordingDetails: async (id) => (ids.push(id), { title: "Film", channel: "Sky Cinema" }),
  });
  const r = await watcher.lookup("127.0.0.1", { recordingsHost: "192.168.1.50" });
  assert.equal(r.state, "recording");
  assert.equal(r.title, "Film");
  assert.deepEqual(ids, ["P29000001"]);
  assert.deepEqual(clients, ["127.0.0.1", "192.168.1.50"]);
});

test("an open app wins over the tuner's URI", async (t) => {
  const { watcher } = makeWatcher(await startFake(t), { getActiveApp: async () => "com.example.app" });
  assert.deepEqual(await watcher.lookup("127.0.0.1"), { state: "app", title: "Example" });
});

test("offline, standby, idle and unavailable states", async (t) => {
  const fake = await startFake(t, { uri: "" });
  const stateWith = async (f, overrides) => (await makeWatcher(f, overrides).watcher.lookup("127.0.0.1")).state;
  assert.equal(await stateWith(fake, { getSystemInformation: () => Promise.reject(new Error("no")) }), "offline");
  assert.equal(await stateWith(fake, { getSystemInformation: async () => ({ activeStandby: true }) }), "standby");
  assert.equal(await stateWith(fake), "idle");
  assert.equal(await stateWith(await startFake(t, { upnp: false })), "unavailable");
  assert.equal(await stateWith({ port: 1 }), "unavailable"); // refused connection
});

test("overlapping lookups of one box share a single query", async (t) => {
  const fake = await startFake(t);
  const { watcher } = makeWatcher(fake);
  await Promise.all([watcher.lookup("127.0.0.1"), watcher.lookup("127.0.0.1")]);
  assert.equal(fake.requests.filter((u) => u === "/control/play").length, 2); // media + transport
});

test("getChannels and getAppTitles read the box's own lists", async (t) => {
  const bodies = {
    "/as/system/deviceinformation": { bouquet: 4101, subbouquet: 1 },
    "/as/services/4101/1": { services: [{ sid: 2002, c: "101", t: "BBC One" }] },
    "/as/apps": { apps: [{ appId: "a", title: "A" }] },
  };
  const server = http.createServer((req, res) => res.end(JSON.stringify(bodies[req.url])));
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  t.after(() => server.close());
  const client = new SkyQ({ host: "127.0.0.1", jsonPort: server.address().port });
  assert.deepEqual(await client.getChannels(), [{ sid: "2002", number: "101", name: "BBC One" }]);
  assert.deepEqual(await client.getAppTitles(), { a: "A" });
});
