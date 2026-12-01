/**
 * Komt een verzoek van het dashboard zelf (zelfde website)? Bescherming tegen CSRF: een andere website
 * kan de browser van Stijn (die al ingelogd is) een verzoek naar de app laten sturen. De browser zet dan
 * zelf Sec-Fetch-Site ("cross-site") en Origin (die andere website); een pagina kan die niet vervalsen.
 * Geen afhankelijkheden, zodat de tests dit zonder server kunnen laden.
 */
function isSameOrigin({ secFetchSite, origin, host, forwardedHost } = {}) {
  // Moderne browsers: Sec-Fetch-Site zegt het meteen.
  if (secFetchSite) return String(secFetchSite).toLowerCase() === "same-origin";
  // Oudere browsers: Origin moet dezelfde host hebben als waar het verzoek binnenkwam.
  if (!origin) return false;
  let o;
  try {
    o = new URL(String(origin));
  } catch {
    return false;
  }
  if (o.protocol !== "https:" && o.protocol !== "http:") return false;
  const hosts = [host, ...String(forwardedHost || "").split(",")]
    .map((h) => String(h || "").trim().toLowerCase())
    .filter(Boolean);
  return hosts.includes(o.host.toLowerCase());
}

/** Zelfde controle op een Express-verzoek. */
function sameOriginRequest(req) {
  return isSameOrigin({
    secFetchSite: req.get("sec-fetch-site"),
    origin: req.get("origin"),
    host: req.get("host"),
    forwardedHost: req.get("x-forwarded-host"),
  });
}

module.exports = { isSameOrigin, sameOriginRequest };
