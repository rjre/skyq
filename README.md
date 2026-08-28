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
  a recording to the box's own recycle bin (recoverable from the box itself
  until it's purged), matching how the Sky Q UI's delete works.

## Notes

- The box must be powered on (standby is fine — its network interface stays
  up) and reachable on your LAN.
- These endpoints aren't officially documented by Sky and could change with a
  firmware update.
