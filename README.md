# Sky Q Control Room

A small local dashboard for controlling a Sky Q box and managing its recordings,
running as a Node.js server on your own network.

It talks directly to three unofficial, reverse-engineered interfaces the box
exposes on your LAN — there's no cloud account or official API involved:

- **`http://<box-ip>:9006/as/...`** — a JSON REST API used for system info,
  storage quota, and the PVR (recordings) list/delete.
- **TCP port `49160`** — the "RCU over IP" protocol used to simulate physical
  remote-control button presses.
- **TCP port `49153`** — a UPnP service (`SkyPlay`) that reports what the box
  is playing.

Programme titles for live TV are looked up online: see **Now watching** below.

Because it needs to reach a device on your home network, this runs as a local
app rather than a hosted web page.

## Run it

```
npm install
npm start
```

Then open `http://localhost:4200`. On first run it scans your network
and adds every box it finds. If that fails, enter your main box's IP address in
**Settings** (it's shown in the Sky Q on-screen menu under Settings → Setup →
About).

## What it can do

- **Remote control** — the full button set (navigation, transport, channel,
  colour keys, numeric keypad) sent straight to the box.
- **Autoscan** — one click scans the network and saves every box it finds. Names
  you've set are kept, even if a box's address changed, and boxes that don't
  answer stay listed. It also runs by itself the first time you open the
  dashboard.
- **Now watching** — a card per box showing the live channel and programme, the
  recording, or the app on screen. **Autoscan** adds Sky Q Minis, and you can
  name them under **Settings → Other boxes**. The remote, recordings and alerts
  keep using the main box.
  - Programme titles come from Sky's online TV guide
    (`atlantis.epgsky.com`, UK listings), which is sent the channel's ID and the
    date. Set `EPG_LOOKUP=off` to stop that and show the channel name only.
  - Apps show the app's name, not what's playing inside it.
  - If live TV has been rewound, the card shows what's being broadcast now.
  - Some main-box firmware is reported to block port 49153. The card then says
    the box doesn't share what it's playing.
  - Auto-rediscovery only follows the main box. If a Mini's address changes,
    click **Autoscan** to pick it up.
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
