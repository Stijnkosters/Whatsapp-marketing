/**
 * Recovery-logica (vervangt de automatische winkelwagen-herinnering van CK: WhatsApp):
 * - verlaten checkouts ophalen uit Shopify (Admin GraphQL)
 * - alleen landen die in het dashboard aanstaan (standaard NL en BE, beide Nederlands)
 * - 15 minuten na de laatste activiteit één WhatsApp-bericht (instelbaar)
 * - kortingscode vóór elk bericht live controleren in Shopify; alleen als hij echt
 *   werkt gaat de variant MET korting de deur uit, anders die ZONDER (of niets)
 * - korte link op eigen domein die de eigen checkout van de klant opent, met de code erop
 * - nooit dubbel: per checkout, per herinnering, en per nummer een afkoelperiode
 * - afmeldingen respecteren (knop, getypte "stop", of WhatsApp-instelling van de klant)
 */
const crypto = require("crypto");
const { allowedCountries, mergeSettings } = require("./settings");

// ---------- Afhankelijkheden (in de tests vervangen) ----------

let dbImpl = null;
const getDb = () => dbImpl || (dbImpl = require("./db"));
let sleep = (ms) => new Promise((r) => setTimeout(r, ms));
function _setTestHooks(h = {}) {
  if (h.db) dbImpl = h.db;
  if (h.sleep) sleep = h.sleep;
  shopifyTokenCache = { token: null, exp: 0 };
  discountCache.clear();
}

// ---------- Configuratie (uit env, op het moment van gebruik gelezen) ----------

function cfg() {
  const e = process.env;
  const store = String(e.SHOPIFY_STORE || "")
    .trim()
    .replace(/^https?:\/\//, "")
    .replace(/\/+$/, "");
  return {
    store: store && !store.includes(".") ? `${store}.myshopify.com` : store,
    shopifyToken: e.SHOPIFY_TOKEN || "",
    clientId: e.SHOPIFY_CLIENT_ID || "",
    clientSecret: e.SHOPIFY_CLIENT_SECRET || "",
    metaPhoneId: e.META_PHONE_ID || "",
    metaToken: e.META_TOKEN || "",
    // 2026-10 bruikbaar tot 16 okt 2027 (Shopify); v26.0 is de nieuwste van Meta. Overschrijfbaar via env.
    shopifyVersion: e.SHOPIFY_API_VERSION || "2026-10",
    metaVersion: e.META_API_VERSION || "v26.0",
    templateWith: e.TEMPLATE_KORTING || "drivemax_winkelwagen_korting",
    templateWithout: e.TEMPLATE_ZONDER || "drivemax_winkelwagen",
    // Basis van de korte link, bv. https://go.drivemax.nl (zonder slash op het eind).
    publicUrl: (e.PUBLIC_URL || (e.RAILWAY_PUBLIC_DOMAIN ? `https://${e.RAILWAY_PUBLIC_DOMAIN}` : "")).replace(/\/+$/, ""),
  };
}

// Welke instellingen ontbreken er nog? (alleen namen, nooit waarden)
function missingConfig() {
  const c = cfg();
  const missing = [];
  if (!c.store) missing.push("SHOPIFY_STORE");
  if (!c.shopifyToken && !(c.clientId && c.clientSecret)) missing.push("SHOPIFY_CLIENT_ID + SHOPIFY_CLIENT_SECRET");
  if (!c.metaPhoneId) missing.push("META_PHONE_ID");
  if (!c.metaToken) missing.push("META_TOKEN");
  if (!c.publicUrl) missing.push("PUBLIC_URL");
  // Zonder secret weigert de webhook alles en komt geen afmelding binnen: dan ook niet versturen.
  if (!process.env.META_APP_SECRET) missing.push("META_APP_SECRET");
  return missing;
}

// ---------- Land, taal, telefoon ----------

// land → taalcode van het WhatsApp-template. NL en BE krijgen allebei Nederlands.
// Een ander land aanzetten kan pas als het template in die taal is goedgekeurd.
const COUNTRY_LANG = {
  NL: "nl", BE: "nl",
  DE: "de", AT: "de", CH: "de",
  PL: "pl",
  GB: "en_GB", IE: "en_GB",
};
const langKey = (metaLang) => metaLang.split("_")[0];

// land → landnummer voor nummers die met 0 beginnen
const DIAL = { NL: "31", BE: "32", DE: "49", AT: "43", CH: "41", PL: "48", GB: "44", IE: "353" };
const KNOWN_DIALS = ["31", "32", "49", "43", "41", "48", "44", "353"];

/**
 * Maakt van wat de klant intypte een WhatsApp-nummer (alleen cijfers, met landnummer).
 * 06 12345678 → 31612345678 · +31 (0)6-1234 5678 → 31612345678 · 0470 12 34 56 (BE) → 32470123456
 * Geeft null bij iets wat geen bruikbaar mobiel nummer is.
 */
function normalizePhone(raw, country) {
  if (!raw) return null;
  let p = String(raw).replace(/[\s\-().\/]/g, "");
  if (!p) return null;
  if (p.startsWith("00")) p = "+" + p.slice(2);
  if (!p.startsWith("+")) {
    if (p.startsWith("0")) {
      const local = p.slice(1);
      // Belgische klant met een Nederlands 06-nummer: 06 + 8 cijfers bestaat in België niet.
      if (country === "BE" && /^6\d{8}$/.test(local)) p = "+31" + local;
      else p = "+" + (DIAL[country] || "31") + local;
    } else if (KNOWN_DIALS.some((d) => p.startsWith(d)) && p.length >= 10) {
      p = "+" + p; // stond er al een landnummer voor, alleen zonder +
    } else if (DIAL[country] && /^\d{8,10}$/.test(p)) {
      p = "+" + DIAL[country] + p; // lokaal zonder voorloop-0, bv. 612345678
    } else {
      return null;
    }
  }
  let digits = p.slice(1);
  if (!/^\d+$/.test(digits)) return null;
  // "+31 (0)6…" of "+32 0470…": de 0 na het landnummer hoort er niet bij.
  for (const d of KNOWN_DIALS) {
    if (digits.startsWith(d + "0")) {
      digits = d + digits.slice(d.length + 1);
      break;
    }
  }
  // NL en BE: WhatsApp zit op mobiele nummers. NL mobiel = 06 (316 + 8 cijfers),
  // BE mobiel = 04 (324 + 8 cijfers). Vaste nummers slaan we over.
  if (digits.startsWith("31")) return /^316\d{8}$/.test(digits) ? digits : null;
  if (digits.startsWith("32")) return /^324\d{8}$/.test(digits) ? digits : null;
  if (digits.length < 9 || digits.length > 15) return null;
  return digits;
}

function getCountry(c) {
  return (
    c.shippingAddress?.countryCodeV2 ||
    c.billingAddress?.countryCodeV2 ||
    c.customer?.defaultAddress?.countryCodeV2 ||
    null
  );
}

function extractPhone(c, country) {
  return (
    normalizePhone(c.customer?.defaultPhoneNumber?.phoneNumber, country) ||
    normalizePhone(c.shippingAddress?.phone, country) ||
    normalizePhone(c.billingAddress?.phone, country) ||
    normalizePhone(c.customer?.defaultAddress?.phone, country)
  );
}

// Bij "alleen met opt-in": de toestemming hoort bij precies dit nummer, dus alleen dat nummer.
function consentedPhone(c, country) {
  const p = c.customer?.defaultPhoneNumber;
  if (p?.smsMarketingConsent?.state !== "SUBSCRIBED") return null;
  return normalizePhone(p.phoneNumber, country);
}

const maskPhone = (d) => (d ? d.slice(0, 4) + "•••" + d.slice(-3) : "");
const hashPhone = (d) => crypto.createHash("sha256").update(String(d)).digest("hex");

// Meta weigert parameters met regeleinden, tabs of veel spaties achter elkaar.
function cleanParam(t, max = 30) {
  return String(t || "").replace(/\s+/g, " ").trim().slice(0, max);
}

function firstNameOf(c, fallback) {
  const raw = cleanParam(c.customer?.firstName || c.shippingAddress?.firstName || c.billingAddress?.firstName || "");
  if (!raw) return fallback;
  return raw.charAt(0).toUpperCase() + raw.slice(1);
}

// ---------- Shopify ----------

let shopifyTokenCache = { token: null, exp: 0 };

// Nieuwe Shopify-apps (Dev Dashboard) krijgen geen vaste token meer: de app ruilt
// Client ID + Client secret in voor een token van 24 uur ("client credentials grant").
// Een oude vaste token (shpat_…) in SHOPIFY_TOKEN werkt ook nog.
async function shopifyAccessToken() {
  const c = cfg();
  if (c.shopifyToken) return c.shopifyToken;
  if (shopifyTokenCache.token && Date.now() < shopifyTokenCache.exp - 10 * 60000) return shopifyTokenCache.token;
  const res = await fetch(`https://${c.store}/admin/oauth/access_token`, {
    method: "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({ grant_type: "client_credentials", client_id: c.clientId, client_secret: c.clientSecret }).toString(),
  });
  let json = {};
  try {
    json = await res.json();
  } catch {}
  if (!res.ok || !json.access_token) {
    throw new Error(`Shopify-token ophalen mislukt (HTTP ${res.status}${json.error ? ", " + json.error : ""})`);
  }
  shopifyTokenCache = { token: json.access_token, exp: Date.now() + (Number(json.expires_in) || 86399) * 1000 };
  return shopifyTokenCache.token;
}

async function shopifyGraphQL(query, variables = {}) {
  const c = cfg();
  const token = await shopifyAccessToken();
  const res = await fetch(`https://${c.store}/admin/api/${c.shopifyVersion}/graphql.json`, {
    method: "POST",
    headers: { "Content-Type": "application/json", "X-Shopify-Access-Token": token },
    body: JSON.stringify({ query, variables }),
  });
  if (res.status === 401) shopifyTokenCache = { token: null, exp: 0 };
  let json;
  try {
    json = await res.json();
  } catch {
    throw new Error(`Shopify gaf geen geldig antwoord (HTTP ${res.status})`);
  }
  if (!res.ok || json.errors) {
    throw new Error(`Shopify-fout (HTTP ${res.status}): ${JSON.stringify(json.errors || json).slice(0, 300)}`);
  }
  return json.data;
}

const ABANDONED_QUERY = `
  query AbandonedCheckouts($q: String!, $cursor: String) {
    abandonedCheckouts(first: 50, query: $q, after: $cursor) {
      pageInfo { hasNextPage endCursor }
      nodes {
        id
        name
        createdAt
        updatedAt
        completedAt
        abandonedCheckoutUrl
        discountCodes
        totalPriceSet { shopMoney { amount } }
        subtotalPriceSet { shopMoney { amount currencyCode } }
        customer {
          id
          firstName
          defaultPhoneNumber { phoneNumber smsMarketingConsent { state } }
          defaultAddress { phone countryCodeV2 }
        }
        billingAddress { firstName phone countryCodeV2 }
        shippingAddress { firstName phone countryCodeV2 }
        lineItems(first: 50) { nodes { title quantity } }
      }
    }
  }`;

async function getAbandonedCheckouts(sinceISO) {
  const q = `created_at:>'${sinceISO}'`;
  let nodes = [];
  let cursor = null;
  let pages = 0;
  do {
    const data = await shopifyGraphQL(ABANDONED_QUERY, { q, cursor });
    nodes = nodes.concat(data.abandonedCheckouts.nodes);
    const pi = data.abandonedCheckouts.pageInfo;
    cursor = pi.hasNextPage ? pi.endCursor : null;
  } while (cursor && ++pages < 20);
  return nodes;
}

const ORDERS_QUERY = `
  query OrdersCheck($q: String!) {
    orders(first: 1, query: $q) { nodes { id createdAt } }
  }`;

const numericId = (gid) => String(gid || "").split("/").pop();

// Heeft deze klant sinds de checkout al besteld (via een andere checkout)? Dan geen bericht.
async function hasOrderedSince(customerGid, sinceISO) {
  if (!customerGid) return false;
  const data = await shopifyGraphQL(ORDERS_QUERY, { q: `customer_id:${numericId(customerGid)} AND created_at:>='${sinceISO}'` });
  return (data.orders?.nodes || []).length > 0;
}


// ---------- Kortingscode controleren ----------

const DISCOUNT_QUERY = `
  query DiscountByCode($code: String!) {
    codeDiscountNodeByCode(code: $code) {
      id
      codeDiscount {
        __typename
        ... on DiscountCodeBasic {
          title
          status
          startsAt
          endsAt
          usageLimit
          asyncUsageCount
          appliesOncePerCustomer
          context {
            __typename
            ... on DiscountBuyerSelectionAll { all }
          }
          customerGets {
            appliesOnOneTimePurchase
            value {
              __typename
              ... on DiscountPercentage { percentage }
            }
            items {
              __typename
              ... on AllDiscountItems { allItems }
            }
          }
          minimumRequirement {
            __typename
            ... on DiscountMinimumSubtotal { greaterThanOrEqualToSubtotal { amount currencyCode } }
            ... on DiscountMinimumQuantity { greaterThanOrEqualToQuantity }
          }
        }
      }
    }
  }`;

// Shopify geeft 0.2 voor 20%. In de tekst komt "20" (of "12,5").
function percentText(fraction) {
  const pct = Math.round(fraction * 1000) / 10;
  return Number.isInteger(pct) ? String(pct) : String(pct).replace(".", ",");
}

/**
 * Leest de code live uit Shopify en zegt of we hem mogen beloven. Elke twijfel = niet beloven.
 * Voor een bericht altijd vers (fresh); alleen het dashboard mag 60 seconden hergebruiken.
 */
const discountCache = new Map();
async function getDiscountInfo(code, minHoursLeft = 24, { fresh = false } = {}) {
  if (!code) return { code: "", ok: false, state: "NONE", reason: "Geen kortingscode ingesteld" };
  const key = `${code.toLowerCase()}|${minHoursLeft}`;
  const hit = discountCache.get(key);
  if (!fresh && hit && Date.now() - hit.at < 60000) return hit.info;

  const info = { code, ok: false, state: "ERROR", reason: "", checkedAt: new Date().toISOString() };
  try {
    const data = await shopifyGraphQL(DISCOUNT_QUERY, { code });
    const node = data.codeDiscountNodeByCode;
    const d = node?.codeDiscount;
    const now = Date.now();
    if (!node || !d) {
      info.state = "NOT_FOUND";
      info.reason = "Deze code bestaat niet in Shopify";
    } else if (d.__typename !== "DiscountCodeBasic") {
      info.state = "UNSUPPORTED";
      info.reason = "Alleen een gewone procentkorting op alles werkt met dit bericht";
    } else {
      info.state = d.status;
      info.title = d.title;
      info.endsAt = d.endsAt || null;
      info.appliesOncePerCustomer = !!d.appliesOncePerCustomer;
      const v = d.customerGets?.value;
      if (v?.__typename === "DiscountPercentage") {
        info.percentage = v.percentage;
        info.percentText = percentText(v.percentage);
      }
      const min = d.minimumRequirement;
      if (min?.__typename === "DiscountMinimumSubtotal") {
        info.minSubtotal = parseFloat(min.greaterThanOrEqualToSubtotal?.amount || 0);
      } else if (min?.__typename === "DiscountMinimumQuantity") {
        info.minQuantity = parseInt(min.greaterThanOrEqualToQuantity || 0, 10);
      }

      const left = info.endsAt ? (new Date(info.endsAt).getTime() - now) / 3600000 : Infinity;
      if (d.status !== "ACTIVE") info.reason = `Status in Shopify: ${d.status}`;
      else if (new Date(d.startsAt).getTime() > now) info.reason = "Code is nog niet begonnen";
      else if (left <= minHoursLeft) info.reason = `Code loopt binnen ${minHoursLeft} uur af`;
      else if (d.usageLimit != null && d.asyncUsageCount >= d.usageLimit) info.reason = "Gebruikslimiet van de code is bereikt";
      else if (d.context?.__typename !== "DiscountBuyerSelectionAll") info.reason = "Code geldt niet voor alle klanten";
      else if (d.customerGets?.items?.__typename !== "AllDiscountItems" || !d.customerGets.items.allItems)
        info.reason = "Code geldt niet voor alle producten";
      else if (d.customerGets?.appliesOnOneTimePurchase === false) info.reason = "Code geldt niet voor gewone aankopen";
      else if (!(info.percentage > 0 && info.percentage <= 1)) info.reason = "Code is geen procentkorting";
      // "1x per klant": de app kan niet alle oude orders zien (Shopify toont apps standaard
      // alleen de laatste 60 dagen), dus kan hij niet zeker weten dat de code nog werkt.
      else if (info.appliesOncePerCustomer) info.reason = "Code staat op '1x per klant'; dat kan de app niet zeker controleren";
      else info.ok = true;
    }
  } catch (e) {
    info.state = "ERROR";
    info.reason = `Kon de code niet controleren: ${e.message}`.slice(0, 300);
  }
  discountCache.set(key, { at: Date.now(), info });
  return info;
}

/**
 * Werkt de code voor déze checkout? (minimumbedrag, aantal, al een andere code).
 * Geeft null als het mag, anders de reden.
 */
function discountBlockedFor(info, c) {
  const subtotal = parseFloat(c.subtotalPriceSet?.shopMoney?.amount || 0);
  const qty = (c.lineItems?.nodes || []).reduce((s, li) => s + (li.quantity || 0), 0);
  if (info.minSubtotal && subtotal < info.minSubtotal) return "onder het minimumbedrag van de code";
  if (info.minQuantity && qty < info.minQuantity) return "onder het minimumaantal van de code";
  const codes = (c.discountCodes || []).map((x) => String(x).toLowerCase());
  if (codes.length && !codes.includes(info.code.toLowerCase())) return "klant heeft al een andere code";
  return null;
}

// De documentatie van Shopify: een deelbare kortingslink is /discount/CODE?redirect=/pad.
// De code komt dan op de winkelwagen van de klant en de redirect opent zijn eigen checkout.
function discountUrl(checkoutUrl, code) {
  const u = new URL(checkoutUrl);
  return `${u.origin}/discount/${encodeURIComponent(code)}?redirect=${encodeURIComponent(u.pathname + u.search)}`;
}

// Omzet van orders met de code (laatste 30 dagen), voor het dashboard.
let recoveredCache = { at: 0, code: null, data: null };
async function getRecovered(code) {
  if (!code || missingConfig().length) return null;
  if (recoveredCache.code === code && Date.now() - recoveredCache.at < 3600000) return recoveredCache.data;
  const query = `
    query RecoveredRevenue($q: String!) {
      orders(first: 100, query: $q) { nodes { totalPriceSet { shopMoney { amount } } } }
    }`;
  const since = new Date(Date.now() - 30 * 86400000).toISOString();
  try {
    const data = await shopifyGraphQL(query, { q: `discount_code:${code} AND created_at:>'${since}'` });
    const orders = data.orders.nodes;
    const revenue = Math.round(orders.reduce((s, o) => s + parseFloat(o.totalPriceSet.shopMoney.amount), 0) * 100) / 100;
    recoveredCache = { at: Date.now(), code, data: { code, orders: orders.length, revenue } };
    return recoveredCache.data;
  } catch (e) {
    console.error("Omzet-query fout:", e.message);
    return recoveredCache.code === code ? recoveredCache.data : null;
  }
}

// ---------- WhatsApp ----------

// Payload dat terugkomt in de webhook als de klant op de afmeldknop tikt.
const OPT_OUT_PAYLOAD = "OPTOUT";
// Meta: "This recipient has chosen to stop receiving marketing messages on WhatsApp from your business."
const META_MARKETING_STOPPED = 131050;

async function sendTemplate(phone, templateName, metaLang, bodyParams, { linkCode, optOutButton }) {
  const c = cfg();
  const components = [
    { type: "body", parameters: bodyParams.map((t) => ({ type: "text", text: t })) },
    // Knop 0 = linkknop "Naar mijn winkelwagen"; alleen het laatste stuk van de URL is variabel.
    { type: "button", sub_type: "url", index: "0", parameters: [{ type: "text", text: linkCode }] },
  ];
  if (optOutButton) {
    // Knop 1 = afmeldknop "Geen berichten meer". Vaste payload, zodat de webhook niet op tekst hoeft te matchen.
    components.push({ type: "button", sub_type: "quick_reply", index: "1", parameters: [{ type: "payload", payload: OPT_OUT_PAYLOAD }] });
  }
  let json = {};
  let status = 0;
  try {
    const res = await fetch(`https://graph.facebook.com/${c.metaVersion}/${c.metaPhoneId}/messages`, {
      method: "POST",
      headers: { "Content-Type": "application/json", Authorization: `Bearer ${c.metaToken}` },
      body: JSON.stringify({
        messaging_product: "whatsapp",
        recipient_type: "individual",
        to: phone,
        type: "template",
        template: { name: templateName, language: { code: metaLang }, components },
      }),
    });
    status = res.status;
    json = await res.json();
  } catch (e) {
    return { ok: false, error: { code: null, message: `Geen antwoord van Meta: ${e.message}` } };
  }
  if (json.error || !json.messages?.[0]?.id) {
    const err = json.error || {};
    return { ok: false, error: { code: err.code ?? null, message: String(err.message || `HTTP ${status}`).slice(0, 300) } };
  }
  return { ok: true, id: json.messages[0].id };
}

// ---------- Afmeldingen en status (webhook van Meta) ----------

// Losse woorden waarmee klanten zich afmelden als ze de knop negeren en zelf typen.
const OPT_OUT_TEXTS = [
  "stop", "stoppen", "stopp", "unsubscribe", "afmelden", "uitschrijven",
  "geen berichten", "geen berichten meer", "geen reclame",
  "abmelden", "keine nachrichten", "keine nachrichten mehr", "keine werbung",
  "wypisz", "wypisz mnie", "nie chce", "nie chcę",
];

function isOptOutText(text) {
  if (!text) return false;
  const t = String(text).toLowerCase().replace(/[.!?,]/g, "").replace(/\s+/g, " ").trim();
  return OPT_OUT_TEXTS.includes(t);
}

// Klopt de handtekening van Meta? (HMAC-SHA256 over de ruwe body met het App Secret)
function verifySignature(rawBody, header, secret) {
  if (!secret || !header) return false;
  const expected = "sha256=" + crypto.createHmac("sha256", secret).update(rawBody || Buffer.alloc(0)).digest("hex");
  const a = Buffer.from(String(header));
  const b = Buffer.from(expected);
  return a.length === b.length && crypto.timingSafeEqual(a, b);
}

async function handleWebhook(body) {
  const db = getDb();
  let optOuts = 0;
  let failed = 0;
  for (const entry of body?.entry || []) {
    for (const change of entry?.changes || []) {
      const value = change?.value || {};

      // 1) Berichten van klanten: afmeldknop of getypte "stop".
      for (const msg of value.messages || []) {
        const from = String(msg.from || "").replace(/\D/g, "");
        if (!from) continue;
        let source = null;
        if (msg.type === "button") {
          if (msg.button?.payload === OPT_OUT_PAYLOAD || isOptOutText(msg.button?.text)) source = "knop";
        } else if (msg.type === "interactive") {
          const btn = msg.interactive?.button_reply;
          if (btn?.id === OPT_OUT_PAYLOAD || isOptOutText(btn?.title)) source = "knop";
        } else if (msg.type === "text" && isOptOutText(msg.text?.body)) {
          source = "tekst";
        }
        if (source) {
          await db.addOptOut(from, maskPhone(from), source);
          console.log(`  ⊘ afgemeld via ${source}: ${maskPhone(from)}`);
          optOuts++;
        }
      }

      // 2) Afleverstatus: mislukt bericht noteren; "wil geen marketing" = afmelden.
      for (const st of value.statuses || []) {
        if (st.status !== "failed") continue;
        const err = (st.errors || [])[0] || {};
        failed++;
        if (st.id) await db.markFailedByWaId(st.id, `${err.code || "?"}: ${err.title || err.message || "mislukt"}`);
        const to = String(st.recipient_id || "").replace(/\D/g, "");
        if (Number(err.code) === META_MARKETING_STOPPED && to) {
          await db.addOptOut(to, maskPhone(to), "whatsapp-instelling");
          optOuts++;
        }
      }

      // 3) Klant zette marketing van ons uit in WhatsApp zelf.
      for (const up of value.user_preferences || []) {
        const to = String(up.wa_id || "").replace(/\D/g, "");
        if (to && up.category === "marketing_messages" && up.value === "stop") {
          await db.addOptOut(to, maskPhone(to), "whatsapp-instelling");
          optOuts++;
        }
      }
    }
  }
  return { optOuts, failed };
}

// Wat de webhook-route antwoordt. Eerst opslaan, pas dan 200: lukt opslaan niet, dan 500
// en probeert Meta het later opnieuw. Zo gaat er geen afmelding verloren.
async function webhookStatus(rawBody, header, body, secret) {
  if (!secret) return 503;
  if (!verifySignature(rawBody, header, secret)) return 401;
  try {
    await handleWebhook(body);
    return 200;
  } catch (e) {
    console.error("Webhook-fout (Meta probeert opnieuw):", e.message);
    return 500;
  }
}

// ---------- Hoofd-run (elke 5 min via cron) ----------

let running = false;
let lastRun = null;

async function runRecovery(opts = {}) {
  const missing = missingConfig();
  if (missing.length) {
    const msg = `Instellingen ontbreken: ${missing.join(", ")} — run overgeslagen.`;
    console.error(msg);
    lastRun = { at: new Date().toISOString(), error: msg };
    return { sent: 0, checkouts: 0, error: msg };
  }
  if (running) return { sent: 0, checkouts: 0, error: "Vorige run loopt nog" };
  running = true;
  try {
    // Slot in de database: draaien er (even) twee kopieën van de app, bv. tijdens een
    // nieuwe deploy, dan doet er maar één tegelijk een run.
    const r = opts.dryRun ? await doRun(opts) : await getDb().withRunLock(() => doRun(opts));
    if (r === null) return { sent: 0, checkouts: 0, error: "Andere run (andere kopie van de app) loopt nog" };
    if (!opts.dryRun) lastRun = { at: new Date().toISOString(), ...r, planned: undefined };
    return r;
  } catch (e) {
    lastRun = { at: new Date().toISOString(), error: e.message };
    throw e;
  } finally {
    running = false;
  }
}

// Mag dit nummer volgens de instellingen nu een bericht? null = ja, anders de reden.
function settingsBlock(s, country, phone, dryRun) {
  if (!dryRun && !s.enabled) return "stopped";
  if (!country || !COUNTRY_LANG[country] || !s.countries?.[country] || !allowedCountries().includes(country)) return "country";
  if (!dryRun && s.testMode && !(s.testPhones || []).includes(phone)) return "test";
  return null;
}

async function doRun({ dryRun = false } = {}) {
  const db = getDb();
  const c0 = cfg();
  const s = await db.getSettings();
  // Vingerafdruk van alle instellingen bij de start. Verandert er tijdens de run iets
  // (wat dan ook), dan stopt de run vóór het volgende bericht; de volgende run gebruikt de nieuwe.
  const fingerprint = JSON.stringify(mergeSettings(s));
  const out = {
    sent: 0, failed: 0, checkouts: 0, withDiscount: 0, withoutDiscount: 0,
    skipped: { country: 0, phone: 0, optOut: 0, noConsent: 0, test: 0, ordered: 0, cooldown: 0, discount: 0, old: 0, tooSoon: 0, stopped: 0 },
    dryRun, planned: [],
  };
  if (!s.enabled && !dryRun) return { ...out, disabled: true };

  const reminders = [
    { n: 1, cfg: s.reminder1 },
    { n: 2, cfg: s.reminder2 },
  ].filter((r) => r.cfg?.enabled);
  if (!reminders.length) return out;

  const graceMin = (s.maxAgeGraceHours || 12) * 60;
  const maxDelay = Math.max(...reminders.map((r) => r.cfg.delayMinutes));
  // Ophalen: ruim genoeg om ook afgerekende checkouts als "teruggekomen" te tellen.
  const lookbackMin = Math.max(3 * 1440, maxDelay + graceMin);
  const checkouts = await getAbandonedCheckouts(new Date(Date.now() - lookbackMin * 60000).toISOString());
  out.checkouts = checkouts.length;
  const activeSince = s.activeSince ? new Date(s.activeSince).getTime() : Date.now();

  checkoutLoop: for (const c of checkouts) {
    // Afgerekend? Dan nooit meer een bericht. Wel noteren als hij na ons bericht kwam.
    if (c.completedAt) {
      if (!dryRun) await db.markRecovered(c.id, c.completedAt, parseFloat(c.totalPriceSet?.shopMoney?.amount || 0));
      continue;
    }
    if (!c.abandonedCheckoutUrl) continue;

    const created = new Date(c.createdAt).getTime();
    // Laatste activiteit = moment van verlaten. Zo krijgt niemand een bericht terwijl hij nog bezig is.
    const lastActivity = Math.max(created, new Date(c.updatedAt || c.createdAt).getTime());
    const sinceActivityMin = (Date.now() - lastActivity) / 60000;
    const sinceCreatedMin = (Date.now() - created) / 60000;

    const due = [];
    for (const r of reminders) {
      if (sinceActivityMin < r.cfg.delayMinutes) continue; // nog te vroeg
      if (sinceCreatedMin > r.cfg.delayMinutes + graceMin) continue; // te oud (bv. na storing)
      due.push(r);
    }
    if (!due.length) continue;

    // Van vóór het aanzetten: laten liggen (CK of niemand heeft die al gehad).
    // Een proefrun kijkt hier overheen, zodat Stijn ziet wat er zou gebeuren.
    if (!dryRun && created < activeSince) { out.skipped.old++; continue; }

    const country = getCountry(c);
    let phone;
    if (s.requireOptIn) {
      // Alleen het nummer waar de toestemming bij hoort.
      if (c.customer?.defaultPhoneNumber?.smsMarketingConsent?.state !== "SUBSCRIBED") { out.skipped.noConsent++; continue; }
      phone = consentedPhone(c, country);
    } else {
      phone = extractPhone(c, country);
    }
    if (!phone) { out.skipped.phone++; continue; }
    const block = settingsBlock(s, country, phone, dryRun);
    if (block) { out.skipped[block]++; continue; }
    const metaLang = COUNTRY_LANG[country];
    if (await db.isOptedOut(phone)) { out.skipped.optOut++; continue; }

    for (const r of due) {
      if (await db.hasSent(c.id, r.n)) continue;
      // Herinnering 2 nooit vlak na herinnering 1 (bv. als beide tegelijk aan de beurt zijn na een storing).
      if (r.n > 1) {
        const prev = await db.lastSentAt(c.id);
        if (prev && Date.now() - prev < (r.cfg.delayMinutes - s.reminder1.delayMinutes) * 60000) { out.skipped.tooSoon++; continue; }
      }
      if (s.phoneCooldownHours > 0 && (await db.sentToPhoneWithin(hashPhone(phone), s.phoneCooldownHours, c.id))) {
        out.skipped.cooldown++;
        continue;
      }
      // Al besteld via een andere checkout? Kan Shopify het niet zeggen: deze run niets sturen.
      let ordered;
      try {
        ordered = await hasOrderedSince(c.customer?.id, c.createdAt);
      } catch (e) {
        console.error(`  ! bestelcheck mislukt voor ${c.name}: ${e.message}`);
        ordered = true;
      }
      if (ordered) { out.skipped.ordered++; break; }

      // Korting: vlak vóór dit bericht vers in Shopify controleren; alleen beloven als hij werkt.
      let discount = null;
      let discountNote = null;
      if (s.discount?.code) {
        const info = await getDiscountInfo(s.discount.code, s.discount.minHoursLeft ?? 24, { fresh: true });
        const blocked = info.ok ? discountBlockedFor(info, c) : info.reason || "code niet bruikbaar";
        if (!blocked) discount = info;
        else discountNote = blocked;
        if (!discount && s.discount.whenInactive === "skip") {
          out.skipped.discount++;
          console.log(`  – overgeslagen (korting niet bruikbaar: ${blocked}) ${c.name}`);
          continue;
        }
      }

      const firstName = firstNameOf(c, s.nameFallback?.[langKey(metaLang)] || "there");
      const template = discount ? c0.templateWith : c0.templateWithout;
      const params = discount ? [firstName, discount.percentText] : [firstName];
      const targetUrl = discount ? discountUrl(c.abandonedCheckoutUrl, discount.code) : c.abandonedCheckoutUrl;
      const plan = {
        checkout: c.name, reminder: r.n, phone: maskPhone(phone), country, template,
        discount: discount ? `${discount.code} (${discount.percentText}%)` : null, note: discountNote,
      };
      if (dryRun) { out.planned.push(plan); continue; }

      // Eerst vastleggen, dan pas versturen: valt de app halverwege om, dan nooit dubbel.
      const claimed = await db.claimSend({
        checkoutId: c.id, checkoutName: c.name, reminder: r.n, phoneMasked: maskPhone(phone), phoneHash: hashPhone(phone),
        firstName, amount: parseFloat(c.totalPriceSet?.shopMoney?.amount || 0), product: c.lineItems?.nodes?.[0]?.title || "",
        lang: langKey(metaLang), country, template, discountCode: discount ? discount.code : null,
      });
      if (!claimed) continue;
      const linkCode = await db.getOrCreateLink(c.id, r.n, targetUrl);

      // Laatste controle vlak vóór versturen: zijn de instellingen tijdens de run veranderd
      // (wat dan ook: aan/uit, testmodus, opt-in, startmoment, korting...), dan stoppen.
      // En de klant kan zich net hebben afgemeld.
      const now = await db.getSettings();
      let why = JSON.stringify(mergeSettings(now)) !== fingerprint ? "stopped" : settingsBlock(now, country, phone, false);
      if (!why && (await db.isOptedOut(phone))) why = "optOut";
      if (why) {
        await db.releaseClaim(c.id, r.n);
        out.skipped[why]++;
        if (why === "stopped") break checkoutLoop;
        continue;
      }

      const res = await sendTemplate(phone, template, metaLang, params, { linkCode, optOutButton: now.optOutButton !== false });
      if (res.ok) {
        await db.markSent(c.id, r.n, res.id);
        out.sent++;
        if (discount) out.withDiscount++;
        else out.withoutDiscount++;
        console.log(`  ✓ ${template} [${metaLang}] → ${maskPhone(phone)} (${c.name}, herinnering ${r.n})`);
      } else {
        // Mislukt = niet opnieuw proberen (anders elke 5 minuten weer). Staat in het dashboard.
        await db.markFailed(c.id, r.n, `${res.error.code ?? "?"}: ${res.error.message}`);
        out.failed++;
        console.error(`  ✗ ${template} → ${maskPhone(phone)}: ${res.error.code ?? "?"} ${res.error.message}`);
        if (Number(res.error.code) === META_MARKETING_STOPPED) await db.addOptOut(phone, maskPhone(phone), "whatsapp-instelling");
      }
      await sleep(300);
      break; // hooguit één bericht per checkout per run
    }
  }
  const sk = out.skipped;
  console.log(
    `[run ${new Date().toISOString()}]${dryRun ? " PROEF" : ""} ${out.checkouts} checkouts · ${out.sent} verstuurd (${out.withDiscount} met korting) · ${out.failed} mislukt · overgeslagen: ${JSON.stringify(sk)}`
  );
  return out;
}

const getLastRun = () => lastRun;

module.exports = {
  runRecovery,
  getRecovered,
  getDiscountInfo,
  handleWebhook,
  webhookStatus,
  verifySignature,
  missingConfig,
  getLastRun,
  normalizePhone,
  discountUrl,
  percentText,
  OPT_OUT_PAYLOAD,
  _setTestHooks,
};
