/**
 * Klantberichten ("Berichten" in het dashboard): hulpfuncties zonder afhankelijkheden.
 * - wat er van een binnenkomend WhatsApp-bericht als tekst getoond wordt
 * - de 24-uursregel van Meta voor gewone (vrije) antwoorden
 * - berichten en antwoorden per nummer samenvoegen tot gesprekken
 */

// Meta: een gewoon tekstbericht mag alleen binnen 24 uur na het laatste bericht van de klant
// ("customer service window"). Daarna alleen nog een goedgekeurd template.
const WINDOW_MS = 24 * 3600000;
// Kleine marge tegen klokverschil met Meta: liever een minuut te vroeg dicht dan een afwijzing.
const WINDOW_MARGIN_MS = 2 * 60000;
// Deze soorten openen (voor de zekerheid) geen venster en krijgen geen mail-seintje:
// een duimpje op ons bericht, een systeemmelding, of alleen het openen van de chat.
const NO_WINDOW_TYPES = ["reaction", "system", "request_welcome"];
const MAX_TEXT = 4000;
// Meta: een tekstbericht mag hooguit 4096 tekens hebben.
const MAX_REPLY = 4096;

// Onzichtbare stuurtekens weg (behalve regeleinde en tab), ook tekens die de leesrichting
// omdraaien: daarmee kan iemand een naam of nummer anders laten lijken dan hij is.
function cleanText(t, max = MAX_TEXT) {
  return String(t ?? "")
    .replace(/[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F‎‏‪-‮⁦-⁩]/g, "")
    .replace(/\r\n?/g, "\n")
    .trim()
    .slice(0, max);
}

// Eén regel (voor naam, onderwerp van de mail): ook regeleinden en dubbele spaties eruit.
const oneLine = (t, max = 80) => cleanText(t, 1000).replace(/\s+/g, " ").trim().slice(0, max);

const withCaption = (label, caption) => (caption ? `${label} ${caption}` : label);

// Geheimen uit Railway die nooit in een log of opgeslagen foutmelding mogen komen.
const SECRET_VARS = ["SMTP_PASS", "META_TOKEN", "META_APP_SECRET", "META_VERIFY_TOKEN", "SHOPIFY_CLIENT_SECRET", "SHOPIFY_TOKEN", "ADMIN_PASSWORD"];

/** Geheimen (zoals ze in Railway staan, ook zonder spaties) vervangen door [geheim]. */
function scrubSecrets(t) {
  let s = String(t ?? "");
  for (const k of SECRET_VARS) {
    const v = String(process.env[k] || "");
    for (const x of new Set([v, v.replace(/\s+/g, "")])) if (x.length >= 4) s = s.split(x).join("[geheim]");
  }
  return s;
}

/**
 * Foutmelding van buiten (Meta, mailserver, database) veilig voor de log: geen geheimen en geen
 * telefoonnummers (reeksen van 8+ cijfers, ook met spaties of streepjes ertussen), één regel, kort.
 */
function scrubLog(t, max = 200) {
  return scrubSecrets(t)
    .replace(/\+?\d[\d\s().-]{6,}\d/g, (m) => (m.replace(/\D/g, "").length >= 8 ? "[nummer]" : m))
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, max);
}

/** Wat er van een binnenkomend bericht als tekst bewaard en getoond wordt. */
function inboundText(msg) {
  const m = msg || {};
  let t;
  switch (m.type) {
    case "text": t = m.text?.body; break;
    case "button": t = m.button?.text; break;
    case "interactive":
      t = m.interactive?.button_reply?.title || m.interactive?.list_reply?.title
        || (m.interactive?.nfm_reply ? "[formulier ingevuld]" : "");
      break;
    case "image": t = withCaption("[foto]", m.image?.caption); break;
    case "video": t = withCaption("[video]", m.video?.caption); break;
    case "audio": t = m.audio?.voice ? "[spraakbericht]" : "[audio]"; break;
    case "voice": t = "[spraakbericht]"; break;
    case "document": t = withCaption(`[document${m.document?.filename ? ": " + oneLine(m.document.filename, 80) : ""}]`, m.document?.caption); break;
    case "sticker": t = "[sticker]"; break;
    case "location": {
      const l = m.location || {};
      const where = [l.name, l.address].filter(Boolean).map((x) => oneLine(x, 100)).join(", ");
      t = `[locatie${where ? ": " + where : ""}]`;
      break;
    }
    case "contacts": t = "[contactkaart]"; break;
    case "reaction": t = `[reactie${m.reaction?.emoji ? " " + m.reaction.emoji : ""}]`; break;
    case "order": t = "[bestelling via WhatsApp]"; break;
    case "request_welcome": t = "[chat geopend]"; break;
    case "system": t = "[systeemmelding]"; break;
    case "unsupported": t = "[bericht dat de app niet kan tonen]"; break;
    default: t = m.text?.body || `[${oneLine(m.type || "onbekend", 30)}]`;
  }
  return cleanText(t || `[${oneLine(m.type || "onbekend", 30)}]`);
}

/**
 * Moment van ontvangst volgens Meta (unix-seconden). Meta's moment is het vroegste en dus het
 * veiligste voor de 24-uursregel. Ontbreekt het, of ligt het in de toekomst, dan nu: nooit later
 * dan het moment dat wij het bericht krijgen, zodat het venster nooit te lang open staat.
 */
function receivedAt(msg, now = Date.now()) {
  const t = Number(msg?.timestamp) * 1000;
  if (!Number.isFinite(t) || t <= 0 || t > now) return new Date(now);
  return new Date(t);
}

/** Mag er nog een gewoon antwoord? Alleen binnen 24 uur (min de marge) na het laatste klantbericht. */
function replyWindow(lastInboundAt, now = Date.now()) {
  if (!lastInboundAt) return { open: false, until: null };
  const until = new Date(lastInboundAt).getTime() + WINDOW_MS - WINDOW_MARGIN_MS;
  return { open: Number.isFinite(until) && now < until, until: Number.isFinite(until) ? new Date(until).toISOString() : null };
}

/**
 * Binnenkomende berichten en onze antwoorden per nummer samenvoegen.
 * Nieuwste gesprek bovenaan; binnen een gesprek oud → nieuw (zoals in WhatsApp).
 * counts (optioneel): per nummer { unread, total } uit de database, zodat ook ongelezen berichten
 * die niet meer in het getoonde stuk van het gesprek staan meetellen.
 */
function groupConversations(inbound, replies, optedOut = new Set(), { now = Date.now(), counts = null } = {}) {
  const map = new Map();
  const get = (phone) => {
    if (!map.has(phone)) {
      map.set(phone, {
        phone, phoneMasked: "", profileName: null, checkoutName: null, product: null,
        unread: 0, lastAt: 0, lastInboundAt: null, optedOut: optedOut.has(phone), items: [],
      });
    }
    return map.get(phone);
  };
  // inbound komt nieuwste eerst binnen: het eerste dat we zien is het meest recente.
  for (const m of inbound) {
    const c = get(m.phone);
    const at = new Date(m.received_at).getTime();
    c.phoneMasked = c.phoneMasked || m.phone_masked || "";
    if (!c.profileName && m.profile_name) c.profileName = m.profile_name;
    if (!c.checkoutName && m.checkout_name) { c.checkoutName = m.checkout_name; c.product = m.product || null; }
    if (!m.read_at) c.unread++;
    if (!NO_WINDOW_TYPES.includes(m.type) && (!c.lastInboundAt || at > new Date(c.lastInboundAt).getTime())) {
      c.lastInboundAt = new Date(at).toISOString();
    }
    c.lastAt = Math.max(c.lastAt, at);
    c.items.push({
      dir: "in", id: m.id, at: new Date(at).toISOString(), type: m.type, text: m.text,
      optOut: !!m.is_opt_out, read: !!m.read_at, replied: !!m.replied_at,
      checkoutName: m.checkout_name || null, product: m.product || null,
    });
  }
  for (const r of replies) {
    if (!map.has(r.phone)) continue; // alleen antwoorden binnen een bekend gesprek
    const c = map.get(r.phone);
    const at = new Date(r.created_at).getTime();
    c.lastAt = Math.max(c.lastAt, at);
    c.items.push({ dir: "out", id: r.id, at: new Date(at).toISOString(), text: r.text, status: r.status, error: r.error || null });
  }
  const out = [...map.values()].map((c) => {
    c.items.sort((a, b) => new Date(a.at) - new Date(b.at) || (a.dir === b.dir ? a.id - b.id : a.dir === "in" ? -1 : 1));
    // Niet inkorten: de database levert al een begrensd stuk (en altijd alle ongelezen berichten),
    // zodat antwoorden nooit klantberichten uit beeld kunnen duwen.
    const inCount = c.items.filter((x) => x.dir === "in").length;
    const n = counts && (counts instanceof Map ? counts.get(c.phone) : counts[c.phone]);
    if (n) c.unread = Math.max(c.unread, Number(n.unread) || 0);
    const total = n ? Number(n.total) || inCount : inCount;
    // Hoogste id van een binnenkomend bericht dat in beeld is: "gelezen" en "beantwoord" gelden tot hier.
    const seenUpTo = c.items.filter((x) => x.dir === "in").reduce((m, x) => Math.max(m, Number(x.id) || 0), 0);
    const w = replyWindow(c.lastInboundAt, now);
    return {
      ...c, lastAt: new Date(c.lastAt).toISOString(), canReply: w.open, replyUntil: w.until, seenUpTo,
      olderHidden: Math.max(0, total - inCount),
    };
  });
  out.sort((a, b) => new Date(b.lastAt) - new Date(a.lastAt));
  return out;
}

module.exports = {
  WINDOW_MS, WINDOW_MARGIN_MS, NO_WINDOW_TYPES, MAX_REPLY,
  cleanText, oneLine, inboundText, receivedAt, replyWindow, groupConversations, scrubLog, scrubSecrets,
};
