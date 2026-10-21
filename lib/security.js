"use strict";

const STATE_CHANGING = new Set(["POST", "PUT", "PATCH", "DELETE"]);

// CSRF guard. State-changing requests must either come from a page on this
// same host (Origin, or failing that Referer, matches the Host header), or —
// when the client sends neither header, as curl and Home Assistant do — carry
// an X-Requested-With header. Browsers can't add that header cross-site
// without a CORS preflight, which this server never approves.
function sameOriginGuard(req, res, next) {
  if (!STATE_CHANGING.has(req.method)) return next();

  const host = (req.headers.host || "").toLowerCase();
  const source = req.headers.origin || req.headers.referer;

  if (source) {
    let sourceHost = null;
    try {
      sourceHost = new URL(source).host.toLowerCase();
    } catch {
      sourceHost = null; // includes Origin: null
    }
    if (host && sourceHost === host) return next();
  } else if (req.headers["x-requested-with"]) {
    return next();
  }

  res.status(403).json({ error: "Cross-site request blocked", code: "CSRF" });
}

module.exports = { sameOriginGuard };
