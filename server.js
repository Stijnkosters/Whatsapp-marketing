/**
 * Drivemax Recovery — Railway app (platte bestandsstructuur)
 * - Dashboard op / (met wachtwoord)
 * - Korte doorstuurlink op /r/:code (publiek, dit is de link achter de knop in het bericht)
 * - Meta-webhook op /webhook (publiek, vangt afmeldingen en mislukte berichten op)
 * - API: /api/overview, /api/settings, /api/run
 * - Cron: elke 5 min een run (bericht gaat dus 15–20 min na verlaten de deur uit)
 */
const express = require("express");
const cron = require("node-cron");
const path = require("path");
const crypto = require("crypto");
const db = require("./db");
const { sanitizeSettings, allowedCountries } = require("./settings");
const {
  runRecovery, getRecovered, getDiscountInfo, webhookStatus, missingConfig, getLastRun, normalizePhone,
} = require("./recovery");

const app = express();
app.set("trust proxy", true);
// De ruwe body bewaren, want de handtekening van Meta gaat over de bytes zoals
// ze binnenkwamen. Na JSON.parse + stringify klopt de hash niet meer.
app.use(express.json({ limit: "1mb", verify: (req, res, buf) => { req.rawBody = buf; } }));

// ---------- Publiek (bewust vóór de login) ----------

// Healthcheck, zodat Railway en Stijn kunnen zien of de app draait. Geen geheimen.
app.get("/health", (req, res) => {
  const last = getLastRun();
  res.json({ ok: true, at: new Date().toISOString(), lastRunAt: last?.at || null, lastRunOk: last ? !last.error : null });
});

// De link uit het WhatsApp-bericht: korte code → eigen Shopify-checkout van de klant (met code erop).
app.get("/r/:code", async (req, res) => {
  try {
    const code = String(req.params.code || "").toLowerCase();
    if (!/^[a-z0-9]{4,12}$/.test(code)) return res.status(404).send("Deze link is niet meer geldig.");
    const url = await db.resolveLink(code);
    if (!url) return res.status(404).send("Deze link is niet meer geldig.");
    res.set("Cache-Control", "no-store");
    res.set("X-Robots-Tag", "noindex");
    // Eerst doorsturen, dan pas tellen: de klant hoeft niet op onze database te wachten.
    res.redirect(302, url);
    db.registerClick(code).catch((e) => console.error("Klik tellen mislukt:", e.message));
  } catch (e) {
    console.error("Doorstuurfout:", e.message);
    res.status(500).send("Er ging iets mis.");
  }
});

// Meta controleert bij het instellen van de webhook eenmalig dit endpoint.
app.get("/webhook", (req, res) => {
  const token = process.env.META_VERIFY_TOKEN;
  if (!token) return res.status(500).send("META_VERIFY_TOKEN niet gezet.");
  if (req.query["hub.mode"] === "subscribe" && req.query["hub.verify_token"] === token) {
    return res.status(200).send(String(req.query["hub.challenge"] || ""));
  }
  res.sendStatus(403);
});

// Alleen berichten met een geldige handtekening van Meta (META_APP_SECRET) tellen.
// Zonder secret weigeren we alles: anders kan iedereen klanten afmelden.
// Pas 200 als de afmelding is opgeslagen; bij een fout 500, dan probeert Meta het opnieuw.
app.post("/webhook", async (req, res) => {
  const status = await webhookStatus(req.rawBody, req.get("x-hub-signature-256"), req.body, process.env.META_APP_SECRET);
  if (status === 503) console.error("META_APP_SECRET niet gezet — webhook geweigerd.");
  if (status === 401) console.error("Webhook met ongeldige handtekening geweigerd.");
  res.sendStatus(status);
});

// ---------- Basic Auth (de rest van de app achter wachtwoord) ----------
const USER = process.env.ADMIN_USER || "stijn";
const PASS = process.env.ADMIN_PASSWORD;
const sameText = (a, b) => {
  const x = crypto.createHash("sha256").update(String(a)).digest();
  const y = crypto.createHash("sha256").update(String(b)).digest();
  return crypto.timingSafeEqual(x, y);
};
// Te veel foute logins vanaf één adres: 15 minuten op slot.
const failedLogins = new Map();
app.use((req, res, next) => {
  if (!PASS) return res.status(500).send("ADMIN_PASSWORD env var niet gezet.");
  const ip = req.ip || "?";
  const f = failedLogins.get(ip);
  if (f && f.n >= 20 && Date.now() - f.at < 15 * 60000) return res.status(429).send("Te veel pogingen, probeer het over 15 minuten opnieuw.");
  const hdr = req.headers.authorization || "";
  const [type, cred] = hdr.split(" ");
  if (type === "Basic" && cred) {
    const decoded = Buffer.from(cred, "base64").toString();
    const i = decoded.indexOf(":");
    if (i > 0 && sameText(decoded.slice(0, i), USER) && sameText(decoded.slice(i + 1), PASS)) {
      failedLogins.delete(ip);
      return next();
    }
    const n = f && Date.now() - f.at < 15 * 60000 ? f.n + 1 : 1;
    failedLogins.set(ip, { n, at: Date.now() });
    if (failedLogins.size > 5000) failedLogins.clear();
  }
  res.set("WWW-Authenticate", 'Basic realm="Drivemax Recovery"');
  res.status(401).send("Login vereist");
});

// Wijzigingen alleen als JSON vanaf het dashboard zelf. Een andere website kan in de browser
// geen JSON-verzoek naar ons sturen zonder toestemming (CORS), en een gewoon formulier wel:
// dat weigeren we hier.
app.use("/api", (req, res, next) => {
  if (req.method !== "GET" && !req.is("application/json")) return res.status(415).json({ error: "Alleen JSON" });
  next();
});

// Dashboard (index.html staat in de root van de repo)
app.get("/", (req, res) => res.sendFile(path.join(__dirname, "index.html")));

// ---------- API ----------

app.get("/api/overview", async (req, res) => {
  try {
    const [settings, stats] = await Promise.all([db.getSettings(), db.getStats()]);
    const missing = missingConfig();
    const [recovered, discount] = await Promise.all([
      getRecovered(settings.discount?.code),
      missing.length
        ? { code: settings.discount?.code || "", ok: false, state: "ERROR", reason: "Shopify nog niet gekoppeld" }
        : getDiscountInfo(settings.discount?.code, settings.discount?.minHoursLeft ?? 24),
    ]);
    res.json({
      settings, stats, recovered, discount,
      config: { missing, webhookSecret: !!process.env.META_APP_SECRET, verifyToken: !!process.env.META_VERIFY_TOKEN },
      allowedCountries: allowedCountries(),
      lastRun: getLastRun(),
      now: new Date().toISOString(),
    });
  } catch (e) {
    res.status(500).json({ error: e.message });
  }
});

app.post("/api/settings", async (req, res) => {
  try {
    const prev = await db.getSettings();
    const s = sanitizeSettings(req.body, prev, normalizePhone);
    await db.saveSettings(s);
    res.json({ ok: true, settings: s });
  } catch (e) {
    res.status(400).json({ error: e.message });
  }
});

// ?dry=1 → proefrun: laat zien wat er verstuurd zou worden, verstuurt niets.
app.post("/api/run", async (req, res) => {
  try {
    const result = await runRecovery({ dryRun: req.query.dry === "1" });
    res.json(result);
  } catch (e) {
    res.status(500).json({ error: e.message });
  }
});

// ---------- Start ----------

const PORT = process.env.PORT || 3000;
(async () => {
  try {
    await db.init();
  } catch (e) {
    console.error("Database-init mislukt:", e.message);
    process.exit(1);
  }
  cron.schedule(
    process.env.CRON_SCHEDULE || "*/5 * * * *",
    () => {
      runRecovery().catch((e) => console.error("Cron fout:", e.message));
    },
    { timezone: "Europe/Amsterdam" }
  );
  app.listen(PORT, () => console.log(`Drivemax Recovery live op poort ${PORT}`));
  subscribeAppToWaba().catch((e) => console.error("WABA-koppeling mislukt:", e.message));
})();

// Meta stuurt webhooks (afmeldingen, mislukte berichten) van een WhatsApp-account alleen naar
// apps die op dat account geabonneerd zijn. Dat doet de app hier zelf met zijn eigen token,
// zodat niemand het token buiten Railway hoeft te gebruiken. Herhalen kan geen kwaad.
async function subscribeAppToWaba() {
  const waba = process.env.META_WABA_ID;
  const token = process.env.META_TOKEN;
  if (!waba || !token) {
    console.log("WABA-koppeling overgeslagen: META_WABA_ID of META_TOKEN ontbreekt.");
    return;
  }
  const version = process.env.META_API_VERSION || "v26.0";
  const res = await fetch(`https://graph.facebook.com/${version}/${encodeURIComponent(waba)}/subscribed_apps`, {
    method: "POST",
    headers: { Authorization: `Bearer ${token}` },
  });
  const body = await res.text();
  if (!res.ok) throw new Error(`Meta ${res.status}: ${body.slice(0, 300)}`);
  console.log("WABA-koppeling gelukt:", body.slice(0, 200));
}
