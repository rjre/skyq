# Sky Q Control Room

A small local dashboard for controlling a Sky Q box and managing its recordings,
running as a Node.js server on your own network.

It talks directly to two unofficial, reverse-engineered interfaces the box
exposes on your LAN — there's no cloud account or official API involved:

- **`http://<box-ip>:9006/as/...`** — a JSON REST API used for system info,
  storage quota, and the PVR (recordings) list/delete.
- **TCP port `49160`** — the "RCU over IP" protocol used to simulate physical
  remote-control button presses.

Because it needs to reach a device on your home network, this runs as a local
app rather than a hosted web page.

## Run it

```
npm install
npm start
```

Then open `http://localhost:4200`. On first run, use **Settings** to enter
your box's IP address (or click **Auto-discover** to scan your local subnet
for it — your box's IP is also visible in the Sky Q on-screen menu under
Settings → Setup → About).

## What it can do

- **Remote control** — the full button set (navigation, transport, channel,
  colour keys, numeric keypad) sent straight to the box.
- **Recordings** — browse, search, and filter what's recorded, scheduled, or
  currently recording, with storage usage shown in the header. Deleting moves
  a recording to the box's own recycle bin, matching how the Sky Q UI's delete
  works. The **Recycle bin** tab lists deleted recordings with **Restore** and
  **Erase now** (permanent; click twice to confirm).
- **Auto-rediscovery** — if the box stops answering (e.g. its DHCP address
  changed), the server rescans your subnet (sized from the interface netmask,
  never wider than a /22, private ranges only) at most once every 10 minutes
  and switches to the box if exactly one is found. Set `AUTO_REDISCOVER=off`
  to disable, or `REDISCOVER_INTERVAL_MINUTES` to change the rate limit.
- **Alerts (optional)** — set `NTFY_TOPIC` (and `NTFY_URL` for a self-hosted
  [ntfy](https://ntfy.sh) server, `NTFY_TOKEN` if it needs auth) to get a push
  when storage reaches `ALERT_QUOTA_PERCENT` (default 90) or a new recording
  fails. Checked every `ALERT_INTERVAL_MINUTES` (default 15).

## API callers and CSRF

State-changing requests (`POST` etc.) are rejected unless their `Origin` /
`Referer` matches the dashboard's own host, or — for scripts that send neither,
such as curl or Home Assistant — they include an `X-Requested-With` header:

```
curl -X POST -H 'X-Requested-With: curl' http://<dashboard>:4200/api/remote/pause
```

The box address saved in Settings must be a private IPv4 address
(10.x, 172.16–31.x or 192.168.x).

## Tests

```
npm test
```

Uses `node:test` with local fakes only (a stub REST server and a fake RCU
socket on 127.0.0.1); nothing talks to a real box or scans the network.

## Notes

- The box must be powered on (standby is fine — its network interface stays
  up) and reachable on your LAN.
- These endpoints aren't officially documented by Sky and could change with a
  firmware update.
