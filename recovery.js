/**
 * Recovery-logica (vervangt de automatische winkelwagen-herinnering van CK: WhatsApp):
 * - verlaten checkouts ophalen uit Shopify (Admin GraphQL)
 * - alleen landen die in het dashboard aanstaan (standaard NL en BE, beide Nederlands)
 * - 15 minuten na de laatste activiteit één WhatsApp-bericht (instelbaar)
 * - kortingscode vóór elk bericht live controleren in Shopify; alleen als hij echt
 *   werkt gaat de variant MET korting de deur uit, anders die ZONDER (of niets)
 * - korte link op eigen domein die de eigen checkout van de klant opent, met de code erop
 * - nooit dubbel: per checkout, per herinnering, en per nummer een afkoelperiode
 * - afmeldingen respecteren (knop, getypte afmeldzin zoals "stop" of "geen berichten meer",
 *   of WhatsApp-instelling van de klant); bij twijfel = afmelden
 * - onduidelijk verzendresultaat = telt als verstuurd (afkoelperiode), nooit opnieuw proberen
 * - berichten van klanten opslaan (dashboard "Berichten") met een mail-seintje, en binnen
 *   24 uur na hun laatste bericht een gewoon antwoord terugsturen
 */
const crypto = require("crypto");
const { allowedCountries, mergeSettings } = require("./settings");
const {
  inboundText, receivedAt, replyWindow, cleanText, oneLine, scrubLog, scrubSecrets, NO_WINDOW_TYPES, MAX_REPLY,
} = require("./inbox");

// ---------- Afhankelijkheden (in de tests vervangen) ----------

let dbImpl = null;
const getDb = () => dbImpl || (dbImpl = require("./db"));
let notifyImpl = null;
const getNotify = () => notifyImpl || (notifyImpl = require("./notify"));
let sleep = (ms) => new Promise((r) => setTimeout(r, ms));
function _setTestHooks(h = {}) {
  if (h.db) dbImpl = h.db;
  if (h.notify) notifyImpl = h.notify;
  if (h.sleep) sleep = h.sleep;
  shopifyTokenCache = { token: null, exp: 0 };
  discountCache.clear();
  productNoteAt = 0;
  testProductsCache = { at: 0, list: null };
  testBusy = false;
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
    // Nieuwe, kortere berichten (22 nov). Alleen in gebruik zodra Meta ze heeft goedgekeurd.
    templateWithV2: e.TEMPLATE_KORTING_V2 || "drivemax_winkelwagen_korting_v2",
    templateWithoutV2: e.TEMPLATE_ZONDER_V2 || "drivemax_winkelwagen_v2",
    // Met productfoto en korte productnaam (1 dec). Alleen in gebruik als Meta ze goedkeurde én er een foto is.
    templateWithV3: e.TEMPLATE_KORTING_V3 || "drivemax_winkelwagen_korting_v3",
    templateWithoutV3: e.TEMPLATE_ZONDER_V3 || "drivemax_winkelwagen_v3",
    // v5 (1 dec): als v3, met kortere tekst en voettekst. Gaat voor v3 zodra Meta hem goedkeurde.
    templateWithV5: e.TEMPLATE_KORTING_V5 || "drivemax_winkelwagen_korting_v5",
    templateWithoutV5: e.TEMPLATE_ZONDER_V5 || "drivemax_winkelwagen_v5",
    metaWabaId: e.META_WABA_ID || "",
    // Basis van de v2/v3-knop: moet gelijk zijn aan de basis-URL in de v2/v3-templates (setup-meta.js).
    shopLinkBase: (e.SHOP_LINK_BASE || "https://www.drivemax.nl").replace(/\/+$/, ""),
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

// ---------- Productfoto en korte productnaam (v3) ----------

// Regels die nooit de foto en naam leveren: verzekerde verzending en gratis cadeaus
// (cadeau = eigen product van € 0 met tag dm-cadeau, titel "Gratis ...").
const SKIP_LINE_TITLE = /verzekerde\s+verzending/i;
const FREE_GIFT_TITLE = /^\s*gratis\b/i;
const FREE_GIFT_TAG = "dm-cadeau";
const PHOTO_WIDTH = 800; // genoeg voor WhatsApp, ±60 kB (max is 5 MB)
const SHORT_NAME_MAX = 30;

// Losse query per checkout (niet in de grote checkout-query): productgegevens vragen het Shopify-recht
// read_products. Ontbreekt dat, dan faalt alleen deze query (dan geen v3, maar v2/v1) en niet de hele run.
const CHECKOUT_PRODUCTS_QUERY = `
  query CheckoutProducts($id: ID!) {
    node(id: $id) {
      ... on AbandonedCheckout {
        lineItems(first: 50) {
          nodes {
            title
            originalTotalPriceSet { shopMoney { amount } }
            discountedTotalPriceSet { shopMoney { amount } }
            product {
              title
              tags
              korteNaam: metafield(namespace: "dmx", key: "korte_naam") { value }
              dmxTitel: metafield(namespace: "dmx", key: "titel") { value }
              featuredMedia { ... on MediaImage { image { url } } }
            }
          }
        }
      }
    }
  }`;

const amountOf = (set) => {
  const n = parseFloat(set?.shopMoney?.amount);
  return Number.isFinite(n) ? n : 0;
};

function isSkippedLine(li) {
  const titles = [li.title, li.product?.title].filter(Boolean).map(String);
  if (titles.some((t) => SKIP_LINE_TITLE.test(t) || FREE_GIFT_TITLE.test(t))) return true;
  if ((li.product?.tags || []).some((t) => String(t).trim().toLowerCase() === FREE_GIFT_TAG)) return true;
  // Gratis cadeau: regel van € 0 (zelf € 0, of door een korting op € 0 gezet).
  return amountOf(li.originalTotalPriceSet) <= 0 || amountOf(li.discountedTotalPriceSet) <= 0;
}

// Alleen een foto van de Shopify-CDN, 800 px breed en altijd jpg: de CDN geeft anders webp aan
// wie daarom vraagt, en WhatsApp neemt alleen jpg en png. format=pjpg dwingt jpg af (getest 1 dec).
function photoUrl(raw) {
  let u;
  try {
    u = new URL(String(raw || ""));
  } catch {
    return null;
  }
  if (u.protocol !== "https:" || u.hostname !== "cdn.shopify.com") return null;
  u.searchParams.set("width", String(PHOTO_WIDTH));
  u.searchParams.set("format", "pjpg");
  return u.toString();
}

// Geen opmaaktekens (de naam staat tussen *sterretjes*), geen regeleinden of lange spaties (Meta weigert die).
const cleanName = (t) => String(t || "").replace(/[*_~`]/g, "").replace(/\s+/g, " ").trim();

// Afkappen op ±30 tekens, op een woordgrens.
function cutName(t, max = SHORT_NAME_MAX) {
  if (t.length <= max) return t;
  const sp = t.slice(0, max + 1).lastIndexOf(" ");
  return (sp > 0 ? t.slice(0, sp) : t.slice(0, max)).replace(/[\s,;:|–—-]+$/, "").trim();
}

/**
 * Korte productnaam: eerst de metafield dmx.korte_naam, dan dmx.titel, anders de producttitel tot de
 * eerste " – ", " | " of "(" (ook " — " en " - ") en vóór " voor "/" met "/" für ". Altijd hooguit ±30 tekens.
 * "PlugWave 2.0 – Draadloze Apple CarPlay ..." → "PlugWave 2.0".
 */
function shortProductName(li) {
  const p = li.product || {};
  const meta = cleanName(p.korteNaam?.value) || cleanName(p.dmxTitel?.value);
  if (meta) return cutName(meta);
  const title = cleanName(p.title || li.title);
  const base = title.split(/\s[–—|-]\s|\(/)[0].trim();
  // Accessoires zonder korte naam: afkappen vóór " voor ", " met " of " für ", zodat de tekst onder de foto
  // binnen 3 regels blijft ("Hardwire Kit voor Dashcam" → "Hardwire Kit", "128GB MicroSD voor Dashcams" →
  // "128GB MicroSD"). Alleen als er dan nog iets over blijft.
  const head = base.split(/\s(?:voor|met|für|for|with)\s/i)[0].trim();
  return cutName(head || base || title);
}

/**
 * De foto en naam voor v3: het product met het hoogste regelbedrag, zonder verzekerde verzending,
 * gratis cadeaus en producten zonder foto. Geeft { url, name } of null.
 */
function pickPhoto(lines) {
  const ranked = (lines || [])
    .filter((li) => li && !isSkippedLine(li))
    .sort((a, b) => amountOf(b.discountedTotalPriceSet) - amountOf(a.discountedTotalPriceSet)
      || amountOf(b.originalTotalPriceSet) - amountOf(a.originalTotalPriceSet));
  for (const li of ranked) {
    // Alleen de hoofdfoto (featured image) van het product; geen variant- of regelfoto.
    const url = photoUrl(li.product?.featuredMedia?.image?.url);
    const name = shortProductName(li);
    if (url && name) return { url, name };
  }
  return null;
}

// Hooguit eens per uur in de log dat productgegevens niet leesbaar zijn (bv. read_products ontbreekt).
let productNoteAt = 0;

// Foto en naam voor v3, of null (dan v2/v1). Een fout hier stopt nooit het bericht zelf.
async function checkoutPhoto(c) {
  try {
    const data = await shopifyGraphQL(CHECKOUT_PRODUCTS_QUERY, { id: c.id });
    return pickPhoto(data?.node?.lineItems?.nodes);
  } catch (e) {
    if (Date.now() - productNoteAt > 3600000) {
      productNoteAt = Date.now();
      console.error(`  ! productfoto niet op te halen, bericht zonder foto (heeft de Shopify-app read_products?): ${scrubLog(e.message, 160)}`);
    }
    return null;
  }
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

// Korting op de eigen checkout van de klant: de herstel-link (abandonedCheckoutUrl) met ?discount=CODE erachter.
// Niet via /discount/CODE?redirect=…: Shopify volgt die redirect niet naar een checkout-pad en stuurt de klant
// dan naar de homepage (gezien 2 dec 2026 bij de herinnering van 1 dec). Met &discount= opent de checkout met
// de producten en de code al toegepast (nagekeken in de browser op een echte herstel-link).
function discountUrl(checkoutUrl, code) {
  const u = new URL(checkoutUrl);
  u.searchParams.set("discount", String(code));
  return u.toString();
}

// Productpagina met korting (alleen de testknop): /discount/CODE?redirect=/products/… werkt wél voor een
// gewone winkelpagina (de code komt op de winkelwagen en de klant landt op het product).
function productDiscountUrl(productUrl, code) {
  const u = new URL(productUrl);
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

// Eigen vaste omschrijving per foutcode van een mislukt bericht (webhook). De tekst van Meta zelf
// wordt niet bewaard: daar kan van alles in staan.
const STATUS_ERRORS = {
  131026: "niet afleverbaar (geen WhatsApp of oude app)",
  131042: "betaalprobleem bij Meta",
  131047: "buiten het 24-uursvenster",
  131049: "Meta hield dit marketingbericht tegen",
  131050: "klant wil geen marketing meer",
  131052: "foto/media niet te downloaden",
  131053: "foto/media niet te laden",
  131056: "te veel berichten naar dit nummer",
  130472: "test van Meta (niet afgeleverd)",
};
function statusErrorText(rawCode) {
  const code = /^\d{1,9}$/.test(String(rawCode ?? "")) ? Number(rawCode) : null;
  if (code === null) return "?: mislukt volgens Meta";
  return `${code}: ${STATUS_ERRORS[code] || "mislukt volgens Meta"}`;
}

// Payload dat terugkomt in de webhook als de klant op de afmeldknop tikt.
const OPT_OUT_PAYLOAD = "OPTOUT";
// Meta: "This recipient has chosen to stop receiving marketing messages on WhatsApp from your business."
const META_MARKETING_STOPPED = 131050;

// Langste voornaam die in de v2-tekst past zonder dat WhatsApp hem afkapt (±140 tekens).
const V2_MAX_NAME = 12;

// Status van een template (in deze taal) bij Meta: APPROVED, PENDING, REJECTED, PAUSED, ... of
// NOT_FOUND (niet ingediend), UNKNOWN (geen WABA-id/token, of Meta gaf geen antwoord) en UNUSABLE
// (Meta weigerde hem net bij het versturen). Kort onthouden, zodat niet elke run vraagt.
const templateStatusCache = new Map();
async function templateStatus(name, lang) {
  const c = cfg();
  if (!c.metaWabaId || !c.metaToken || !name) return "UNKNOWN";
  const key = `${name}|${lang}`;
  const hit = templateStatusCache.get(key);
  if (hit && Date.now() < hit.until) return hit.status;
  let status = "UNKNOWN";
  let ttl = 2 * 60000;
  try {
    const url = `https://graph.facebook.com/${c.metaVersion}/${encodeURIComponent(c.metaWabaId)}/message_templates?name=${encodeURIComponent(name)}&fields=name,status,language`;
    const res = await fetch(url, { headers: { Authorization: `Bearer ${c.metaToken}` }, signal: AbortSignal.timeout(15000) });
    const json = await res.json().catch(() => ({}));
    if (res.ok) {
      const t = (json.data || []).find((x) => x.name === name && x.language === lang);
      status = t ? String(t.status || "UNKNOWN").replace(/[^A-Z_]/g, "").slice(0, 30) || "UNKNOWN" : "NOT_FOUND";
      ttl = status === "APPROVED" ? 30 * 60000 : 10 * 60000;
    }
  } catch (e) {
    console.error(`  ! templatestatus ${name} niet op te vragen: ${e.name}`);
  }
  templateStatusCache.set(key, { status, until: Date.now() + ttl });
  return status;
}

// Is een template (in deze taal) goedgekeurd bij Meta? Zonder WABA-id of bij een fout: false
// (dan gaat de oude, goedgekeurde versie).
async function isTemplateApproved(name, lang) {
  return (await templateStatus(name, lang)) === "APPROVED";
}

// Het variabele stuk van de v2-knop: pad + query van de doel-URL op de winkel, met UTM-labels,
// zodat Shopify-analytics de WhatsApp-bezoeken herkent. De basis (www.drivemax.nl/) staat vast in de template.
// medium "test" = testbericht vanuit het dashboard (telt in Shopify niet als herinnering).
function shopLinkSuffix(targetUrl, reminder, medium = "recovery") {
  const u = new URL(targetUrl);
  u.searchParams.set("utm_source", "whatsapp");
  u.searchParams.set("utm_medium", medium);
  u.searchParams.set("utm_campaign", `herinnering${reminder}`);
  return (u.pathname + u.search).replace(/^\/+/, "");
}

// v3 zeker (4xx met code) geweigerd om iets wat alleen v3 heeft: de foto/kop, de extra parameter of het
// template zelf. Dan gaat hetzelfde bericht meteen zonder foto (v2, anders v1). Andere fouten (afgemeld,
// limiet, ongeldig nummer) zouden bij v2 net zo goed misgaan: daar geen tweede poging.
const V3_FALLBACK_CODES = new Set([100, 131008, 131009, 131052, 131053, 132000, 132001, 132005, 132007, 132012, 132015, 132016]);
// Template bestaat niet (meer), is gepauzeerd of uitgezet: even niet meer proberen.
const TEMPLATE_GONE_CODES = new Set([132001, 132015, 132016]);

function markTemplateUnusable(name, lang) {
  templateStatusCache.set(`${name}|${lang}`, { status: "UNUSABLE", until: Date.now() + 10 * 60000 });
}

// ---------- Het herinneringsbericht zelf (gedeeld door echte herinneringen en "Stuur test") ----------

// De templatenamen per versie, met of zonder korting.
function templateSet(withDiscount) {
  const c = cfg();
  return withDiscount
    ? { v5: c.templateWithV5, v3: c.templateWithV3, v2: c.templateWithV2, v1: c.templateWith }
    : { v5: c.templateWithoutV5, v3: c.templateWithoutV3, v2: c.templateWithoutV2, v1: c.templateWithout };
}

/**
 * Welk bericht nu geldt: fototemplate v5 (kortere tekst) zodra Meta die goedkeurde, anders v3; die alleen
 * als Meta hem goedkeurde én getPhoto() een foto geeft. Anders v2 als die is goedgekeurd, anders v1.
 * noPhoto = herkansing na een mislukte foto: dan nooit een fototemplate.
 * Geeft { names (met names.photo = v5 of v3), photo ({ url, name } of null), fallbackKind ("v2"/"v1") }.
 */
async function chooseMessage(withDiscount, metaLang, getPhoto, { noPhoto = false } = {}) {
  const t = templateSet(withDiscount);
  const photoName = !noPhoto && (await isTemplateApproved(t.v5, metaLang)) ? t.v5 : t.v3;
  const photo = !noPhoto && (await isTemplateApproved(photoName, metaLang)) ? await getPhoto() : null;
  const fallbackKind = (await isTemplateApproved(t.v2, metaLang)) ? "v2" : "v1";
  return { names: { ...t, photo: photoName }, photo, fallbackKind };
}

/**
 * Template + parameters van één bericht. kind "v3" = het fototemplate (v3 of v5, uit names.photo).
 * ctx: { names, photo, discount (bool), pct, fullFirstName, shortFirstName }.
 */
function buildMessage(kind, ctx) {
  const { names, photo, discount, pct, fullFirstName, shortFirstName } = ctx;
  if (kind === "v3") {
    return { kind, template: names.photo, firstName: shortFirstName, headerImage: photo.url,
      params: discount ? [shortFirstName, photo.name, pct] : [shortFirstName, photo.name] };
  }
  if (kind === "v2") return { kind, template: names.v2, firstName: shortFirstName, params: discount ? [shortFirstName, pct] : [shortFirstName] };
  return { kind, template: names.v1, firstName: fullFirstName, params: discount ? [fullFirstName, pct] : [fullFirstName] };
}

/**
 * Verstuurt een gebouwd bericht. De linkknop: v1 = korte code achter go.drivemax.nl/r/, v2/v3/v5 = pad op
 * www.drivemax.nl met UTM (medium "recovery", of "test" voor "Stuur test"). Geeft { res, buttonParam }.
 */
function sendReminder(phone, m, metaLang, { linkCode, targetUrl, reminder, optOutButton, medium = "recovery" }) {
  const buttonParam = m.kind === "v1" ? linkCode : shopLinkSuffix(targetUrl, reminder, medium);
  return sendTemplate(phone, m.template, metaLang, m.params, { buttonParam, optOutButton, headerImage: m.headerImage })
    .then((res) => ({ res, buttonParam }));
}

// Foutmelding van Meta veilig maken: geen link met checkout-sleutel, geen geheimen, nummers of voornaam.
function cleanMetaError(error, buttonParam, firstName, nameFallback) {
  let t = `${error.code ?? "?"}: ${error.message}`;
  if (buttonParam) t = t.split(buttonParam).join("[link]");
  if (firstName && firstName !== nameFallback && firstName.length >= 2) t = t.split(firstName).join("[naam]");
  return scrubLog(t.replace(/https?:\/\/\S+/g, "[link]").replace(/\S*(?:checkouts|redirect=|key=|discount\/|utm_)\S*/g, "[link]"), 300);
}

async function sendTemplate(phone, templateName, metaLang, bodyParams, { buttonParam, optOutButton, headerImage }) {
  const components = [];
  // v3: productfoto bovenaan (link naar de Shopify-CDN; Meta haalt hem zelf op).
  if (headerImage) components.push({ type: "header", parameters: [{ type: "image", image: { link: headerImage } }] });
  components.push(
    { type: "body", parameters: bodyParams.map((t) => ({ type: "text", text: t })) },
    // Knop 0 = linkknop; alleen het laatste stuk van de URL is variabel
    // (v1: korte code achter go.drivemax.nl/r/, v2 en v3: pad op www.drivemax.nl).
    { type: "button", sub_type: "url", index: "0", parameters: [{ type: "text", text: buttonParam }] }
  );
  if (optOutButton) {
    // Knop 1 = afmeldknop "Geen berichten meer". Vaste payload, zodat de webhook niet op tekst hoeft te matchen.
    components.push({ type: "button", sub_type: "quick_reply", index: "1", parameters: [{ type: "payload", payload: OPT_OUT_PAYLOAD }] });
  }
  return postMessage({
    messaging_product: "whatsapp",
    recipient_type: "individual",
    to: phone,
    type: "template",
    template: { name: templateName, language: { code: metaLang }, components },
  });
}

// Gewoon tekstbericht (antwoord aan een klant). Mag van Meta alleen binnen 24 uur na het laatste
// bericht van die klant; dat controleert replyToCustomer vóór het versturen.
async function sendText(phone, text) {
  return postMessage({
    messaging_product: "whatsapp",
    recipient_type: "individual",
    to: phone,
    type: "text",
    text: { preview_url: false, body: text },
  });
}

// Eén bericht naar de Cloud API. Geeft { ok, id } of { ok: false, unclear, error }.
async function postMessage(payload) {
  const c = cfg();
  let json = {};
  let status = 0;
  try {
    const res = await fetch(`https://graph.facebook.com/${c.metaVersion}/${c.metaPhoneId}/messages`, {
      method: "POST",
      headers: { "Content-Type": "application/json", Authorization: `Bearer ${c.metaToken}` },
      body: JSON.stringify(payload),
      // Blijft Meta hangen, dan niet de hele run (en het slot) vasthouden. Telt als onduidelijk.
      signal: AbortSignal.timeout(SEND_TIMEOUT_MS),
    });
    status = res.status;
    json = await res.json();
  } catch (e) {
    // Netwerkfout, time-out of onleesbaar antwoord: het verzoek kan Meta wél bereikt hebben.
    return { ok: false, unclear: true, error: { code: null, message: `Geen duidelijk antwoord van Meta: ${e.message}` } };
  }
  if (json?.messages?.[0]?.id && !json.error) return { ok: true, id: json.messages[0].id };
  const err = json?.error || {};
  const code = /^\d+$/.test(String(err.code ?? "")) ? Number(err.code) : null;
  const error = { code, message: String(err.message || `HTTP ${status}`).slice(0, 300) };
  return { ok: false, unclear: !isClearRejection(status, code), error };
}

// Alleen een duidelijke afwijzing door Meta betekent zeker "niet afgeleverd": een 4xx-antwoord met
// een concrete foutcode. Al het andere (5xx, geen foutcode, algemene "er ging iets mis"-codes,
// 2xx zonder bericht-id) is onduidelijk en telt als mogelijk afgeleverd.
const SEND_TIMEOUT_MS = 30000;
const META_GENERIC_ERRORS = new Set([1, 2, 131000]);
function isClearRejection(status, code) {
  return status >= 400 && status < 500 && code !== null && !META_GENERIC_ERRORS.has(code);
}

// ---------- Afmeldingen en status (webhook van Meta) ----------

// Getypte afmeldingen. Niet alleen losse woorden: ook zinnen als "Ik wil geen berichten meer" of
// "Stop alsjeblieft". Hoofdletters, leestekens, accenten en emoji tellen niet. Bij twijfel = afmelden
// (nooit meer een bericht is de veilige kant); een gewone vraag zonder zo'n zinsdeel telt niet.
// Zelfstandige naamwoorden voor "berichten" en "reclame".
const MSG_NOUN = String.raw`(?:bericht\w*|whatsapp\w*|apps|appjes?|reclame\w*|spam\w*|marketing|melding\w*|nieuwsbrie\w*|sms\w*|mail\w*|aanbieding\w*|notificatie\w*|contact)`;
// Werkwoorden voor "berichten sturen / contact opnemen".
const MSG_VERB = String.raw`(?:stuur\w*|sturen|verstuur\w*|app|appen|appt|contacteer\w*|contacteren|benader\w*|lastig\w*|ontvang\w*|bellen|bel|mailen|mail|berichten|sms|sms(?:en|t)|whatsappen|gecontacteerd|gebeld|gemaild|geappt|gestoord)`;
const W = String.raw`(?:\s+\w+)`; // één los woord ertussen
// Woorden waarmee iemand zegt wat hij wil (of niet wil).
const WISH = String.raw`(?:wil|wilt|willen|wens|wenst|wensen|hoef|hoeft|hoeven|graag|liever)`;
// "geen + berichten-woord" is een afmelding ("ik wens geen berichten te ontvangen", "graag geen contact"),
// behalve als het duidelijk een klacht is dat er iets níet aankwam ("ik heb geen bericht ontvangen",
// "ik krijg geen contact met jullie") en er geen wens-woord in staat.
const GEEN_MSG = new RegExp(String.raw`\bgeen${W}{0,2}\s+${MSG_NOUN}\b`);
const NOT_RECEIVED = new RegExp(String.raw`\b(?:heb|hebt|heeft|had|hadden|kreeg|kregen|krijg|krijgt|ontving|ontvingen|ontvang|zie|zag|kan|kon|kun|kunt|lukt)\b${W}{0,2}\s+geen${W}{0,2}\s+${MSG_NOUN}\b`);
const WISH_WORD = new RegExp(String.raw`\b${WISH}\b`);
const OPT_OUT_PATTERNS = [
  // Nederlands
  /\bstop(?!contact)\w*/, // stop, stoppen, stopt, stopzetten (niet: stopcontact)
  /\bafmeld\w*/, new RegExp(String.raw`\bmeld\b${W}{0,2}\s+af\b`), // afmelden, "meld me af", "hoe meld ik me af"
  /\buitschrijv\w*/, new RegExp(String.raw`\bschrijf\b${W}{0,2}\s+uit\b`),
  /\bspam\w*/, new RegExp(String.raw`\bgeen${W}?\s+(?:reclame\w*|marketing|nieuwsbrie\w*|aanbieding\w*)`),
  // "geen berichten meer", "geen whatsapp-berichten van jullie meer"
  new RegExp(String.raw`\bgeen${W}{0,2}\s+${MSG_NOUN}\b${W}{0,3}\s+meer\b`),
  // "ik wil dit niet meer", "hoef geen korting meer"
  new RegExp(String.raw`\b${WISH}\b${W}{0,3}\s+(?:niet|geen)\b${W}{0,2}\s+meer\b`),
  // "ik wens niet benaderd te worden", "ik wil niet dat jullie me appen"
  new RegExp(String.raw`\b${WISH}\b${W}{0,4}\s+(?:niet|geen)\b${W}{0,4}\s+${MSG_VERB}\b`),
  // "stuur me niet meer", "niet meer appen", "wil dit niet meer ontvangen"
  new RegExp(String.raw`\b${MSG_VERB}\b${W}{0,4}\s+niet\s+meer\b`),
  new RegExp(String.raw`\bniet\s+meer\b${W}{0,3}\s+${MSG_VERB}\b`),
  /\bgeen\s+(?:interesse|behoefte)\b/, /\bniet\s+(?:meer\s+)?geinteresseerd\b/,
  /\blaat\s+(?:me|mij)\s+(?:met\s+rust|los)\b/, /\b(?:hou|houd)\s+(?:(?:er|ermee|mee|nou|nu|eens|toch)\s+){0,4}op\b/, /\bophouden\b/,
  /\b(?:haal|verwijder)\w*\s+(?:me|mij|mijn\s+(?:nummer|telefoonnummer|gegevens))\b/,
  /\bblokkeer\w*|\bblokkeren\b/,
  // Engels
  /\bunsub\w*/, /\bopt\s*out\b/, /\bnot\s+interested\b/, /\bleave\s+me\s+alone\b/, /\btake\s+me\s+off\b/,
  /\bremove\s+(?:me|my\s+(?:number|phone|details))\b/,
  /\bno\s+more\s+(?:\w+\s+)?(?:message|text|whatsapp|spam|ads|marketing|notification)\w*/,
  /\b(?:don\s?t|do\s+not|no\s+longer)\s+(?:\w+\s+){0,4}(?:message|text|contact|whatsapp|send|write|bother|spam)\w*/, // "I do not wish to receive messages"
  /\bnever\s+(?:\w+\s+)?(?:message|text|contact|whatsapp|send|write|bother|spam)\w*/,
  // Duits en Pools (voor als er later landen bij komen)
  /\babmeld\w*/, /\bkeine\s+(?:\w+\s+)?(?:nachricht\w*|werbung|whatsapp\w*|spam)/, /\bnicht\s+mehr\s+(?:schreib|kontakt|send)\w*/,
  /\bwypisz\w*/, /\bnie\s+chce\b/,
];
// Korte berichten (hooguit 4 woorden) met "no more" of "geen meer" zijn altijd een afmelding.
const SHORT_OPT_OUT = /^(?:\w+\s+)?(?:no\s+more|geen\s+meer)\b/;

function normalizeText(text) {
  return String(text)
    .normalize("NFKD")
    .replace(/[\u0300-\u036f]/g, "") // accenten weg: "geïnteresseerd" → "geinteresseerd", "chcę" → "chce"
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, " ") // leestekens, emoji en apostrofs worden spatie: "don't" → "don t"
    .trim();
}

function isOptOutText(text) {
  if (!text) return false;
  const t = normalizeText(text);
  if (!t) return false;
  // "S.T.O.P" of "s t o p": letters aan elkaar ook nog eens bekijken.
  const glued = t.replace(/ /g, "");
  if (["stop", "afmelden", "uitschrijven", "unsubscribe"].includes(glued)) return true;
  if (t.split(" ").length <= 4 && SHORT_OPT_OUT.test(t)) return true;
  if (GEEN_MSG.test(t) && (!NOT_RECEIVED.test(t) || WISH_WORD.test(t))) return true;
  return OPT_OUT_PATTERNS.some((re) => re.test(t));
}

// Alle tekst die een klant kan sturen: gewoon bericht, knoptekst, keuze uit een lijst, of bijschrift bij een foto.
function messageText(msg) {
  return [
    msg.text?.body,
    msg.button?.text,
    msg.interactive?.button_reply?.title,
    msg.interactive?.list_reply?.title,
    msg.image?.caption,
    msg.video?.caption,
    msg.document?.caption,
  ].filter(Boolean).join(" \n ");
}

// Klopt de handtekening van Meta? (HMAC-SHA256 over de ruwe body met het App Secret)
function verifySignature(rawBody, header, secret) {
  if (!secret || !header) return false;
  const expected = "sha256=" + crypto.createHmac("sha256", secret).update(rawBody || Buffer.alloc(0)).digest("hex");
  const a = Buffer.from(String(header));
  const b = Buffer.from(expected);
  return a.length === b.length && crypto.timingSafeEqual(a, b);
}

// Naam die de klant zelf in WhatsApp gebruikt (value.contacts), als Meta die meestuurt.
function profileNameFor(contacts, from) {
  const list = Array.isArray(contacts) ? contacts : [];
  const hit = list.find((x) => String(x?.wa_id || "").replace(/\D/g, "") === from) || (list.length === 1 && !list[0]?.wa_id ? list[0] : null);
  return oneLine(hit?.profile?.name || "", 80) || null;
}

// Zonder id van Meta (zou niet moeten voorkomen) toch een vaste sleutel, zodat een herhaling niet dubbel komt.
function inboundId(msg, from) {
  if (msg.id) return String(msg.id).slice(0, 200);
  const h = crypto.createHash("sha256").update(JSON.stringify([from, msg.timestamp, msg.type, messageText(msg)])).digest("hex");
  return "geen-id:" + h;
}

// Mail-seintje starten zonder erop te wachten. Mislukt het, dan alleen een regel in de log:
// het bericht staat al in de database en Meta krijgt gewoon 200.
function startMail(info) {
  return Promise.resolve()
    .then(() => getNotify().notifyInbound(info))
    .catch((e) => {
      console.error(`  ✉ mail-seintje mislukt voor ${maskPhone(info.phone)}: ${scrubLog(e && e.message)}`);
      return { sent: false, reason: "fout" };
    });
}

async function handleWebhook(body) {
  const db = getDb();
  let optOuts = 0;
  let failed = 0;
  let saved = 0;
  const mails = [];
  for (const entry of body?.entry || []) {
    for (const change of entry?.changes || []) {
      const value = change?.value || {};

      // 1) Berichten van klanten: afmeldknop of getypte "stop", en elk bericht opslaan voor het dashboard.
      for (const msg of value.messages || []) {
        const from = String(msg.from || "").replace(/\D/g, "");
        if (!from) continue;
        let source = null;
        if (msg.button?.payload === OPT_OUT_PAYLOAD || msg.interactive?.button_reply?.id === OPT_OUT_PAYLOAD) {
          source = "knop";
        } else if (isOptOutText(messageText(msg))) {
          source = msg.type === "button" || msg.type === "interactive" ? "knop" : "tekst";
        }
        if (source) {
          await db.addOptOut(from, maskPhone(from), source);
          console.log(`  ⊘ afgemeld via ${source}: ${maskPhone(from)}`);
          optOuts++;
        }

        // Opslaan ná de afmelding. Lukt opslaan niet, dan 500 en stuurt Meta alles opnieuw;
        // de afmelding nog eens opslaan kan geen kwaad, en een bericht komt er maar één keer in (wa_message_id).
        const at = receivedAt(msg);
        const type = oneLine(msg.type || "onbekend", 30);
        const text = inboundText(msg);
        const profileName = profileNameFor(value.contacts, from);
        // Op de afmeldknop getikt, of alleen een duimpje/systeemmelding: hoeft niemand meer te lezen.
        const autoRead = source === "knop" || NO_WINDOW_TYPES.includes(type);
        const res = await db.saveInbound({
          waMessageId: inboundId(msg, from), phone: from, phoneMasked: maskPhone(from), phoneHash: hashPhone(from),
          profileName, type, text, isOptOut: !!source, receivedAt: at.toISOString(),
          readAt: autoRead ? at.toISOString() : null, contextId: msg.context?.id ? String(msg.context.id) : null,
        });
        if (!res?.isNew) {
          console.log(`  ✉ bericht van ${maskPhone(from)} was er al (dubbel van Meta), overgeslagen`);
          continue;
        }
        saved++;
        console.log(`  ✉ bericht van ${maskPhone(from)} opgeslagen (${type}${source ? ", afmelding" : ""})`);
        // Seintje alleen bij een echt bericht: niet bij een afmelding, duimpje of systeemmelding.
        if (!source && !NO_WINDOW_TYPES.includes(type)) {
          mails.push(startMail({
            phone: from, profileName, text, receivedAt: at.toISOString(),
            checkoutName: res.checkoutName || null, product: res.product || null,
          }));
        }
      }

      // 2) Afleverstatus: mislukt bericht noteren; "wil geen marketing" = afmelden.
      for (const st of value.statuses || []) {
        if (st.status !== "failed") continue;
        const err = (st.errors || [])[0] || {};
        failed++;
        // Alleen de foutcode met een eigen vaste omschrijving opslaan, nooit de tekst van Meta (die kan
        // namen, nummers of links bevatten). De code blijft vooraan, voor de v3-herkansing.
        if (st.id) await db.markFailedByWaId(st.id, statusErrorText(err.code));
        const to = String(st.recipient_id || "").replace(/\D/g, "");
        // Een testbericht ("Stuur test") zet niemand op de afmeldlijst, net als bij het versturen van een test.
        if (Number(err.code) === META_MARKETING_STOPPED && to && !(st.id && (await db.isTestMessage(st.id)))) {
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
  return { optOuts, failed, saved, mails };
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

// ---------- Antwoorden vanuit het dashboard ----------

const REPLY_WINDOW_CLOSED = "Meer dan 24 uur geleden: bel of mail de klant";
const META_OUTSIDE_WINDOW = 131047; // Meta: "Re-engagement message" = buiten het 24-uursvenster

/**
 * Gewoon tekstbericht aan een klant die ons zelf een bericht stuurde. Alleen binnen 24 uur na het
 * laatste bericht van die klant (regel van Meta). Testmodus en de hoofdschakelaar tellen hier niet:
 * het is altijd een antwoord aan iemand die zelf appte. Ook een afgemeld nummer mag een antwoord
 * op een eigen vraag krijgen (afmelden gaat over de herinneringen).
 * seenUpTo = hoogste bericht-id dat in het dashboard te zien was: alleen die berichten tellen daarna
 * als beantwoord (een vraag die tijdens het versturen binnenkomt blijft ongelezen).
 * Geeft { status, ok?, error?, windowClosed?, unclear?, duplicate?, retryable? } (status = HTTP-code).
 * retryable = zeker niet verstuurd, opnieuw proberen mag. Zonder retryable: niet blind opnieuw.
 */
async function replyToCustomer({ phone, text, clientId, sentBy, seenUpTo } = {}) {
  const db = getDb();
  const to = String(phone || "").replace(/\D/g, "");
  if (!/^\d{8,15}$/.test(to)) return { status: 400, retryable: true, error: "Ongeldig nummer" };
  const body = cleanText(text, MAX_REPLY + 1);
  if (!body) return { status: 400, retryable: true, error: "Het antwoord is leeg" };
  if (body.length > MAX_REPLY) return { status: 400, retryable: true, error: `Het antwoord is te lang (hooguit ${MAX_REPLY} tekens)` };
  const cid = /^[A-Za-z0-9_-]{8,64}$/.test(String(clientId || "")) ? String(clientId) : crypto.randomUUID();
  const c = cfg();
  if (!c.metaPhoneId || !c.metaToken) return { status: 503, retryable: true, error: "META_PHONE_ID of META_TOKEN ontbreekt in Railway" };

  const last = await db.lastInboundAt(to, NO_WINDOW_TYPES);
  if (!last) return { status: 404, retryable: true, error: "Van dit nummer kwam geen bericht binnen; antwoorden kan alleen op een klantbericht" };
  if (!replyWindow(last).open) return { status: 409, retryable: true, error: REPLY_WINDOW_CLOSED, windowClosed: true };

  // Grens vóór het versturen vastleggen: wat daarna binnenkomt, is niet beantwoord.
  const maxId = await db.maxInboundId(to);
  const seen = Number.isInteger(Number(seenUpTo)) && Number(seenUpTo) > 0 ? Math.min(Number(seenUpTo), maxId) : maxId;

  // Eerst vastleggen, dan versturen: een dubbelklik (zelfde clientId) gaat er maar één keer uit.
  const id = await db.claimReply({ clientId: cid, phone: to, phoneMasked: maskPhone(to), text: body, sentBy: sentBy || null });
  if (!id) return { status: 409, error: "Dit antwoord is al eens verstuurd (kijk in het gesprek); het gaat niet nog een keer", duplicate: true };

  const res = await sendText(to, body);
  if (res.ok) {
    // Verstuurd is verstuurd: gaat het bijwerken van de database daarna mis, dan toch "ok" (anders
    // denkt het dashboard dat het mislukte en stuurt iemand het nog een keer).
    try {
      await db.finishReply(id, { status: "sent", waMessageId: res.id });
      await db.markInboundReplied(to, seen);
    } catch (e) {
      console.error(`  ↩ antwoord naar ${maskPhone(to)} verstuurd, maar opslaan van de status mislukte: ${scrubLog(e && e.message)}`);
    }
    console.log(`  ↩ antwoord verstuurd naar ${maskPhone(to)}`);
    return { status: 200, ok: true, id };
  }
  const err = scrubSecrets(`${res.error.code ?? "?"}: ${res.error.message}`);
  if (res.unclear) {
    await db.finishReply(id, { status: "unknown", error: err });
    console.error(`  ↩ antwoord naar ${maskPhone(to)}: onduidelijk (${scrubLog(res.error.message)})`);
    return { status: 502, unclear: true, error: "Onduidelijk antwoord van Meta: misschien is het bericht wél aangekomen. Niet zomaar opnieuw versturen." };
  }
  await db.finishReply(id, { status: "failed", error: err });
  console.error(`  ↩ antwoord naar ${maskPhone(to)} geweigerd: ${scrubLog(err)}`);
  if (Number(res.error.code) === META_OUTSIDE_WINDOW) {
    return { status: 409, retryable: true, windowClosed: true, error: `${REPLY_WINDOW_CLOSED} (Meta zegt: buiten de 24 uur)` };
  }
  return { status: 502, retryable: true, error: `Meta weigerde het bericht: ${err}` };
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
    sent: 0, failed: 0, unknown: 0, checkouts: 0, withDiscount: 0, withoutDiscount: 0,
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

    // v3-templates (met foto): een checkout waarvan Meta later meldde dat de foto niet te laden was,
    // krijgt één herkansing zonder foto.
    const photoTemplates = [c0.templateWithV3, c0.templateWithoutV3, c0.templateWithV5, c0.templateWithoutV5];
    for (const r of due) {
      let photoRetry = false;
      if (await db.hasSent(c.id, r.n)) {
        if (!(await db.canRetryWithoutPhoto(c.id, r.n, photoTemplates))) continue;
        photoRetry = true;
      }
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

      const nameFallback = s.nameFallback?.[langKey(metaLang)] || "there";
      const fullFirstName = firstNameOf(c, nameFallback);
      // v2 en v3 moeten kort blijven: een heel lange voornaam wordt de gewone begroeting.
      const shortFirstName = fullFirstName.length > V2_MAX_NAME ? nameFallback : fullFirstName;
      // Fototemplate: v5 (kortere tekst) zodra Meta die goedkeurde, anders v3. Beide gaan als "v3" (met foto).
      // v3 (productfoto + korte naam) alleen als Meta hem goedkeurde én er een geschikte foto is; bij de
      // herkansing na een mislukte foto nooit. Anders v2 als die is goedgekeurd, anders v1.
      // Dezelfde keuze en opbouw gebruikt "Stuur test" in het dashboard (chooseMessage/buildMessage).
      const choice = await chooseMessage(!!discount, metaLang, () => checkoutPhoto(c), { noPhoto: photoRetry });
      const { fallbackKind } = choice;
      const msgCtx = { ...choice, discount: !!discount, pct: discount?.percentText, fullFirstName, shortFirstName };
      const messageFor = (kind) => buildMessage(kind, msgCtx);
      let msg = messageFor(choice.photo ? "v3" : fallbackKind);
      const targetUrl = discount ? discountUrl(c.abandonedCheckoutUrl, discount.code) : c.abandonedCheckoutUrl;
      const plan = {
        checkout: c.name, reminder: r.n, phone: maskPhone(phone), country, template: msg.template,
        discount: discount ? `${discount.code} (${discount.percentText}%)` : null, note: discountNote,
      };
      if (dryRun) { out.planned.push(plan); continue; }

      // Eerst vastleggen, dan pas versturen: valt de app halverwege om, dan nooit dubbel.
      // (Herkansing zonder foto: de bestaande, mislukte regel wordt pas vlak vóór versturen opnieuw geclaimd.)
      if (!photoRetry) {
        const claimed = await db.claimSend({
          checkoutId: c.id, checkoutName: c.name, reminder: r.n, phoneMasked: maskPhone(phone), phoneHash: hashPhone(phone),
          firstName: msg.firstName, amount: parseFloat(c.totalPriceSet?.shopMoney?.amount || 0), product: c.lineItems?.nodes?.[0]?.title || "",
          lang: langKey(metaLang), country, template: msg.template, discountCode: discount ? discount.code : null,
        });
        if (!claimed) continue;
      }
      const linkCode = await db.getOrCreateLink(c.id, r.n, targetUrl);

      // Laatste controle vlak vóór versturen: zijn de instellingen tijdens de run veranderd
      // (wat dan ook: aan/uit, testmodus, opt-in, startmoment, korting...), dan stoppen.
      // En de klant kan zich net hebben afgemeld.
      const now = await db.getSettings();
      let why = JSON.stringify(mergeSettings(now)) !== fingerprint ? "stopped" : settingsBlock(now, country, phone, false);
      if (!why && (await db.isOptedOut(phone))) why = "optOut";
      if (why) {
        if (!photoRetry) await db.releaseClaim(c.id, r.n);
        out.skipped[why]++;
        if (why === "stopped") break checkoutLoop;
        continue;
      }
      if (photoRetry) {
        const reclaimed = await db.reclaimWithoutPhoto(c.id, r.n, photoTemplates, {
          template: msg.template, discountCode: discount ? discount.code : null, firstName: msg.firstName,
        });
        if (!reclaimed) continue; // een andere run was sneller
        console.log(`  ↻ foto kwam niet aan bij ${c.name}; herkansing zonder foto (${msg.template})`);
      }

      const optOutButton = now.optOutButton !== false;
      const sendMsg = (m) => sendReminder(phone, m, metaLang, { linkCode, targetUrl, reminder: r.n, optOutButton });
      let { res, buttonParam } = await sendMsg(msg);
      // Foutmelding van Meta veilig maken: geen link met checkout-sleutel, geen geheimen, nummers of voornaam.
      const metaErr = () => cleanMetaError(res.error, buttonParam, msg.firstName, nameFallback);
      // v3 zeker geweigerd om de foto, de kop of het template: meteen zonder foto (v2, anders v1).
      if (msg.kind === "v3" && !res.ok && !res.unclear && V3_FALLBACK_CODES.has(Number(res.error.code))) {
        console.error(`  ! ${msg.template} → ${maskPhone(phone)} geweigerd (${metaErr()}); zelfde bericht zonder foto (${c.name})`);
        if (TEMPLATE_GONE_CODES.has(Number(res.error.code))) markTemplateUnusable(msg.template, metaLang);
        // Vlak vóór de tweede poging opnieuw controleren: instellingen veranderd of klant net afgemeld,
        // dan niet. v3 is zeker niet afgeleverd en blijft als mislukt staan.
        const again = await db.getSettings();
        let whyNot = JSON.stringify(mergeSettings(again)) !== fingerprint ? "stopped" : settingsBlock(again, country, phone, false);
        if (!whyNot && (await db.isOptedOut(phone))) whyNot = "optOut";
        if (whyNot) {
          await db.markFailed(c.id, r.n, metaErr());
          out.failed++;
          console.error(`  ✗ ${msg.template} → ${maskPhone(phone)}: geen tweede poging (${whyNot === "stopped" ? "instellingen veranderd" : "afgemeld"})`);
          if (whyNot === "stopped") break checkoutLoop;
          continue;
        }
        msg = messageFor(fallbackKind);
        await db.updateClaimTemplate(c.id, r.n, msg.template);
        ({ res, buttonParam } = await sendMsg(msg));
      }
      const template = msg.template;
      if (res.ok) {
        await db.markSent(c.id, r.n, res.id);
        out.sent++;
        if (discount) out.withDiscount++;
        else out.withoutDiscount++;
        console.log(`  ✓ ${template} [${metaLang}] → ${maskPhone(phone)} (${c.name}, herinnering ${r.n})`);
      } else if (res.unclear) {
        // Onduidelijk (bv. antwoord weggevallen): misschien is het bericht wél aangekomen. Telt dus
        // mee voor de afkoelperiode van het nummer en wordt nooit opnieuw geprobeerd.
        await db.markUnknown(c.id, r.n, metaErr());
        out.unknown++;
        console.error(`  ? ${template} → ${maskPhone(phone)}: onduidelijk (${metaErr()}), telt als verstuurd`);
      } else {
        // Duidelijk afgewezen door Meta = niet afgeleverd. Niet opnieuw proberen (anders elke 5 minuten weer).
        await db.markFailed(c.id, r.n, metaErr());
        out.failed++;
        console.error(`  ✗ ${template} → ${maskPhone(phone)}: ${metaErr()}`);
        if (Number(res.error.code) === META_MARKETING_STOPPED) await db.addOptOut(phone, maskPhone(phone), "whatsapp-instelling");
      }
      await sleep(300);
      break; // hooguit één bericht per checkout per run
    }
  }
  const sk = out.skipped;
  console.log(
    `[run ${new Date().toISOString()}]${dryRun ? " PROEF" : ""} ${out.checkouts} checkouts · ${out.sent} verstuurd (${out.withDiscount} met korting) · ${out.failed} mislukt · ${out.unknown} onduidelijk · overgeslagen: ${JSON.stringify(sk)}`
  );
  return out;
}

const getLastRun = () => lastRun;

// ---------- "Stuur test" vanuit het dashboard ----------
// Stijn ziet hoe een herinnering op zijn telefoon binnenkomt, zonder op een echte verlaten checkout te
// wachten. Zelfde keuze, parameters, foto en knoppen als een echte herinnering (chooseMessage, buildMessage,
// sendReminder, pickPhoto). Alleen naar een nummer dat bij Testnummers staat. Testberichten staan in een
// eigen tabel (test_messages): ze tellen niet mee in de cijfers, de afkoelperiode of de afmeldingen.

const TEST_LIMIT_PER_HOUR = 10; // Meta rekent per marketingbericht
const TEST_KINDS = ["auto", "v5", "v3", "v2", "v1"];
const TEST_LANG = "nl"; // testnummers zijn NL/BE; de templates bestaan alleen in het Nederlands
const TEST_MEDIUM = "test"; // utm_medium van de knop

const TEST_PRODUCT_FIELDS = `
  id title handle status tags
  korteNaam: metafield(namespace: "dmx", key: "korte_naam") { value }
  dmxTitel: metafield(namespace: "dmx", key: "titel") { value }
  featuredMedia { ... on MediaImage { image { url } } }
  priceRangeV2 { minVariantPrice { amount } }`;
const TEST_PRODUCTS_QUERY = `
  query TestProducts($cursor: String) {
    products(first: 100, after: $cursor, query: "status:active", sortKey: TITLE) {
      pageInfo { hasNextPage endCursor }
      nodes { ${TEST_PRODUCT_FIELDS} }
    }
  }`;
const TEST_PRODUCT_QUERY = `
  query TestProduct($id: ID!) {
    product(id: $id) { ${TEST_PRODUCT_FIELDS} }
  }`;

// Een product als winkelwagenregel, zodat precies dezelfde foto- en naamkeuze geldt als bij een klant
// (pickPhoto: alleen de hoofdfoto van de Shopify-CDN; geen cadeau, verzekerde verzending of product van € 0).
function productAsLine(p) {
  const price = String(p?.priceRangeV2?.minVariantPrice?.amount ?? "0");
  return { title: p?.title, originalTotalPriceSet: { shopMoney: { amount: price } }, discountedTotalPriceSet: { shopMoney: { amount: price } }, product: p };
}

// Actief product met foto → { id, title, name, photo, thumb, path }, anders null.
function testProduct(p) {
  if (!p || p.status !== "ACTIVE" || !/^gid:\/\/shopify\/Product\/\d{1,20}$/.test(String(p.id || "")) || !p.handle) return null;
  const photo = pickPhoto([productAsLine(p)]);
  if (!photo) return null;
  const thumb = new URL(photo.url);
  thumb.searchParams.set("width", "120");
  return {
    id: p.id, title: cleanName(p.title).slice(0, 120), name: photo.name, photo, thumb: thumb.toString(),
    path: `/products/${encodeURIComponent(String(p.handle))}`,
  };
}

let testProductsCache = { at: 0, list: null };
async function listTestProducts() {
  if (testProductsCache.list && Date.now() - testProductsCache.at < 10 * 60000) return testProductsCache.list;
  let nodes = [];
  let cursor = null;
  let pages = 0;
  do {
    const data = await shopifyGraphQL(TEST_PRODUCTS_QUERY, { cursor });
    nodes = nodes.concat(data.products?.nodes || []);
    const pi = data.products?.pageInfo || {};
    cursor = pi.hasNextPage ? pi.endCursor : null;
  } while (cursor && ++pages < 5);
  const list = nodes.map(testProduct).filter(Boolean).sort((a, b) => a.name.localeCompare(b.name, "nl"));
  testProductsCache = { at: Date.now(), list };
  return list;
}

const TEMPLATE_LABELS = {
  APPROVED: "goedgekeurd", PENDING: "in beoordeling", IN_APPEAL: "in beoordeling (bezwaar)", REJECTED: "afgekeurd",
  PAUSED: "gepauzeerd", DISABLED: "uitgeschakeld", NOT_FOUND: "nog niet ingediend",
  UNUSABLE: "net geweigerd door Meta", UNKNOWN: "onbekend",
};
const templateLabel = (st) => TEMPLATE_LABELS[st] || String(st || "onbekend").toLowerCase().replace(/_/g, " ");

// Wat een klant nu krijgt (met een productfoto): v5 → v3 → v2 → v1, zoals chooseMessage.
function autoKind(st) {
  if (st.v5.status === "APPROVED") return "v5";
  if (st.v3.status === "APPROVED") return "v3";
  if (st.v2.status === "APPROVED") return "v2";
  return "v1";
}

// Meta-foutcodes bij het versturen, in gewone taal.
const SEND_ERRORS = {
  ...STATUS_ERRORS,
  10: "het Meta-token mag dit niet (rechten)",
  100: "Meta vond een parameter ongeldig",
  190: "het Meta-token (META_TOKEN) is verlopen of ongeldig",
  200: "het Meta-token mag dit niet (rechten)",
  368: "het WhatsApp-account is tijdelijk geblokkeerd door Meta",
  130429: "te veel berichten tegelijk (limiet van Meta)",
  131008: "er ontbreekt een verplichte parameter",
  131009: "een parameter klopt niet",
  131021: "afzender en ontvanger zijn hetzelfde nummer",
  131030: "dit nummer staat niet op de lijst van toegestane ontvangers bij Meta",
  131031: "het WhatsApp-account is vergrendeld",
  131050: "dit nummer heeft marketing van Drivemax uitgezet in WhatsApp",
  132000: "het aantal parameters klopt niet met de template",
  132001: "de template bestaat niet (in het Nederlands) bij Meta",
  132005: "de tekst wordt te lang na het invullen",
  132007: "Meta vindt de inhoud in strijd met het beleid",
  132012: "een parameter heeft de verkeerde vorm",
  132015: "de template is gepauzeerd door Meta",
  132016: "de template is uitgeschakeld door Meta",
  133010: "het afzendnummer is niet geregistreerd bij Meta",
};
function sendErrorText(code, cleaned) {
  const known = code != null && SEND_ERRORS[code];
  // Onbekende code: Meta's eigen (opgeschoonde) tekst erbij, anders weet niemand wat er mis is.
  return known ? `${code}: ${known}` : `${cleaned}`;
}

// Wat er voor een test in Railway moet staan (alleen namen, nooit waarden).
function testMissingConfig() {
  const c = cfg();
  const missing = [];
  if (!c.store) missing.push("SHOPIFY_STORE");
  if (!c.shopifyToken && !(c.clientId && c.clientSecret)) missing.push("SHOPIFY_CLIENT_ID + SHOPIFY_CLIENT_SECRET");
  if (!c.metaPhoneId) missing.push("META_PHONE_ID");
  if (!c.metaToken) missing.push("META_TOKEN");
  return missing;
}

// Voornaam in de test: de naam van de login (ADMIN_USER, standaard "stijn" → "Stijn").
function testFirstName(sentBy, fallback) {
  const raw = cleanParam(String(sentBy || "").replace(/[^\p{L}\p{M}' -]/gu, ""));
  return raw ? raw.charAt(0).toUpperCase() + raw.slice(1) : fallback;
}

// Alles voor het testblok in het dashboard: testnummers, templates met Meta-status, korting, producten, limiet.
async function testOptions() {
  const db = getDb();
  const s = await db.getSettings();
  const missing = testMissingConfig();
  const templates = {};
  for (const withDiscount of [true, false]) {
    const names = templateSet(withDiscount);
    const st = {};
    for (const kind of ["v5", "v3", "v2", "v1"]) {
      const status = missing.length ? "UNKNOWN" : await templateStatus(names[kind], TEST_LANG);
      st[kind] = { name: names[kind], status, label: templateLabel(status), approved: status === "APPROVED" };
    }
    st.auto = autoKind(st);
    templates[withDiscount ? "with" : "without"] = st;
  }
  const code = s.discount?.code || "";
  let discount = { code, ok: false, reason: "Geen kortingscode ingesteld" };
  if (code && !missing.length) {
    const info = await getDiscountInfo(code, s.discount?.minHoursLeft ?? 24);
    discount = { code, ok: info.ok, percentText: info.percentText || null, reason: info.ok ? null : info.reason || "code niet bruikbaar" };
  }
  let products = [];
  let productsError = null;
  if (!missing.length) {
    try {
      products = await listTestProducts();
    } catch (e) {
      console.error(`  ! testproducten niet op te halen: ${scrubLog(e.message, 160)}`);
      productsError = "Producten niet op te halen uit Shopify (heeft de app read_products?)";
    }
  }
  const def = products.find((p) => /^plugwave\b/i.test(p.name) || /^plugwave\b/i.test(p.title)) || products[0] || null;
  const usage = await db.testUsage();
  return {
    phones: (s.testPhones || []).map((p) => ({ phone: p, masked: maskPhone(p) })),
    templates, discount,
    products: products.map(({ id, title, name, thumb }) => ({ id, title, name, thumb })),
    defaultProductId: def ? def.id : null, productsError,
    limit: { max: TEST_LIMIT_PER_HOUR, used: usage.used, resetAt: usage.resetAt },
    optOutButton: s.optOutButton !== false, missing,
  };
}

let testBusy = false;

/**
 * Eén testbericht naar een testnummer. Geeft { status (HTTP), ok?, error?, ... }.
 * template: "auto" (wat een klant nu krijgt) of "v5"/"v3"/"v2"/"v1"; productId: Shopify-product-id;
 * withDiscount: true/false; sentBy: de ingelogde gebruiker.
 */
async function sendTestReminder({ phone, template, productId, withDiscount, sentBy } = {}) {
  const kind = String(template || "");
  if (!TEST_KINDS.includes(kind)) return { status: 400, error: "Kies een template" };
  if (typeof withDiscount !== "boolean") return { status: 400, error: "Kies met of zonder korting" };
  const pid = String(productId || "");
  if (!/^gid:\/\/shopify\/Product\/\d{1,20}$/.test(pid)) return { status: 400, error: "Kies een product" };
  const missing = testMissingConfig();
  if (missing.length) return { status: 503, error: `Nog niet ingesteld in Railway: ${missing.join(", ")}` };
  // Eén test tegelijk (dubbelklik); de limiet zelf staat in de database.
  if (testBusy) return { status: 409, error: "Er wordt al een test verstuurd; wacht even" };
  testBusy = true;
  try {
    return await doTestSend({ phone, kind, pid, withDiscount, sentBy });
  } finally {
    testBusy = false;
  }
}

async function doTestSend({ phone, kind, pid, withDiscount, sentBy }) {
  const db = getDb();
  const c = cfg();
  const s = await db.getSettings();

  // Alleen naar een nummer dat bij Testnummers staat (geen vrij invulveld).
  const testPhones = s.testPhones || [];
  if (!testPhones.length) return { status: 400, error: "Er staat nog geen testnummer bij de instellingen. Vul je eigen 06-nummer in bij Testnummers en sla op." };
  const to = String(phone || "").replace(/\D/g, "");
  if (!testPhones.includes(to)) return { status: 403, error: "Testen kan alleen naar een nummer dat bij Testnummers staat." };

  // Product vers uit Shopify: actief, met hoofdfoto (zelfde foto en korte naam als bij een klant).
  let product;
  try {
    const data = await shopifyGraphQL(TEST_PRODUCT_QUERY, { id: pid });
    product = testProduct(data?.product);
  } catch (e) {
    console.error(`  ! testproduct niet op te halen: ${scrubLog(e.message, 160)}`);
    return { status: 502, error: "Het product is niet op te halen uit Shopify. Probeer het zo nog eens." };
  }
  if (!product) return { status: 400, error: "Dit product is niet actief of heeft geen hoofdfoto in Shopify." };

  // Korting: vers in Shopify gecontroleerd, net als vlak vóór een echte herinnering.
  let discount = null;
  if (withDiscount) {
    const code = s.discount?.code;
    if (!code) return { status: 409, discountProblem: true, error: "Er is geen kortingscode ingesteld; kies 'zonder korting'." };
    const info = await getDiscountInfo(code, s.discount.minHoursLeft ?? 24, { fresh: true });
    if (!info.ok) {
      return { status: 409, discountProblem: true,
        error: `Kortingscode ${code} werkt nu niet (${info.reason || "niet bruikbaar"}). Klanten krijgen nu het bericht zonder korting; kies 'zonder korting'.` };
    }
    discount = info;
  }

  const nameFallback = s.nameFallback?.[TEST_LANG] || "there";
  const fullFirstName = testFirstName(sentBy, nameFallback);
  const shortFirstName = fullFirstName.length > V2_MAX_NAME ? nameFallback : fullFirstName;

  // Template: automatisch precies zoals bij een klant, of de gekozen versie (alleen als Meta hem goedkeurde).
  let choice;
  let firstKind;
  const notApproved = (k, name, st) => ({
    status: 409, notApproved: true, template: name, templateStatus: st,
    error: `${k} (${name}) is ${templateLabel(st)} bij Meta. Versturen kan pas als Meta hem goedkeurt.`,
  });
  if (kind === "auto") {
    choice = await chooseMessage(withDiscount, TEST_LANG, async () => product.photo);
    firstKind = choice.photo ? "v3" : choice.fallbackKind;
    if (firstKind === "v1") {
      // v1 is de laatste terugval; is die ook niet goedgekeurd, dan krijgt een klant nu niets.
      const st = await templateStatus(choice.names.v1, TEST_LANG);
      if (st !== "APPROVED") return notApproved("v1", choice.names.v1, st);
    }
  } else {
    const names = templateSet(withDiscount);
    const st = await templateStatus(names[kind], TEST_LANG);
    if (st !== "APPROVED") return notApproved(kind, names[kind], st);
    const photoKind = kind === "v5" || kind === "v3";
    choice = { names: { ...names, photo: photoKind ? names[kind] : names.v3 }, photo: photoKind ? product.photo : null, fallbackKind: kind === "v1" ? "v1" : "v2" };
    firstKind = photoKind ? "v3" : kind;
  }
  const ctx = { ...choice, discount: !!discount, pct: discount?.percentText, fullFirstName, shortFirstName };
  let msg = buildMessage(firstKind, ctx);

  // Knop: de productpagina op www.drivemax.nl (er is geen echte checkout), met de code erop als er korting is.
  const productUrl = c.shopLinkBase + product.path;
  const targetUrl = discount ? productDiscountUrl(productUrl, discount.code) : productUrl;
  // v1 heeft een korte link (go.drivemax.nl/r/...): die wijst naar hetzelfde adres, met utm_medium=test.
  const linkUrl = `${c.shopLinkBase}/${shopLinkSuffix(targetUrl, 1, TEST_MEDIUM)}`;

  // Eerst vastleggen (met de limiet van 10 per uur), dan versturen. Elke poging bij Meta is één test.
  const claimFor = (m) => db.claimTestSend({
    sentBy: sentBy || null, phoneMasked: maskPhone(to), firstName: m.firstName, template: m.template,
    product: product.name, discountCode: discount ? discount.code : null, linkUrl,
  }, TEST_LIMIT_PER_HOUR);
  const limitText = (cl) => {
    const at = cl.resetAt ? new Date(cl.resetAt).toLocaleTimeString("nl-NL", { hour: "2-digit", minute: "2-digit", timeZone: "Europe/Amsterdam" }) : null;
    return `Limiet bereikt: hooguit ${TEST_LIMIT_PER_HOUR} tests per uur${at ? `. Weer mogelijk vanaf ${at}` : ""}.`;
  };
  let claim = await claimFor(msg);
  if (claim.limited) return { status: 429, limited: true, used: claim.used, max: TEST_LIMIT_PER_HOUR, error: limitText(claim) };

  const opts = { linkCode: claim.linkCode, targetUrl, reminder: 1, optOutButton: s.optOutButton !== false, medium: TEST_MEDIUM };
  let note = null;
  let { res, buttonParam } = await sendReminder(to, msg, TEST_LANG, opts);
  const metaErr = () => cleanMetaError(res.error, buttonParam, msg.firstName, nameFallback);
  // Automatisch: precies als een echte herinnering. Weigert Meta de foto/het fototemplate zeker, dan
  // meteen hetzelfde bericht zonder foto (v2, anders v1). Die tweede poging telt als eigen test (limiet), en
  // gaat alleen als Meta dat template goedkeurde.
  if (kind === "auto" && msg.kind === "v3" && !res.ok && !res.unclear && V3_FALLBACK_CODES.has(Number(res.error.code))) {
    const first = msg.template;
    const firstText = sendErrorText(res.error.code, metaErr());
    await db.finishTestSend(claim.id, { status: "failed", error: metaErr(), template: first });
    console.error(`  ! TEST ${first} geweigerd (${metaErr()}); zelfde bericht zonder foto`);
    if (TEMPLATE_GONE_CODES.has(Number(res.error.code))) markTemplateUnusable(first, TEST_LANG);
    const fallback = buildMessage(choice.fallbackKind, ctx);
    const fbVersion = fallback.kind;
    const stop = (status, error, extra = {}) => ({ status, ok: false, template: first, version: "?", used: claim.used, max: TEST_LIMIT_PER_HOUR, error, ...extra });
    if (fallback.kind === "v1") {
      const st = await templateStatus(fallback.template, TEST_LANG);
      if (st !== "APPROVED") {
        return stop(502, `Meta weigerde ${first} (${firstText}). Een klant krijgt dan ${fbVersion} zonder foto, maar die is ${templateLabel(st)} bij Meta: er ging niets uit.`, { templateStatus: st });
      }
    }
    const claim2 = await claimFor(fallback);
    if (claim2.limited) {
      return stop(429, `Meta weigerde ${first} (${firstText}). De poging zonder foto is niet gedaan: ${limitText(claim2)}`, { limited: true });
    }
    claim = claim2;
    msg = fallback;
    note = `${first} werd geweigerd (${firstText}); daarom zonder foto verstuurd, net als bij een klant (telt als tweede test).`;
    ({ res, buttonParam } = await sendReminder(to, msg, TEST_LANG, { ...opts, linkCode: claim.linkCode }));
  } else if (!res.ok && !res.unclear && TEMPLATE_GONE_CODES.has(Number(res.error.code))) {
    markTemplateUnusable(msg.template, TEST_LANG);
  }

  const version = Object.keys(choice.names).find((k) => k !== "photo" && choice.names[k] === msg.template) || "?";
  if (res.ok) {
    await db.finishTestSend(claim.id, { status: "sent", waMessageId: res.id, template: msg.template });
    console.log(`  ✓ TEST ${msg.template} verstuurd naar een testnummer${sentBy ? ` (door ${oneLine(sentBy, 30)})` : ""}`);
    return { status: 200, ok: true, id: res.id, template: msg.template, version, note, used: claim.used, max: TEST_LIMIT_PER_HOUR };
  }
  const err = metaErr();
  if (res.unclear) {
    await db.finishTestSend(claim.id, { status: "unknown", error: err, template: msg.template });
    console.error(`  ? TEST ${msg.template}: onduidelijk (${err})`);
    return { status: 502, unclear: true, template: msg.template, version, note, used: claim.used, max: TEST_LIMIT_PER_HOUR,
      error: "Onduidelijk antwoord van Meta: misschien komt het bericht toch binnen. Kijk eerst op je telefoon voordat je opnieuw test." };
  }
  // Duidelijk geweigerd. Een test zet nooit iemand op de afmeldlijst (ook niet bij 131050).
  await db.finishTestSend(claim.id, { status: "failed", error: err, template: msg.template });
  console.error(`  ✗ TEST ${msg.template}: ${err}`);
  return { status: 502, ok: false, template: msg.template, version, note, used: claim.used, max: TEST_LIMIT_PER_HOUR,
    error: `Meta weigerde het bericht: ${sendErrorText(res.error.code, err)}` };
}

module.exports = {
  runRecovery,
  isTemplateApproved,
  templateStatus,
  sendTestReminder,
  testOptions,
  TEST_LIMIT_PER_HOUR,
  shopLinkSuffix,
  pickPhoto,
  photoUrl,
  shortProductName,
  _resetTemplateCache: () => templateStatusCache.clear(),
  getRecovered,
  getDiscountInfo,
  handleWebhook,
  webhookStatus,
  replyToCustomer,
  REPLY_WINDOW_CLOSED,
  verifySignature,
  missingConfig,
  getLastRun,
  normalizePhone,
  discountUrl,
  percentText,
  OPT_OUT_PAYLOAD,
  isOptOutText,
  _setTestHooks,
};
