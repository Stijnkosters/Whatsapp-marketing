/**
 * Drivemax Recovery — Railway app (platte bestandsstructuur)
 * - Dashboard op / (met wachtwoord)
 * - Korte doorstuurlink op /r/:code (publiek, dit is de link in het bericht)
 * - Meta-webhook op /webhook (publiek, vangt afmeldingen op)
 * - API: /api/overview, /api/settings, /api/run
 * - Cron: elke 15 min recovery-run
 */
const express = require("express");
const cron = require("node-cron");
const crypto = require("crypto");
const path = require("path");
const db = require("./db");
const { runRecovery, getRecovered, handleWebhook } = require("./recovery");

const app = express();
app.set("trust proxy", true);
// De ruwe body bewaren, want de handtekening van Meta gaat over de bytes zoals
// ze binnenkwamen. Na JSON.parse + stringify klopt de hash niet meer.
app.use(express.json({ verify: (req, res, buf) => { req.rawBody = buf; } }));

// ---------- Publiek (bewust vóór de login) ----------

// Healthcheck, zodat Railway en jij kunnen zien of de app draait.
app.get("/health", (req, res) => res.json({ ok: true, at: new Date().toISOString() }));

// De link uit het WhatsApp-bericht: korte code → echte Shopify-checkout.
app.get("/r/:code", async (req, res) => {
  try {
    const code = String(req.params.code || "").toLowerCase();
    const url = await db.resolveLink(code);
    if (!url) return res.status(404).send("Deze link is niet meer geldig.");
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

// Controleert dat een webhook-call echt van Meta komt en niet van iemand anders
// die zomaar klanten kan afmelden.
function signatureOk(req) {
  const secret = process.env.META_APP_SECRET;
  if (!secret) return null; // niet geconfigureerd
  const header = req.get("x-hub-signature-256") || "";
  const expected =
    "sha256=" + crypto.createHmac("sha256", secret).update(req.rawBody || Buffer.alloc(0)).digest("hex");
  const a = Buffer.from(header);
  const b = Buffer.from(expected);
  return a.length === b.length && crypto.timingSafeEqual(a, b);
}

app.post("/webhook", async (req, res) => {
  const ok = signatureOk(req);
  if (ok === false) {
    console.error("Webhook met ongeldige handtekening geweigerd.");
    return res.sendStatus(401);
  }
  if (ok === null) console.warn("META_APP_SECRET niet gezet — webhook wordt niet geverifieerd.");
  // Meteen 200, anders blijft Meta het opnieuw proberen en zet hij de webhook uit.
  res.sendStatus(200);
  try {
    await handleWebhook(req.body);
  } catch (e) {
    console.error("Webhook-fout:", e.message);
  }
});

// ---------- Basic Auth (de rest van de app achter wachtwoord) ----------
const USER = process.env.ADMIN_USER || "stijn";
const PASS = process.env.ADMIN_PASSWORD;
app.use((req, res, next) => {
  if (!PASS) return res.status(500).send("ADMIN_PASSWORD env var niet gezet.");
  const hdr = req.headers.authorization || "";
  const [type, cred] = hdr.split(" ");
  if (type === "Basic" && cred) {
    const [u, p] = Buffer.from(cred, "base64").toString().split(":");
    if (u === USER && p === PASS) return next();
  }
  res.set("WWW-Authenticate", 'Basic realm="Drivemax Recovery"');
  res.status(401).send("Login vereist");
});

// Dashboard (index.html staat in de root van de repo)
app.get("/", (req, res) => res.sendFile(path.join(__dirname, "index.html")));

// ---------- API ----------

app.get("/api/overview", async (req, res) => {
  try {
    const [settings, stats] = await Promise.all([db.getSettings(), db.getStats()]);
    const recovered = await getRecovered(settings.reminder2?.discountCode);
    res.json({ settings, stats, recovered, now: new Date().toISOString() });
  } catch (e) {
    res.status(500).json({ error: e.message });
  }
});

app.post("/api/settings", async (req, res) => {
  try {
    const s = req.body;
    if (!s?.reminder1 || !s?.reminder2 || !s?.languages) throw new Error("Ongeldige settings");
    s.reminder1.delayMinutes = Math.max(15, parseInt(s.reminder1.delayMinutes) || 60);
    s.reminder2.delayMinutes = Math.max(60, parseInt(s.reminder2.delayMinutes) || 1440);
    s.reminder2.discountCode = String(s.reminder2.discountCode || "").trim().toUpperCase();
    s.useButtons = !!s.useButtons;
    s.optOutButton = !!s.optOutButton;
    s.requireOptIn = !!s.requireOptIn;
    const fb = s.nameFallback || {};
    s.nameFallback = {};
    for (const l of ["nl", "de", "pl", "en"]) {
      // Leeg laten mag niet: Meta weigert een template met een lege parameter.
      s.nameFallback[l] = String(fb[l] || "").trim().slice(0, 30) || "there";
    }
    await db.saveSettings(s);
    res.json({ ok: true });
  } catch (e) {
    res.status(400).json({ error: e.message });
  }
});

app.post("/api/run", async (req, res) => {
  try {
    const result = await runRecovery();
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
    "*/15 * * * *",
    () => {
      runRecovery().catch((e) => console.error("Cron fout:", e.message));
    },
    { timezone: "Europe/Amsterdam" }
  );
  app.listen(PORT, () => console.log(`Drivemax Recovery live op poort ${PORT}`));
})();
