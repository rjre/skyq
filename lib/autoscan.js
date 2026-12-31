"use strict";

// Pure merge of a network scan into the saved config, used by Autoscan.
//
// `found` is discover()'s output: [{ ip, id, name, mini }]. Saved boxes are
// matched by device ID, so one that changed address keeps its name; boxes saved
// before IDs were recorded are matched by address. Boxes that didn't answer
// are kept, since they may just be switched off.
function mergeScan(config, found, { maxBoxes = 10 } = {}) {
  const added = [];
  const moved = [];
  const missing = [];
  const unclaimed = new Set(found);

  function claim(match) {
    const box = [...unclaimed].find(match);
    if (box) unclaimed.delete(box);
    return box || null;
  }
  const claimSaved = (id, host, extra = () => true) =>
    (id && claim((f) => f.id === id && extra(f))) ||
    claim((f) => f.ip === host && (!id || !f.id) && extra(f));

  // Claim saved boxes before looking for a replacement main box, so the main
  // box can never be swapped for one that's already listed.
  const notMini = (f) => !f.mini;
  let main = config.host ? claimSaved(config.hostId, config.host, notMini) : null;
  const extras = (config.boxes || []).map((box) => ({ box, hit: claimSaved(box.id, box.host) }));
  if (!main) {
    const spare = [...unclaimed].filter(notMini);
    if (spare.length === 1 || (spare.length > 1 && !config.host)) {
      main = spare[0];
      unclaimed.delete(main);
    }
  }

  const next = { ...config };
  const mainName = config.name || "Main box";
  if (main) {
    if (!config.host) added.push(mainName);
    else if (main.ip !== config.host) moved.push(mainName);
    next.host = main.ip;
    if (main.id) next.hostId = main.id;
    else delete next.hostId;
  } else if (config.host) {
    missing.push(mainName);
  } else {
    // Everything else hangs off the main box, so there's nothing to save yet.
    return { config, added, moved, missing };
  }

  const boxes = [];
  const absent = [];
  for (const { box, hit } of extras) {
    if (!hit) {
      absent.push(box);
      continue;
    }
    // A name that's just the old address was never chosen by anyone.
    const name = box.name && box.name !== box.host ? box.name : hit.name || hit.ip;
    if (hit.ip !== box.host) moved.push(name);
    boxes.push({ name, host: hit.ip, ...(hit.id ? { id: hit.id } : {}) });
  }
  const used = new Set([next.host, ...found.map((f) => f.ip)]);
  for (const box of absent) {
    // Its old address now belongs to another box, so the entry is useless.
    if (used.has(box.host)) continue;
    missing.push(box.name || box.host);
    boxes.push(box);
  }
  for (const f of unclaimed) {
    if (f.ip === next.host || boxes.length >= maxBoxes) continue;
    const name = f.name || f.ip;
    added.push(name);
    boxes.push({ name, host: f.ip, ...(f.id ? { id: f.id } : {}) });
  }
  next.boxes = boxes;
  return { config: next, added, moved, missing };
}

module.exports = { mergeScan };
