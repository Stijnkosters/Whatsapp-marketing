/**
 * Eenmalige Meta-instellingen bij het opstarten (idempotent, veilig om te herhalen):
 * 1) het WhatsApp-nummer (META_PHONE_ID) registreren voor de Cloud API, als META_REGISTER_PIN gezet is
 *    en het nummer nog niet verbonden is;
 * 2) de twee winkelwagen-templates aanmaken op het WhatsApp-account (META_WABA_ID) als ze daar nog
 *    niet bestaan. Bestaande templates worden nooit gewijzigd of verwijderd.
 * Het token (META_TOKEN) blijft in Railway; er komt geen token of pincode in de log.
 */

const TEMPLATES = [
  {
    name: "drivemax_winkelwagen_korting",
    language: "nl",
    category: "MARKETING",
    components: [
      {
        type: "BODY",
        text: "Hoi {{1}}, je spreekt met Max van Drivemax! Ik zag dat je nog iets in je winkelwagen had liggen. Goed nieuws: als je via de knop hieronder je aankoop voltooit, krijg je automatisch {{2}}% korting! 👇",
        example: { body_text: [["Jan", "20"]] },
      },
      {
        type: "BUTTONS",
        buttons: [
          { type: "URL", text: "Naar mijn winkelwagen", url: "https://go.drivemax.nl/r/{{1}}", example: ["https://go.drivemax.nl/r/abc23xy"] },
          { type: "QUICK_REPLY", text: "Geen berichten meer" },
        ],
      },
    ],
  },
  {
    name: "drivemax_winkelwagen",
    language: "nl",
    category: "MARKETING",
    components: [
      {
        type: "BODY",
        text: "Hoi {{1}}, je spreekt met Max van Drivemax! Ik zag dat je nog iets in je winkelwagen had liggen. Je winkelwagen staat nog voor je klaar: via de knop hieronder voltooi je je aankoop in een paar tikken. 👇",
        example: { body_text: [["Jan"]] },
      },
      {
        type: "BUTTONS",
        buttons: [
          { type: "URL", text: "Naar mijn winkelwagen", url: "https://go.drivemax.nl/r/{{1}}", example: ["https://go.drivemax.nl/r/abc23xy"] },
          { type: "QUICK_REPLY", text: "Geen berichten meer" },
        ],
      },
    ],
  },
  // v2 (22 nov, tekst goedgekeurd door Stijn): kort genoeg voor WhatsApp zonder "Read more", voettekst,
  // en de knop gaat direct naar www.drivemax.nl (het domein dat WhatsApp boven het bericht toont).
  // De app gebruikt v2 pas als Meta hem heeft goedgekeurd; tot dan blijft v1 gaan.
  {
    name: "drivemax_winkelwagen_korting_v2",
    language: "nl",
    category: "MARKETING",
    components: [
      {
        type: "BODY",
        text: "Hoi {{1}}, Max van Drivemax hier! Je winkelwagen staat nog klaar en je krijgt nu {{2}}% korting 🎉 Rond je bestelling af via de knop 👇",
        example: { body_text: [["Jan", "20"]] },
      },
      { type: "FOOTER", text: "Gratis verzending · 30 dagen bedenktijd" },
      {
        type: "BUTTONS",
        buttons: [
          {
            type: "URL",
            text: "Bestelling afronden",
            url: "https://www.drivemax.nl/{{1}}",
            example: ["https://www.drivemax.nl/discount/20?redirect=%2F94257873235%2Fcheckouts%2Fac%2Fabc%2Frecover%3Fkey%3Dxyz&utm_source=whatsapp&utm_medium=recovery"],
          },
          { type: "QUICK_REPLY", text: "Geen berichten meer" },
        ],
      },
    ],
  },
  {
    name: "drivemax_winkelwagen_v2",
    language: "nl",
    category: "MARKETING",
    components: [
      {
        type: "BODY",
        text: "Hoi {{1}}, Max van Drivemax hier! Je winkelwagen staat nog klaar. Rond je bestelling af via de knop, in een paar tikken 👇",
        example: { body_text: [["Jan"]] },
      },
      { type: "FOOTER", text: "Gratis verzending · 30 dagen bedenktijd" },
      {
        type: "BUTTONS",
        buttons: [
          {
            type: "URL",
            text: "Bestelling afronden",
            url: "https://www.drivemax.nl/{{1}}",
            example: ["https://www.drivemax.nl/94257873235/checkouts/ac/abc/recover?key=xyz&utm_source=whatsapp&utm_medium=recovery"],
          },
          { type: "QUICK_REPLY", text: "Geen berichten meer" },
        ],
      },
    ],
  },
];

// Alleen status en Meta-foutcodes loggen, nooit de ruwe antwoordtekst (kan geheimen bevatten).
function errInfo(r) {
  const e = r?.json?.error || {};
  const parts = [`Meta ${r?.status ?? "?"}`];
  if (e.code != null) parts.push(`code ${Number(e.code)}`);
  if (e.error_subcode != null) parts.push(`subcode ${Number(e.error_subcode)}`);
  if (typeof e.type === "string") parts.push(e.type.replace(/[^A-Za-z]/g, "").slice(0, 40));
  return parts.join(", ");
}

// Haal geheimen uit een foutmelding voordat die in de log komt.
function scrub(msg, env = process.env) {
  let out = String(msg || "");
  for (const v of [env.META_TOKEN, env.META_REGISTER_PIN, env.META_APP_SECRET]) {
    if (v && String(v).length >= 4) out = out.split(String(v)).join("***");
  }
  return out.slice(0, 300);
}

function graph(env, fetchFn) {
  const version = env.META_API_VERSION || "v26.0";
  return async (path, opts = {}) => {
    const res = await fetchFn(`https://graph.facebook.com/${version}/${path}`, {
      method: opts.method || "GET",
      headers: { Authorization: `Bearer ${env.META_TOKEN}`, ...(opts.body ? { "Content-Type": "application/json" } : {}) },
      ...(opts.body ? { body: JSON.stringify(opts.body) } : {}),
      signal: AbortSignal.timeout(15000),
    });
    const text = await res.text();
    let json = null;
    try { json = JSON.parse(text); } catch { /* geen json */ }
    return { ok: res.ok, status: res.status, json };
  };
}

// 1) Nummer registreren voor de Cloud API (alleen als nodig).
async function registerNumber(env = process.env, fetchFn = fetch, log = console.log) {
  const phone = env.META_PHONE_ID;
  const pin = env.META_REGISTER_PIN;
  if (!env.META_TOKEN || !phone) return { skipped: "geen token of META_PHONE_ID" };
  if (!pin) return { skipped: "geen META_REGISTER_PIN" };
  if (!/^\d{6}$/.test(pin)) {
    log("Nummer registreren overgeslagen: META_REGISTER_PIN moet 6 cijfers zijn.");
    return { skipped: "pin ongeldig" };
  }
  const g = graph(env, fetchFn);
  const info = await g(`${encodeURIComponent(phone)}?fields=status,platform_type,display_phone_number`);
  // Onbekende status: niet registreren (Meta staat maar 10 registraties per 72 uur toe).
  if (!info.ok || !info.json) {
    log(`Nummer registreren overgeslagen: status onbekend (${errInfo(info)}).`);
    return { skipped: "status onbekend" };
  }
  if (typeof info.json.status !== "string" || !info.json.status) {
    log("Nummer registreren overgeslagen: Meta gaf geen status terug.");
    return { skipped: "status onbekend" };
  }
  if (info.json.status === "CONNECTED") {
    log(`Nummer ${info.json.display_phone_number || ""} is al verbonden met de Cloud API.`);
    return { skipped: "al verbonden" };
  }
  const r = await g(`${encodeURIComponent(phone)}/register`, {
    method: "POST",
    body: { messaging_product: "whatsapp", pin },
  });
  if (!r.ok) {
    log(`Nummer registreren mislukt (${errInfo(r)}).`);
    return { ok: false, status: r.status };
  }
  log("Nummer geregistreerd voor de Cloud API.");
  return { ok: true };
}

// 2) Ontbrekende templates aanmaken.
async function ensureTemplates(env = process.env, fetchFn = fetch, log = console.log, templates = TEMPLATES) {
  const waba = env.META_WABA_ID;
  if (!env.META_TOKEN || !waba) return { skipped: "geen token of META_WABA_ID" };
  if (env.META_CREATE_TEMPLATES === "0") return { skipped: "uitgezet" };
  const g = graph(env, fetchFn);
  const out = { created: [], existing: [], failed: [] };
  for (const t of templates) {
    const q = await g(`${encodeURIComponent(waba)}/message_templates?name=${encodeURIComponent(t.name)}&fields=name,status,language`);
    if (!q.ok) {
      log(`Template ${t.name}: opvragen mislukt (${errInfo(q)}).`);
      out.failed.push(t.name);
      continue;
    }
    const found = (q.json?.data || []).find((x) => x.name === t.name && x.language === t.language);
    if (found) {
      log(`Template ${t.name}: bestaat al (${found.status}).`);
      out.existing.push(t.name);
      continue;
    }
    const c = await g(`${encodeURIComponent(waba)}/message_templates`, { method: "POST", body: t });
    if (!c.ok) {
      log(`Template ${t.name}: aanmaken mislukt (${errInfo(c)}).`);
      out.failed.push(t.name);
      continue;
    }
    log(`Template ${t.name}: ingediend (${c.json?.status || "?"}).`);
    out.created.push(t.name);
  }
  return out;
}

module.exports = { registerNumber, ensureTemplates, scrub, TEMPLATES };
