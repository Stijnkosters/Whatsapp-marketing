/**
 * Drivemax Recovery — Railway app (platte bestandsstructuur)
 * - Dashboard op / (met wachtwoord)
 * - Korte doorstuurlink op /r/:code (publiek, dit is de link achter de knop in het bericht)
 * - Meta-webhook op /webhook (publiek, alleen met handtekening van Meta: afmeldingen, mislukte
 *   berichten, en berichten van klanten → opslaan + mail-seintje)
 * - API: /api/overview, /api/settings, /api/run, /api/messages (Berichten: lezen, gelezen, antwoorden),
 *   /api/test (knop "Stuur test": een herinnering naar een testnummer, hooguit 10 per uur)
 * - Drivemax HQ: /hq/api/* = dezelfde API-handlers (vaste lijst, HQ_ROUTES) met het gedeelde geheim
 *   HQ_SLEUTEL in de header X-HQ-Sleutel, zodat HQ dit dashboard als eigen pagina kan tonen (APPS › WhatsApp).
 *   ALLEEN_VIA_HQ=1 maakt het eigen dashboard alleen-lezen (wijzigen alleen nog via HQ).
 * - Cron: elke 5 min een run (bericht gaat dus 15–20 min na verlaten de deur uit)
 */
const express = require("express");
const cron = require("node-cron");
const path = require("path");
const crypto = require("crypto");
const db = require("./db");
const { sanitizeSettings, allowedCountries } = require("./settings");
const {
  runRecovery, getRecovered, getDiscountInfo, webhookStatus, missingConfig, getLastRun, normalizePhone, replyToCustomer,
  sendTestReminder, testOptions,
} = require("./recovery");
const { sameOriginRequest } = require("./guard");
const { groupConversations, scrubLog } = require("./inbox");
const { mailStatus, sendTestMail } = require("./notify");
const { maakHqPoort } = require("./hq-koppeling");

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

// ---------- API-regels (voor /api en /hq/api) ----------
const USER = process.env.ADMIN_USER || "stijn";
const PASS = process.env.ADMIN_PASSWORD;
// Alle API-routes staan op deze router; hij hangt onder /api (Basic Auth) en onder /hq/api (HQ-sleutel).
const api = express.Router();

// Wijzigingen alleen als JSON vanaf het dashboard zelf. Een andere website kan in de browser
// geen JSON-verzoek naar ons sturen zonder toestemming (CORS), en een gewoon formulier wel:
// dat weigeren we hier.
function apiRegels(req, res, next) {
  // Klantgegevens (berichten, nummers) niet in een browsercache laten staan.
  res.set("Cache-Control", "no-store");
  if (req.method !== "GET" && !req.is("application/json")) return res.status(415).json({ error: "Alleen JSON" });
  next();
}
const alleenViaHq = () => process.env.ALLEEN_VIA_HQ === "1";

// ---------- Drivemax HQ (server naar server, eigen geheim; vóór Basic Auth) ----------
// Alleen deze routes; /api/diag (Meta-diagnose) blijft alleen in de app zelf.
const HQ_ROUTES = new Set([
  "GET /overview",
  "GET /messages",
  "POST /settings",
  "POST /run",
  "POST /messages/read",
  "POST /messages/reply",
  "POST /notify/test",
]);
const hqPoort = maakHqPoort({ sleutel: process.env.HQ_SLEUTEL, adminPassword: PASS });
app.use(
  "/hq/api",
  hqPoort,
  (req, res, next) => {
    if (!HQ_ROUTES.has(`${req.method} ${req.path}`)) return res.status(404).json({ error: "niet gevonden" });
    req.adminUser = `${USER} (HQ)`; // zo is in de database te zien dat een antwoord via HQ ging
    next();
  },
  apiRegels,
  api
);

// ---------- Basic Auth (de rest van de app achter wachtwoord) ----------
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
      req.adminUser = USER;
      return next();
    }
    const n = f && Date.now() - f.at < 15 * 60000 ? f.n + 1 : 1;
    failedLogins.set(ip, { n, at: Date.now() });
    if (failedLogins.size > 5000) failedLogins.clear();
  }
  res.set("WWW-Authenticate", 'Basic realm="Drivemax Recovery"');
  res.status(401).send("Login vereist");
});

app.use(
  "/api",
  apiRegels,
  // ALLEEN_VIA_HQ=1: het eigen dashboard kan alleen nog lezen; wijzigen via Drivemax HQ (APPS › WhatsApp).
  (req, res, next) => {
    if (alleenViaHq() && req.method !== "GET" && req.method !== "HEAD") {
      return res.status(403).json({ error: "Wijzigen kan alleen via Drivemax HQ (APPS › WhatsApp). Haal ALLEEN_VIA_HQ weg in Railway om hier weer te wijzigen." });
    }
    next();
  },
  api
);

// Dashboard (index.html staat in de root van de repo). Niet in een frame van een andere site te laden.
app.get("/", (req, res) => {
  res.set("X-Frame-Options", "DENY");
  res.set("Content-Security-Policy", "frame-ancestors 'none'");
  res.set("Cache-Control", "no-store");
  res.sendFile(path.join(__dirname, "index.html"));
});

// ---------- API ----------

// Alleen-lezen diagnose (achter de login): wat Meta zegt over het nummer, het WhatsApp-account en
// de koppeling met deze app. Gebruikt het eigen token in Railway; het token zelf komt nergens in het antwoord.
api.get("/diag", async (req, res) => {
  const token = process.env.META_TOKEN;
  const phone = process.env.META_PHONE_ID;
  const waba = process.env.META_WABA_ID;
  const v = process.env.META_API_VERSION || "v26.0";
  if (!token) return res.status(400).json({ error: "META_TOKEN ontbreekt" });
  // Alles wat terugkomt eerst schoonmaken: pagineerlinks weg, token en access_token=... onleesbaar.
  const scrub = (x) => {
    const s = JSON.stringify(x === undefined ? null : x)
      .split(token).join("[token]")
      .replace(/access_token=[^&"\s]+/gi, "access_token=[token]");
    const o = JSON.parse(s);
    if (o && typeof o === "object") { delete o.paging; if (o.body && typeof o.body === "object") delete o.body.paging; }
    return o;
  };
  const get = async (p) => {
    try {
      const r = await fetch(`https://graph.facebook.com/${v}/${p}`, {
        headers: { Authorization: `Bearer ${token}` },
        signal: AbortSignal.timeout(10000),
      });
      const body = await r.json().catch(() => ({}));
      return scrub({ status: r.status, body });
    } catch (e) {
      return scrub({ error: String(e && e.message) });
    }
  };
  const out = {};
  if (phone) out.phone = await get(`${encodeURIComponent(phone)}?fields=display_phone_number,verified_name,name_status,status,platform_type,code_verification_status,quality_rating,messaging_limit_tier,account_mode`);
  if (waba) {
    out.waba = await get(`${encodeURIComponent(waba)}?fields=name,currency,timezone_id,account_review_status,business_verification_status,ownership_type,primary_funding_id`);
    out.subscribedApps = await get(`${encodeURIComponent(waba)}/subscribed_apps`);
    out.phones = await get(`${encodeURIComponent(waba)}/phone_numbers?fields=id,display_phone_number,platform_type,status`);
  }
  out.permissions = await get(`me/permissions`);
  res.json(out);
});

api.get("/overview", async (req, res) => {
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
      config: { missing, webhookSecret: !!process.env.META_APP_SECRET, verifyToken: !!process.env.META_VERIFY_TOKEN, mail: mailStatus(), alleenViaHq: alleenViaHq(), hqKoppeling: hqPoort.actief },
      allowedCountries: allowedCountries(),
      lastRun: getLastRun(),
      now: new Date().toISOString(),
    });
  } catch (e) {
    res.status(500).json({ error: e.message });
  }
});

api.post("/settings", async (req, res) => {
  try {
    const prev = await db.getSettings();
    const s = sanitizeSettings(req.body, prev, normalizePhone);
    await db.saveSettings(s);
    res.json({ ok: true, settings: s });
  } catch (e) {
    res.status(400).json({ error: e.message });
  }
});

// ---------- Berichten van klanten ----------

const phoneParam = (v) => {
  const p = String(v || "").replace(/\D/g, "");
  return /^\d{8,15}$/.test(p) ? p : null;
};

// Gesprekken (nieuwste eerst), met per gesprek of er nog binnen 24 uur geantwoord mag worden.
api.get("/messages", async (req, res) => {
  try {
    // ?expand=nummer1,nummer2: van die gesprekken ook de oudere berichten (knop "Toon oudere berichten").
    const expand = String(req.query.expand || "").split(",").map(phoneParam).filter(Boolean).slice(0, 10);
    const inbox = await db.getInbox(expand);
    res.json({
      conversations: groupConversations(inbox.inbound, inbox.replies, new Set(inbox.optedOut), { counts: inbox.counts }),
      unread: inbox.unread,
      mail: mailStatus(),
      now: new Date().toISOString(),
    });
  } catch (e) {
    console.error("Berichten laden mislukt:", scrubLog(e.message));
    res.status(500).json({ error: "Berichten laden mislukt" });
  }
});

// Berichten van één nummer op gelezen, tot en met het laatste bericht dat in beeld was (upToId).
api.post("/messages/read", async (req, res) => {
  const phone = phoneParam(req.body?.phone);
  const upToId = Number(req.body?.upToId);
  if (!phone) return res.status(400).json({ error: "Ongeldig nummer" });
  if (!Number.isInteger(upToId) || upToId < 1) return res.status(400).json({ error: "Ongeldig bericht-id" });
  try {
    const n = await db.markInboundRead(phone, upToId);
    res.json({ ok: true, marked: n });
  } catch (e) {
    console.error("Gelezen zetten mislukt:", scrubLog(e.message));
    res.status(500).json({ error: "Gelezen zetten mislukt" });
  }
});

// Antwoord sturen (alleen binnen 24 uur na het laatste klantbericht; de server controleert dat zelf).
api.post("/messages/reply", async (req, res) => {
  try {
    const r = await replyToCustomer({
      phone: req.body?.phone, text: req.body?.text, clientId: req.body?.clientId, sentBy: req.adminUser,
      seenUpTo: req.body?.seenUpTo,
    });
    res.status(r.status).json(r);
  } catch (e) {
    // Onbekend of het bericht al weg is: het dashboard houdt dezelfde sleutel, dus nooit dubbel.
    console.error("Antwoord versturen mislukt:", scrubLog(e.message));
    res.status(500).json({ unclear: true, error: "Er ging iets mis; misschien is het antwoord wél verstuurd. Kijk eerst in het gesprek." });
  }
});

// Testmail om het mail-seintje te controleren (gaat naar NOTIFY_EMAIL).
api.post("/notify/test", async (req, res) => {
  const r = await sendTestMail();
  res.status(r.sent ? 200 : 400).json(r);
});

// ---------- "Stuur test" (een herinnering naar een testnummer) ----------

// Keuzes voor het testblok: testnummers, templates met Meta-status, korting, producten met foto, limiet.
app.get("/api/test/options", async (req, res) => {
  try {
    res.json(await testOptions());
  } catch (e) {
    console.error("Testopties laden mislukt:", scrubLog(e.message));
    res.status(500).json({ error: "Testopties laden mislukt" });
  }
});

// Versturen: alleen met login, alleen als JSON (zie hierboven) en alleen vanaf het dashboard zelf.
app.post("/api/test/send", async (req, res) => {
  if (!sameOriginRequest(req)) return res.status(403).json({ error: "Alleen vanaf het dashboard zelf" });
  try {
    const b = req.body || {};
    const r = await sendTestReminder({
      phone: b.phone, template: b.template, productId: b.productId, withDiscount: b.withDiscount, sentBy: req.adminUser,
    });
    res.status(r.status).json(r);
  } catch (e) {
    console.error("Test versturen mislukt:", scrubLog(e.message));
    res.status(500).json({ unclear: true, error: "Er ging iets mis; misschien is de test wél verstuurd. Kijk eerst op je telefoon." });
  }
});

// ?dry=1 → proefrun: laat zien wat er verstuurd zou worden, verstuurt niets.
api.post("/run", async (req, res) => {
  try {
    const result = await runRecovery({ dryRun: req.query.dry === "1" });
    res.json(result);
  } catch (e) {
    res.status(500).json({ error: e.message });
  }
});

// ---------- Start ----------
// Alleen bij `node server.js` (Railway). De tests laden dit bestand als module en starten niets.

const PORT = process.env.PORT || 3000;
async function start() {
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
  const mail = mailStatus();
  console.log(mail.on ? `Mail-seintje aan (naar ${mail.to}).` : `Mail-seintje uit: ${mail.missing.join(", ")} ontbreekt.`);
  subscribeAppToWaba().catch((e) => console.error("WABA-koppeling mislukt:", e.message));
  // Eenmalige Meta-instellingen (nummer registreren, ontbrekende templates indienen); idempotent.
  const { registerNumber, ensureTemplates, scrub } = require("./setup-meta");
  registerNumber()
    .catch((e) => console.error("Nummer registreren mislukt:", scrub(e.message)))
    .then(() => ensureTemplates())
    .catch((e) => console.error("Templates indienen mislukt:", scrub(e.message)));
}
if (require.main === module) start();
module.exports = { app, HQ_ROUTES };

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
