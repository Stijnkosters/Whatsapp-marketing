/**
 * Mail-seintje bij een nieuw WhatsApp-bericht van een klant (naar NOTIFY_EMAIL, standaard info@drivemax.nl).
 * Via SMTP (nodemailer). Instellingen uit Railway: SMTP_HOST, SMTP_PORT, SMTP_USER, SMTP_PASS, NOTIFY_EMAIL.
 * Ontbreekt er iets, dan gaat er geen mail en is er geen fout (alleen een regel in de log).
 * Deze module gooit NOOIT een fout naar de webhook: een mislukte mail mag het opslaan niet raken.
 */
const { oneLine, cleanText, scrubLog } = require("./inbox");

const DEFAULT_TO = "info@drivemax.nl";
const REQUIRED = ["SMTP_HOST", "SMTP_USER", "SMTP_PASS"];
// Alleen tegen een stortvloed (iemand die honderden berichten stuurt): Gmail laat een account maar
// een beperkt aantal mails per dag versturen, en daarboven kan info@drivemax.nl een dag lang niets meer
// versturen. Normaal komt Drivemax hier nooit bij (CK: ±150 berichten in 2,5 maand). Wordt het plafond
// toch geraakt, dan gaat er één waarschuwingsmail en staan alle berichten gewoon in het dashboard.
const MAX_PER_HOUR = 100;

let createTransport = null; // in de tests vervangen
let transportCache = { key: null, transport: null };
let sentLog = []; // tijdstippen (ms) van mails in het laatste uur
let warnedAt = 0; // wanneer de laatste waarschuwingsmail over het plafond ging

function _setTestHooks(h = {}) {
  if ("createTransport" in h) createTransport = h.createTransport;
  transportCache = { key: null, transport: null };
  sentLog = [];
  warnedAt = 0;
}

const validEmail = (s) => /^[^\s@<>,;"]+@[^\s@<>,;"]+\.[^\s@<>,;"]+$/.test(s);

/** Mailinstellingen uit env, of null als het seintje uit staat. Nooit het wachtwoord teruggeven aan het dashboard. */
function mailConfig() {
  const e = process.env;
  const missing = REQUIRED.filter((k) => !String(e[k] || "").trim());
  const to = String(e.NOTIFY_EMAIL || DEFAULT_TO).trim();
  if (!validEmail(to)) missing.push("NOTIFY_EMAIL (geen geldig adres)");
  if (missing.length) return { on: false, missing, to };
  const host = String(e.SMTP_HOST).trim();
  const port = parseInt(e.SMTP_PORT || "465", 10) || 465;
  let pass = String(e.SMTP_PASS);
  // Google toont een app-wachtwoord in blokjes van 4 met spaties; die horen er niet bij.
  if (/(^|\.)gmail\.com$|(^|\.)googlemail\.com$/i.test(host)) pass = pass.replace(/\s+/g, "");
  const user = String(e.SMTP_USER).trim();
  const from = String(e.SMTP_FROM || user).trim();
  return { on: true, missing: [], to, host, port, user, pass, from: validEmail(from) ? from : user };
}

/** Wat het dashboard mag zien: aan/uit, naar welk adres, en welke NAMEN ontbreken. Geen waarden. */
function mailStatus() {
  const c = mailConfig();
  return { on: c.on, to: c.to, missing: c.missing };
}

function getTransport(c) {
  const key = `${c.host}|${c.port}|${c.user}|${c.pass.length}`;
  if (transportCache.key === key && transportCache.transport) return transportCache.transport;
  const factory = createTransport || require("nodemailer").createTransport;
  const transport = factory({
    host: c.host,
    port: c.port,
    secure: c.port === 465, // 465 = meteen versleuteld; 587 = STARTTLS (verplicht, zie requireTLS)
    requireTLS: c.port !== 465,
    auth: { user: c.user, pass: c.pass },
    connectionTimeout: 10000,
    greetingTimeout: 10000,
    socketTimeout: 20000,
  });
  transportCache = { key, transport };
  return transport;
}

function underLimit(now = Date.now()) {
  sentLog = sentLog.filter((at) => now - at < 3600000);
  return sentLog.length < MAX_PER_HOUR;
}

// Foutsoort + korte tekst van de mailserver (bv. "EAUTH: Invalid login: 535 ..."), zonder geheimen of nummers.
const errText = (e) => scrubLog((e && (e.code ? `${e.code}: ${e.message}` : e.message)) || e);
const masked = (d) => (d ? String(d).slice(0, 4) + "•••" + String(d).slice(-3) : "?");
const fmtTime = (d) => new Date(d).toLocaleString("nl-NL", { timeZone: "Europe/Amsterdam", dateStyle: "short", timeStyle: "short" });

/** Onderwerp en tekst van het seintje (platte tekst: klanttekst kan zo niets in de mail uithalen). */
function buildInboundMail(m, dashboardUrl) {
  const name = oneLine(m.profileName || "", 40) || "onbekend";
  const last4 = String(m.phone || "").slice(-4);
  const cart = m.checkoutName ? `${oneLine(m.checkoutName, 40)}${m.product ? " · " + oneLine(m.product, 80) : ""}` : "niet gekoppeld aan een herinnering";
  const subject = oneLine(`WhatsApp van ${name} (${last4})`, 90);
  const text = [
    `Nieuw WhatsApp-bericht van een klant:`,
    ``,
    cleanText(m.text || "", 3000),
    ``,
    `Naam in WhatsApp: ${name}`,
    `Nummer: +${m.phone}`,
    `Winkelwagen: ${cart}`,
    `Ontvangen: ${fmtTime(m.receivedAt || Date.now())}`,
    ``,
    `Antwoorden kan binnen 24 uur via het dashboard: ${dashboardUrl}`,
    `Na 24 uur: bel of mail de klant.`,
  ].join("\n");
  return { subject, text };
}

/**
 * Stuurt het seintje. Geeft altijd een object terug ({ sent, reason }) en gooit nooit.
 * Logt alleen het gemaskeerde nummer.
 */
async function notifyInbound(m) {
  try {
    const c = mailConfig();
    if (!c.on) {
      console.log(`  ✉ geen mail-seintje (uit: ${c.missing.join(", ")}) voor bericht van ${masked(m.phone)}`);
      return { sent: false, reason: "uit" };
    }
    const dashboardUrl = (process.env.PUBLIC_URL || "https://go.drivemax.nl").replace(/\/+$/, "");
    if (!underLimit()) {
      console.error(`  ✉ mail-seintje overgeslagen (meer dan ${MAX_PER_HOUR} mails dit uur) voor ${masked(m.phone)}; bericht staat in het dashboard`);
      if (Date.now() - warnedAt > 3600000) {
        warnedAt = Date.now();
        await getTransport(c).sendMail({
          from: { name: "Drivemax WhatsApp", address: c.from }, to: c.to,
          subject: "WhatsApp: veel berichten, seintjes even gepauzeerd",
          text: `Er kwamen dit uur meer dan ${MAX_PER_HOUR} WhatsApp-berichten binnen. Om de mailbox te beschermen gaan er even geen losse seintjes; zodra het rustiger is (binnen een uur) komen ze weer.\nAlle berichten staan in het dashboard: ${dashboardUrl}`,
        });
      }
      return { sent: false, reason: "limiet" };
    }
    const { subject, text } = buildInboundMail(m, dashboardUrl);
    sentLog.push(Date.now());
    await getTransport(c).sendMail({ from: { name: "Drivemax WhatsApp", address: c.from }, to: c.to, subject, text });
    console.log(`  ✉ mail-seintje verstuurd voor bericht van ${masked(m.phone)}`);
    return { sent: true };
  } catch (e) {
    console.error(`  ✉ mail-seintje mislukt voor ${masked(m && m.phone)}: ${errText(e)}`);
    return { sent: false, reason: "fout" };
  }
}

/** Testmail vanuit het dashboard, om de instellingen te controleren. */
async function sendTestMail() {
  const c = mailConfig();
  if (!c.on) return { sent: false, reason: `Mail-seintje staat uit: ${c.missing.join(", ")} ontbreekt in Railway` };
  try {
    await getTransport(c).sendMail({
      from: { name: "Drivemax WhatsApp", address: c.from },
      to: c.to,
      subject: "Testmail WhatsApp-dashboard",
      text: "Deze testmail komt van het WhatsApp-dashboard (go.drivemax.nl). Het mail-seintje werkt.",
    });
    return { sent: true, to: c.to };
  } catch (e) {
    return { sent: false, reason: `Versturen mislukt: ${errText(e)}` };
  }
}

module.exports = { mailConfig, mailStatus, notifyInbound, sendTestMail, buildInboundMail, _setTestHooks, DEFAULT_TO };
