/**
 * Recovery-logica:
 * - abandoned checkouts ophalen uit Shopify
 * - taal bepalen op basis van land klant (NL/BE→nl, DE/AT→de, PL→pl, rest→en)
 * - telefoonnummer normaliseren per land
 * - korte doorstuurlink maken (eigen domein) i.p.v. de lange Shopify-URL
 * - WhatsApp template versturen in de juiste taal via Meta Cloud API
 * - dedup via Postgres (nooit 2x hetzelfde bericht naar dezelfde checkout)
 * - afmeldingen respecteren (afmeldknop of "stop" terugsturen)
 */
const db = require("./db");

const SHOPIFY_STORE = process.env.SHOPIFY_STORE;
const SHOPIFY_TOKEN = process.env.SHOPIFY_TOKEN;
const META_PHONE_ID = process.env.META_PHONE_ID;
const META_TOKEN = process.env.META_TOKEN;
const TEMPLATE_1 = process.env.TEMPLATE_1 || "checkout_reminder_1";
const TEMPLATE_2 = process.env.TEMPLATE_2 || "checkout_reminder_2";
// Shopify verwijdert API-versies na 12 maanden; overschrijfbaar via env zonder code-wijziging.
const API_VERSION = process.env.SHOPIFY_API_VERSION || "2026-07";
const META_VERSION = process.env.META_API_VERSION || "v23.0";

// Basis van de korte link, bv. https://go.drivemax.nl. Zonder slash op het eind.
const PUBLIC_URL = (
  process.env.PUBLIC_URL ||
  (process.env.RAILWAY_PUBLIC_DOMAIN ? `https://${process.env.RAILWAY_PUBLIC_DOMAIN}` : "")
).replace(/\/+$/, "");

// land → WhatsApp template-taalcode (Meta language codes)
// Uitbreiden (bv. RouteGuard/FR): voeg regel toe + maak template-vertaling aan in Meta.
const COUNTRY_LANG = {
  NL: "nl", BE: "nl",
  DE: "de", AT: "de", CH: "de",
  PL: "pl",
  GB: "en_GB", UK: "en_GB", IE: "en_GB", US: "en_GB",
};
const DEFAULT_LANG = "en_GB";
// interne key (voor settings/stats): en_GB → "en"
const langKey = (metaLang) => metaLang.split("_")[0];

// land → landcode voor lokale nummers die met 0 beginnen
const DIAL = { NL: "31", BE: "32", DE: "49", AT: "43", CH: "41", PL: "48", GB: "44", UK: "44", IE: "353" };

// ---------- Shopify ----------

async function shopifyGraphQL(query, variables = {}) {
  const res = await fetch(`https://${SHOPIFY_STORE}/admin/api/${API_VERSION}/graphql.json`, {
    method: "POST",
    headers: { "Content-Type": "application/json", "X-Shopify-Access-Token": SHOPIFY_TOKEN },
    body: JSON.stringify({ query, variables }),
  });
  const json = await res.json();
  if (json.errors) throw new Error(JSON.stringify(json.errors));
  return json.data;
}

async function getAbandonedCheckouts(sinceISO) {
  const query = `
    query($q: String!, $cursor: String) {
      abandonedCheckouts(first: 50, query: $q, after: $cursor) {
        pageInfo { hasNextPage endCursor }
        nodes {
          id name createdAt abandonedCheckoutUrl
          totalPriceSet { shopMoney { amount } }
          customer {
            firstName
            defaultPhoneNumber { phoneNumber marketingState }
            defaultAddress { phone countryCodeV2 }
          }
          billingAddress { phone countryCodeV2 }
          shippingAddress { phone countryCodeV2 }
          lineItems(first: 1) { nodes { title } }
        }
      }
    }`;
  const q = `created_at:>'${sinceISO}'`;
  let nodes = [], cursor = null;
  do {
    const data = await shopifyGraphQL(query, { q, cursor });
    nodes = nodes.concat(data.abandonedCheckouts.nodes);
    const pi = data.abandonedCheckouts.pageInfo;
    cursor = pi.hasNextPage ? pi.endCursor : null;
  } while (cursor);
  return nodes;
}

// Recovered revenue via kortingscode (attributie reminder 2)
let recoveredCache = { at: 0, data: null };
async function getRecovered(code) {
  if (!code) return null;
  if (Date.now() - recoveredCache.at < 3600000) return recoveredCache.data;
  const query = `
    query($q: String!) {
      orders(first: 100, query: $q) {
        nodes { totalPriceSet { shopMoney { amount } } }
      }
    }`;
  const since = new Date(Date.now() - 30 * 86400000).toISOString();
  try {
    const data = await shopifyGraphQL(query, { q: `discount_code:${code} AND created_at:>'${since}'` });
    const orders = data.orders.nodes;
    const revenue = Math.round(orders.reduce((s, o) => s + parseFloat(o.totalPriceSet.shopMoney.amount), 0) * 100) / 100;
    recoveredCache = { at: Date.now(), data: { code, orders: orders.length, revenue } };
    return recoveredCache.data;
  } catch (e) {
    console.error("Recovered-query fout:", e.message);
    return recoveredCache.data;
  }
}

// ---------- Land, taal, telefoon ----------

function getCountry(c) {
  return (
    c.shippingAddress?.countryCodeV2 ||
    c.billingAddress?.countryCodeV2 ||
    c.customer?.defaultAddress?.countryCodeV2 ||
    null
  );
}

function normalizePhone(raw, country) {
  if (!raw) return null;
  let p = raw.replace(/[\s\-().]/g, "");
  if (p.startsWith("00")) p = "+" + p.slice(2);
  if (p.startsWith("0") && !p.startsWith("+")) {
    const dial = DIAL[country] || "31";
    p = "+" + dial + p.slice(1);
  }
  if (!p.startsWith("+")) {
    if (/^(31|32|49|43|41|48|44|353)\d{7,}$/.test(p)) {
      // begint al met landcode
      p = "+" + p;
    } else if (DIAL[country] && /^\d{8,10}$/.test(p)) {
      // lokaal formaat zonder voorloop-0 (bv. Pools: 601234567) → landcode ervoor
      p = "+" + DIAL[country] + p;
    } else {
      return null;
    }
  }
  const digits = p.slice(1).replace(/\D/g, "");
  if (digits.length < 9 || digits.length > 15) return null;
  return digits;
}

function extractPhone(c, country) {
  return (
    normalizePhone(c.customer?.defaultPhoneNumber?.phoneNumber, country) ||
    normalizePhone(c.shippingAddress?.phone, country) ||
    normalizePhone(c.billingAddress?.phone, country) ||
    normalizePhone(c.customer?.defaultAddress?.phone, country)
  );
}

const maskPhone = (d) => (d ? d.slice(0, 4) + "•••" + d.slice(-3) : "");

// ---------- WhatsApp ----------

// Payload dat terugkomt in de webhook als de klant op de afmeldknop tikt.
const OPT_OUT_PAYLOAD = "OPTOUT";

async function sendTemplate(phone, templateName, metaLang, bodyParams, opts = {}) {
  const { linkCode, optOutButton } = opts;
  const components = [
    { type: "body", parameters: bodyParams.map((t) => ({ type: "text", text: t })) },
  ];
  if (linkCode) {
    // Knop 0 = linkknop, alleen het laatste stuk van de URL is variabel.
    components.push({
      type: "button",
      sub_type: "url",
      index: "0",
      parameters: [{ type: "text", text: linkCode }],
    });
  }
  if (linkCode && optOutButton) {
    // Knop 1 = afmeldknop. Vast payload, zodat de webhook niet op tekst hoeft te matchen.
    // Staat die knop niet in je template, zet hem dan uit in het dashboard: anders
    // weigert Meta het hele bericht wegens een parameter voor een knop die niet bestaat.
    components.push({
      type: "button",
      sub_type: "quick_reply",
      index: "1",
      parameters: [{ type: "payload", payload: OPT_OUT_PAYLOAD }],
    });
  }

  const res = await fetch(`https://graph.facebook.com/${META_VERSION}/${META_PHONE_ID}/messages`, {
    method: "POST",
    headers: { "Content-Type": "application/json", Authorization: `Bearer ${META_TOKEN}` },
    body: JSON.stringify({
      messaging_product: "whatsapp",
      to: phone,
      type: "template",
      template: {
        name: templateName,
        language: { code: metaLang },
        components,
      },
    }),
  });
  const json = await res.json();
  if (json.error) {
    console.error(`  ✗ WA fout ${maskPhone(phone)} [${metaLang}]: ${json.error.message}`);
    return false;
  }
  console.log(`  ✓ ${templateName} [${metaLang}] → ${maskPhone(phone)}`);
  return true;
}

// ---------- Afmeldingen (webhook van Meta) ----------

// Losse woorden waarmee klanten zich afmelden als ze de knop negeren en gewoon typen.
const OPT_OUT_TEXTS = [
  "stop", "stopp", "unsubscribe", "afmelden", "uitschrijven",
  "geen berichten", "geen berichten meer", "geen reclame",
  "abmelden", "keine nachrichten", "keine werbung",
  "wypisz", "wypisz mnie", "nie chce", "nie chcę",
];

function isOptOutText(text) {
  if (!text) return false;
  const t = String(text).toLowerCase().replace(/[.!?,]/g, "").trim();
  return OPT_OUT_TEXTS.includes(t);
}

// Meta post hier elk binnenkomend bericht naartoe. We doen er maar één ding mee:
// kijken of iemand zich afmeldt. De rest negeren we bewust.
async function handleWebhook(body) {
  let found = 0;
  for (const entry of body?.entry || []) {
    for (const change of entry?.changes || []) {
      for (const msg of change?.value?.messages || []) {
        const from = String(msg.from || "").replace(/\D/g, "");
        if (!from) continue;

        let optOut = false;
        let source = null;
        if (msg.type === "button") {
          // antwoordknop uit een template
          if (msg.button?.payload === OPT_OUT_PAYLOAD || isOptOutText(msg.button?.text)) {
            optOut = true;
            source = "knop";
          }
        } else if (msg.type === "interactive") {
          const btn = msg.interactive?.button_reply;
          if (btn?.id === OPT_OUT_PAYLOAD || isOptOutText(btn?.title)) {
            optOut = true;
            source = "knop";
          }
        } else if (msg.type === "text" && isOptOutText(msg.text?.body)) {
          optOut = true;
          source = "tekst";
        }

        if (optOut) {
          await db.addOptOut(from, maskPhone(from), source);
          console.log(`  ⊘ afgemeld via ${source}: ${maskPhone(from)}`);
          found++;
        }
      }
    }
  }
  return { optOuts: found };
}

// ---------- Hoofd-run (elke 15 min via cron) ----------

let running = false;

async function runRecovery() {
  const missing = Object.entries({ SHOPIFY_STORE, SHOPIFY_TOKEN, META_PHONE_ID, META_TOKEN })
    .filter(([, v]) => !v)
    .map(([k]) => k);
  if (missing.length) {
    const msg = `Env vars ontbreken: ${missing.join(", ")} — run overgeslagen.`;
    console.error(msg);
    return { sent: 0, checkouts: 0, error: msg };
  }
  if (running) {
    console.log("Vorige run loopt nog — deze overgeslagen.");
    return { sent: 0, checkouts: 0, error: "Vorige run loopt nog" };
  }
  running = true;
  try {
    return await doRun();
  } finally {
    running = false;
  }
}

async function doRun() {
  const s = await db.getSettings();

  // Met knoppen zit de link achter de knop, dus zonder PUBLIC_URL klopt er niets
  // van de parameters en zou elk bericht bij Meta stuklopen. Dan liever niks sturen.
  if (s.useButtons && !PUBLIC_URL) {
    const msg = "PUBLIC_URL ontbreekt terwijl knoppen aanstaan — run overgeslagen.";
    console.error(msg);
    return { sent: 0, checkouts: 0, error: msg };
  }

  const since = new Date(Date.now() - 3 * 86400000).toISOString();
  const checkouts = await getAbandonedCheckouts(since);
  console.log(`[run ${new Date().toISOString()}] ${checkouts.length} open abandoned checkout(s)`);

  const reminders = [
    { n: 1, cfg: s.reminder1, template: TEMPLATE_1, withDiscount: false },
    { n: 2, cfg: s.reminder2, template: TEMPLATE_2, withDiscount: true },
  ];
  const graceMin = (s.maxAgeGraceHours || 12) * 60;
  let sent = 0;
  let skippedOptOut = 0;
  let skippedNoConsent = 0;

  for (const c of checkouts) {
    const ageMin = (Date.now() - new Date(c.createdAt).getTime()) / 60000;
    const country = getCountry(c);
    const metaLang = COUNTRY_LANG[country] || DEFAULT_LANG;
    if (!s.languages[langKey(metaLang)]) continue; // taal uitgeschakeld in dashboard
    const phone = extractPhone(c, country);
    if (!phone || !c.abandonedCheckoutUrl) continue;

    // Afgemeld = nooit meer benaderen, ongeacht welke knoppen er verder aanstaan.
    if (await db.isOptedOut(phone)) {
      skippedOptOut++;
      continue;
    }

    if (s.requireOptIn && c.customer?.defaultPhoneNumber?.marketingState !== "SUBSCRIBED") {
      skippedNoConsent++;
      continue;
    }

    // Zonder voornaam wordt de aanhef anders "Hoi ," of "Hoi -,".
    const firstName =
      c.customer?.firstName || s.nameFallback?.[langKey(metaLang)] || "there";

    for (const r of reminders) {
      if (!r.cfg?.enabled) continue;
      if (ageMin < r.cfg.delayMinutes || ageMin > r.cfg.delayMinutes + graceMin) continue;
      if (await db.hasSent(c.id, r.n)) continue;
      if (r.withDiscount && !s.reminder2.discountCode) continue;

      let linkCode = null;
      let params;
      if (s.useButtons) {
        linkCode = await db.getOrCreateLink(c.id, r.n, c.abandonedCheckoutUrl);
        params = r.withDiscount ? [firstName, s.reminder2.discountCode] : [firstName];
      } else {
        params = r.withDiscount
          ? [firstName, s.reminder2.discountCode, c.abandonedCheckoutUrl]
          : [firstName, c.abandonedCheckoutUrl];
      }

      const ok = await sendTemplate(phone, r.template, metaLang, params, {
        linkCode,
        optOutButton: s.optOutButton !== false,
      });
      if (ok) {
        await db.recordSent({
          checkoutId: c.id,
          checkoutName: c.name,
          reminder: r.n,
          phoneMasked: maskPhone(phone),
          firstName,
          amount: parseFloat(c.totalPriceSet?.shopMoney?.amount || 0),
          product: c.lineItems?.nodes?.[0]?.title || "",
          lang: langKey(metaLang),
          country: country || "?",
        });
        sent++;
      }
      await new Promise((r2) => setTimeout(r2, 300));
    }
  }
  console.log(
    `Run klaar: ${sent} bericht(en) verstuurd, ${skippedOptOut} afgemeld overgeslagen, ${skippedNoConsent} zonder opt-in overgeslagen`
  );
  return { sent, checkouts: checkouts.length, skippedOptOut, skippedNoConsent };
}

module.exports = { runRecovery, getRecovered, handleWebhook, OPT_OUT_PAYLOAD };
