/**
 * Koppeling met Drivemax HQ (server naar server). HQ toont het dashboard van deze app als eigen pagina
 * (APPS › WhatsApp) en gebruikt de API hier met een gedeeld geheim in de header X-HQ-Sleutel.
 *
 * - Dicht (503) zolang HQ_SLEUTEL ontbreekt, korter is dan 32 tekens of gelijk is aan ADMIN_PASSWORD.
 * - Vergelijking in constante tijd (sha256 van beide kanten + timingSafeEqual, zelfde patroon als Basic Auth).
 * - Rate limit op mislukte pogingen: 20 per IP en 200 in totaal per 15 minuten (daarna 429). De totaalgrens
 *   werkt ook als het IP-adres vervalst is.
 * - Alleen de routes die server.js hier expliciet toestaat (HQ_ROUTES); al het andere onder /hq/api geeft 404.
 */
const crypto = require("crypto");

const MIN_LENGTE = 32;

function sleutelBruikbaar(sleutel, adminPassword) {
  return typeof sleutel === "string" && sleutel.length >= MIN_LENGTE && sleutel !== String(adminPassword || "");
}

const sha = (s) => crypto.createHash("sha256").update(String(s)).digest();
const zelfde = (a, b) => crypto.timingSafeEqual(sha(a), sha(b));

function maakHqPoort({ sleutel, adminPassword, now = () => Date.now(), perIp = 20, totaal = 200, vensterMs = 15 * 60e3 } = {}) {
  const actief = sleutelBruikbaar(sleutel, adminPassword);
  const perAdres = new Map();
  let alle = [];
  const vers = (lijst, t) => lijst.filter((x) => t - x < vensterMs);

  function poort(req, res, next) {
    res.set("Cache-Control", "no-store");
    if (!actief) return res.status(503).json({ error: "Koppeling met HQ staat uit (HQ_SLEUTEL ontbreekt of is te kort)" });
    const t = now();
    const ip = req.ip || "?";
    alle = vers(alle, t);
    const eigen = vers(perAdres.get(ip) || [], t);
    if (eigen.length) perAdres.set(ip, eigen);
    else perAdres.delete(ip);
    if (eigen.length >= perIp || alle.length >= totaal) {
      res.set("Retry-After", "900");
      return res.status(429).json({ error: "Te veel pogingen" });
    }
    const gegeven = req.get("x-hq-sleutel");
    if (typeof gegeven === "string" && gegeven.length > 0 && gegeven.length <= 512 && zelfde(gegeven, sleutel)) return next();
    if (perAdres.size >= 5000) perAdres.clear();
    perAdres.set(ip, eigen.concat(t));
    alle.push(t);
    return res.status(401).json({ error: "Niet toegestaan" });
  }
  poort.actief = actief;
  return poort;
}

module.exports = { maakHqPoort, sleutelBruikbaar, MIN_LENGTE };
