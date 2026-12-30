"use strict";

// Works out what a Sky Q box is showing right now.
//
// The box's UPnP "SkyPlay" service (port 49153) reports a CurrentURI:
//   xsi://<hex service id>   live TV
//   file://pvr/<hex id>      a recording
// Channel names come from the box's own channel list; programme titles for
// live TV come from Sky's public schedule service, keyed by service id.

const { SkyQ } = require("./skyq");

const UPNP_PORT = 49153;
const UPNP_TIMEOUT_MS = 2000;
const MAX_DESCRIPTIONS = 50;
const SKYPLAY_SERVICE_ID = "urn:nds-com:serviceId:SkyPlay";
const SKYPLAY_SERVICE_TYPE = "urn:schemas-nds-com:service:SkyPlay:2";
const EPG_BASE_URL = "http://atlantis.epgsky.com";
const EPG_TIMEOUT_MS = 5000;
const EPG_UI_APP = "com.bskyb.epgui"; // the normal TV interface, not a real app

const MINUTE = 60 * 1000;
const RESULT_TTL_MS = 5000;
const RETRY_AFTER_MISS_MS = 5 * MINUTE;
const CHANNELS_TTL_MS = 6 * 60 * MINUTE;
const EPG_TTL_MS = 60 * MINUTE;
const EPG_CACHE_MAX = 60;

/* ---------- Parsing (pure) ---------- */

function decodeXml(str) {
  return str
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&quot;/g, '"')
    .replace(/&apos;/g, "'")
    .replace(/&amp;/g, "&");
}

function xmlTag(xml, name) {
  const m = new RegExp(`<(?:\\w+:)?${name}(?:\\s[^>]*)?>([^<]*)</`).exec(xml);
  return m ? decodeXml(m[1].trim()) : null;
}

// Returns the SkyPlay control path from a UPnP device description, or null if
// this description belongs to something else.
function parseControlPath(xml) {
  if (!(xmlTag(xml, "deviceType") || "").includes("SkyControl")) return null;
  for (const [, service] of xml.matchAll(/<service>([\s\S]*?)<\/service>/g)) {
    if (xmlTag(service, "serviceId") === SKYPLAY_SERVICE_ID) return xmlTag(service, "controlURL");
  }
  return null;
}

function parseCurrentUri(uri) {
  const live = /^xsi:\/\/([0-9a-f]+)/i.exec(uri || "");
  if (live) return { kind: "live", sid: String(parseInt(live[1], 16)) };
  const pvr = /^file:\/\/pvr\/([^/?#]+)/i.exec(uri || "");
  if (pvr) return { kind: "recording", pvrid: `P${pvr[1]}` };
  return null;
}

function findProgramme(events, atMs) {
  const at = atMs / 1000;
  const ev = (events || []).find((e) => e.st <= at && at < e.st + e.d);
  if (!ev) return null;
  return {
    title: ev.t || null,
    synopsis: ev.sy || null,
    season: ev.seasonnumber || null,
    episode: ev.episodenumber || null,
    startTime: ev.st * 1000,
    endTime: (ev.st + ev.d) * 1000,
  };
}

function epgDay(ms) {
  return new Date(ms).toISOString().slice(0, 10).replace(/-/g, "");
}

/* ---------- Watcher ---------- */

// Holds the caches, so create one per server. `lookup(box, { recordingsHost })`
// never rejects: problems are reported through the returned `state`:
//   live | recording | app | standby | idle | unavailable | offline
// "unavailable" means the box is up but doesn't offer the SkyPlay service.
function createWatcher({
  makeClient = (host) => new SkyQ({ host }),
  fetchImpl = fetch,
  upnpPort = UPNP_PORT,
  epgBaseUrl = EPG_BASE_URL,
  epgEnabled = true,
  now = Date.now,
} = {}) {
  const controlUrls = new Map();
  const channelLists = new Map();
  const appTitles = new Map();
  const epgDays = new Map();
  const results = new Map();

  async function getText(url, options = {}, timeoutMs = UPNP_TIMEOUT_MS) {
    const res = await fetchImpl(url, { redirect: "error", ...options, signal: AbortSignal.timeout(timeoutMs) });
    const body = await res.text();
    return res.ok ? body : null;
  }

  // Caches load()'s value under `key`; null results are only kept briefly.
  async function cached(map, key, ttl, load) {
    const hit = map.get(key);
    if (hit && now() < hit.expires) return hit.value;
    const value = await load().catch(() => null);
    map.delete(key);
    map.set(key, { value, expires: now() + (value === null ? RETRY_AFTER_MISS_MS : ttl) });
    return value;
  }

  async function findControlUrl(host) {
    const base = `http://${host}:${upnpPort}`;
    for (let i = 0; i < MAX_DESCRIPTIONS; i++) {
      // A connection failure or timeout rejects and ends the scan: the port is
      // shut, so trying the other descriptions would only waste time.
      const xml = await getText(`${base}/description${i}.xml`, { headers: { "User-Agent": "SKYPLUS_skyplus" } });
      const path = xml && parseControlPath(xml);
      if (!path) continue;
      const url = new URL(path, base);
      return url.origin === new URL(base).origin ? url.href : null;
    }
    return null;
  }

  async function soap(controlUrl, method) {
    return getText(controlUrl, {
      method: "POST",
      headers: {
        "Content-Type": 'text/xml; charset="utf-8"',
        SOAPACTION: `"${SKYPLAY_SERVICE_TYPE}#${method}"`,
      },
      body:
        `<s:Envelope xmlns:s="http://schemas.xmlsoap.org/soap/envelope/" s:encodingStyle="http://schemas.xmlsoap.org/soap/encoding/">` +
        `<s:Body><u:${method} xmlns:u="${SKYPLAY_SERVICE_TYPE}"><InstanceID>0</InstanceID></u:${method}></s:Body></s:Envelope>`,
    });
  }

  // null when the box doesn't offer the service or stopped answering it.
  async function getMedia(host) {
    const url = await cached(controlUrls, host, Infinity, () => findControlUrl(host));
    if (!url) return null;
    const [media, transport] = await Promise.all([
      soap(url, "GetMediaInfo").catch(() => null),
      soap(url, "GetTransportInfo").catch(() => null),
    ]);
    if (media === null) {
      controlUrls.delete(host); // may have moved after a reboot; look again next time
      return null;
    }
    return {
      source: parseCurrentUri(xmlTag(media, "CurrentURI")),
      paused: Boolean(transport) && xmlTag(transport, "CurrentTransportState") === "PAUSED_PLAYBACK",
    };
  }

  async function getChannel(client, host, sid) {
    const list = await cached(channelLists, host, CHANNELS_TTL_MS, () => client.getChannels());
    return (list || []).find((c) => c.sid === sid) || null;
  }

  async function getAppTitle(client, host, appId) {
    const titles = await cached(appTitles, host, CHANNELS_TTL_MS, () => client.getAppTitles());
    return (titles && titles[appId]) || appId;
  }

  async function getEpgDay(sid, day) {
    const events = await cached(epgDays, `${sid}/${day}`, EPG_TTL_MS, async () => {
      const body = await getText(
        `${epgBaseUrl}/as/schedule/${day}/${sid}`,
        {
          headers: {
            "x-skyott-territory": "GB",
            "x-skyott-provider": "SKY",
            "x-skyott-proposition": "SKYQ",
          },
        },
        EPG_TIMEOUT_MS
      );
      const data = body && JSON.parse(body);
      return (data && data.schedule && data.schedule[0] && data.schedule[0].events) || null;
    });
    while (epgDays.size > EPG_CACHE_MAX) epgDays.delete(epgDays.keys().next().value);
    return events;
  }

  // Schedule days don't break exactly at midnight, so a programme near the
  // boundary can be listed under a neighbouring day.
  async function getProgramme(sid) {
    if (!epgEnabled) return null;
    const at = now();
    for (const offset of [0, 1, -1]) {
      const events = await getEpgDay(sid, epgDay(at + offset * 24 * 60 * MINUTE));
      if (!events || events.length === 0) return null;
      const programme = findProgramme(events, at);
      if (programme) return programme;
    }
    return null;
  }

  // Minis play recordings held on the main box, so try there first.
  async function getRecording(client, host, recordingsHost, pvrid) {
    const clients = recordingsHost && recordingsHost !== host ? [makeClient(recordingsHost), client] : [client];
    for (const c of clients) {
      const rec = await c.getRecordingDetails(pvrid).catch(() => null);
      if (rec) return rec;
    }
    return null;
  }

  async function inspect(host, recordingsHost) {
    const client = makeClient(host);
    const system = await client.getSystemInformation().catch(() => null);
    if (!system) return { state: "offline" };
    if (system.activeStandby === true) return { state: "standby" };

    const [appId, media] = await Promise.all([client.getActiveApp().catch(() => null), getMedia(host)]);
    // While an app is open the tuner's CurrentURI can be stale, so the app wins.
    if (appId && appId !== EPG_UI_APP) {
      return { state: "app", title: await getAppTitle(client, host, appId) };
    }
    if (!media) return { state: "unavailable" };
    if (!media.source) return { state: "idle" };

    const { kind, sid, pvrid } = media.source;
    if (kind === "live") {
      const [channel, programme] = await Promise.all([getChannel(client, host, sid), getProgramme(sid)]);
      return {
        state: "live",
        paused: media.paused,
        channel: channel ? channel.name : null,
        channelNumber: channel ? channel.number : null,
        ...programme,
      };
    }
    const rec = await getRecording(client, host, recordingsHost, pvrid);
    return {
      state: "recording",
      paused: media.paused,
      channel: rec ? rec.channel || null : null,
      title: rec ? rec.title || null : null,
      synopsis: rec ? rec.synopsis || null : null,
      season: rec ? rec.season || null : null,
      episode: rec ? rec.episode || null : null,
    };
  }

  // Briefly shares one lookup between browser tabs polling the same box.
  function lookup(host, { recordingsHost } = {}) {
    const key = `${host}|${recordingsHost || ""}`;
    const hit = results.get(key);
    if (hit && now() < hit.expires) return hit.promise;
    const entry = { expires: Infinity };
    entry.promise = inspect(host, recordingsHost)
      .catch(() => ({ state: "unavailable" }))
      .finally(() => {
        entry.expires = now() + RESULT_TTL_MS;
      });
    results.set(key, entry);
    return entry.promise;
  }

  return { lookup };
}

module.exports = { createWatcher, parseControlPath, parseCurrentUri, findProgramme };
