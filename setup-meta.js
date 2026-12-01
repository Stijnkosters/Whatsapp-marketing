/**
 * Eenmalige Meta-instellingen bij het opstarten (idempotent, veilig om te herhalen):
 * 1) het WhatsApp-nummer (META_PHONE_ID) registreren voor de Cloud API, als META_REGISTER_PIN gezet is
 *    en het nummer nog niet verbonden is;
 * 2) de winkelwagen-templates (v1, v2, v3, v5) aanmaken op het WhatsApp-account (META_WABA_ID) als ze daar
 *    nog niet bestaan. Bestaande templates worden nooit gewijzigd of verwijderd. Voor v3 (foto bovenaan)
 *    wordt eerst een voorbeeldfoto geüpload (Resumable Upload API op de Meta-app).
 * Het token (META_TOKEN) blijft in Railway; er komt geen token of pincode in de log.
 */

// v3: voettekst (Stijn 1 dec: zonder WebwinkelKeur) en de voorbeeldfoto voor Meta (hoofdfoto PlugWave,
// 800 px breed en altijd jpg via de Shopify-CDN).
const V3_FOOTER = "drivemax.nl · Gratis verzending · 30 dagen bedenktijd";
// v5 (Stijn 1 dec): drivemax.nl staat al onder de foto, dus de voettekst zonder; past dan op één regel.
const V5_FOOTER = "Gratis verzending · 30 dagen bedenktijd";
const V3_EXAMPLE_IMAGE =
  "https://cdn.shopify.com/s/files/1/0942/5787/3235/files/plugwave-galerij-01-hoofdfoto.jpg?v=1794320861&width=800&format=pjpg";
// Meta-app "Drivemax Recovery" (waar META_TOKEN bij hoort); nodig om de voorbeeldfoto te uploaden.
// Geen geheim. Overschrijfbaar met META_APP_ID.
const DEFAULT_META_APP_ID = "1882528539746162";
const MAX_EXAMPLE_BYTES = 5 * 1024 * 1024; // WhatsApp: foto hooguit 5 MB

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
  // v3 (1 dec, ontwerp goedgekeurd door Stijn): productfoto bovenaan, korte productnaam in de tekst.
  // De app gebruikt v3 pas als Meta hem heeft goedgekeurd én er een geschikte productfoto is; anders v2/v1.
  // exampleImageUrl is geen Meta-veld: ensureTemplates uploadt die foto als voorbeeld (header_handle)
  // en haalt het veld weg voordat de template naar Meta gaat.
  {
    name: "drivemax_winkelwagen_korting_v3",
    language: "nl",
    category: "MARKETING",
    exampleImageUrl: V3_EXAMPLE_IMAGE,
    components: [
      { type: "HEADER", format: "IMAGE" },
      {
        type: "BODY",
        text: "Hoi {{1}}, je *{{2}}* ligt nog in je winkelwagen bij Drivemax. Rond je bestelling af met *{{3}}% korting* via de knop hieronder.",
        example: { body_text: [["Jan", "PlugWave", "20"]] },
      },
      { type: "FOOTER", text: V3_FOOTER },
      {
        type: "BUTTONS",
        buttons: [
          {
            type: "URL",
            text: "Naar mijn winkelwagen",
            url: "https://www.drivemax.nl/{{1}}",
            example: ["https://www.drivemax.nl/discount/20?redirect=%2F94257873235%2Fcheckouts%2Fac%2Fabc%2Frecover%3Fkey%3Dxyz&utm_source=whatsapp&utm_medium=recovery"],
          },
          { type: "QUICK_REPLY", text: "Geen berichten meer" },
        ],
      },
    ],
  },
  {
    name: "drivemax_winkelwagen_v3",
    language: "nl",
    category: "MARKETING",
    exampleImageUrl: V3_EXAMPLE_IMAGE,
    components: [
      { type: "HEADER", format: "IMAGE" },
      {
        type: "BODY",
        text: "Hoi {{1}}, je *{{2}}* ligt nog in je winkelwagen bij Drivemax. Rond je bestelling af via de knop hieronder.",
        example: { body_text: [["Jan", "PlugWave"]] },
      },
      { type: "FOOTER", text: V3_FOOTER },
      {
        type: "BUTTONS",
        buttons: [
          {
            type: "URL",
            text: "Naar mijn winkelwagen",
            url: "https://www.drivemax.nl/{{1}}",
            example: ["https://www.drivemax.nl/94257873235/checkouts/ac/abc/recover?key=xyz&utm_source=whatsapp&utm_medium=recovery"],
          },
          { type: "QUICK_REPLY", text: "Geen berichten meer" },
        ],
      },
    ],
  },
  // (v4 is op 1 dec ingediend maar nooit gebruikt: Stijn wilde nog vóór de goedkeuring "via de knop … direct"
  // erin, zodat klanten snappen dat de korting via de knop gaat; "direct" i.p.v. "automatisch" zodat ook
  // GuardianView Pro met een lange voornaam binnen 3 regels blijft (gemeten 1 dec). v4 blijft ongebruikt bij Meta staan.)
  // v5 (1 dec, Stijn): zelfde opbouw als v3, maar kortere tekst zodat WhatsApp hem onder de foto niet
  // afkapt met "Meer informatie", en de voettekst zonder drivemax.nl. De app gebruikt v5 zodra Meta hem
  // goedkeurde; tot dan v3 (en anders v2/v1).
  {
    name: "drivemax_winkelwagen_korting_v5",
    language: "nl",
    category: "MARKETING",
    exampleImageUrl: V3_EXAMPLE_IMAGE,
    components: [
      { type: "HEADER", format: "IMAGE" },
      {
        type: "BODY",
        text: "Hoi {{1}}, je *{{2}}* staat nog in je winkelwagen. Via de knop krijg je direct *{{3}}% korting*.",
        example: { body_text: [["Jan", "PlugWave", "20"]] },
      },
      { type: "FOOTER", text: V5_FOOTER },
      {
        type: "BUTTONS",
        buttons: [
          {
            type: "URL",
            text: "Naar mijn winkelwagen",
            url: "https://www.drivemax.nl/{{1}}",
            example: ["https://www.drivemax.nl/discount/20?redirect=%2F94257873235%2Fcheckouts%2Fac%2Fabc%2Frecover%3Fkey%3Dxyz&utm_source=whatsapp&utm_medium=recovery"],
          },
          { type: "QUICK_REPLY", text: "Geen berichten meer" },
        ],
      },
    ],
  },
  {
    name: "drivemax_winkelwagen_v5",
    language: "nl",
    category: "MARKETING",
    exampleImageUrl: V3_EXAMPLE_IMAGE,
    components: [
      { type: "HEADER", format: "IMAGE" },
      {
        type: "BODY",
        text: "Hoi {{1}}, je *{{2}}* staat nog in je winkelwagen. Rond je bestelling af via de knop.",
        example: { body_text: [["Jan", "PlugWave"]] },
      },
      { type: "FOOTER", text: V5_FOOTER },
      {
        type: "BUTTONS",
        buttons: [
          {
            type: "URL",
            text: "Naar mijn winkelwagen",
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

/**
 * Voorbeeldfoto voor een template met een foto bovenaan. Meta wil daarvoor geen URL maar een
 * "header_handle" uit de Resumable Upload API: foto ophalen, uploadsessie op de app openen, bytes
 * uploaden. Geeft { handle } of { error } (alleen status/foutcodes, nooit het token).
 */
async function uploadExampleImage(env, fetchFn, imageUrl) {
  const version = env.META_API_VERSION || "v26.0";
  const appId = String(env.META_APP_ID || DEFAULT_META_APP_ID).trim();
  if (!/^\d+$/.test(appId)) return { error: "META_APP_ID ongeldig" };
  let bytes;
  let type;
  try {
    const img = await fetchFn(imageUrl, { signal: AbortSignal.timeout(15000) });
    type = String(img.headers?.get?.("content-type") || "").split(";")[0].trim().toLowerCase();
    if (!img.ok) return { error: `foto ophalen: HTTP ${img.status}` };
    if (!["image/jpeg", "image/png"].includes(type)) return { error: `foto is geen jpg/png (${type.replace(/[^a-z/+-]/g, "").slice(0, 30) || "?"})` };
    bytes = Buffer.from(await img.arrayBuffer());
  } catch (e) {
    return { error: `foto ophalen mislukt (${e.name})` };
  }
  if (!bytes.length || bytes.length > MAX_EXAMPLE_BYTES) return { error: `foto ${bytes.length} bytes (max 5 MB)` };

  const call = async (url, opts) => {
    const res = await fetchFn(url, { ...opts, signal: AbortSignal.timeout(30000) });
    const text = await res.text();
    let json = null;
    try { json = JSON.parse(text); } catch { /* geen json */ }
    return { ok: res.ok, status: res.status, json };
  };
  const qs = new URLSearchParams({ file_name: "drivemax-voorbeeld.jpg", file_length: String(bytes.length), file_type: type });
  const session = await call(`https://graph.facebook.com/${version}/${appId}/uploads?${qs}`, {
    method: "POST",
    headers: { Authorization: `Bearer ${env.META_TOKEN}` },
  });
  const sessionId = String(session.json?.id || "");
  if (!session.ok || !/^upload:\S+$/.test(sessionId)) return { error: `uploadsessie (${errInfo(session)})` };
  const up = await call(`https://graph.facebook.com/${version}/${sessionId}`, {
    method: "POST",
    headers: { Authorization: `OAuth ${env.META_TOKEN}`, file_offset: "0", "Content-Type": "application/octet-stream" },
    body: bytes,
  });
  const handle = String(up.json?.h || "");
  if (!up.ok || !handle) return { error: `upload (${errInfo(up)})` };
  return { handle };
}

// Wat er echt naar Meta gaat: zonder eigen velden, en bij een foto bovenaan met de geüploade voorbeeldfoto.
function metaBody(t, handle) {
  const { exampleImageUrl, ...body } = t;
  if (!exampleImageUrl) return body;
  return {
    ...body,
    components: body.components.map((c) =>
      c.type === "HEADER" && c.format === "IMAGE" ? { ...c, example: { header_handle: [handle] } } : c
    ),
  };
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
    let handle = null;
    if (t.exampleImageUrl) {
      const up = await uploadExampleImage(env, fetchFn, t.exampleImageUrl);
      if (!up.handle) {
        // Volgende start opnieuw; tot dan blijft v2/v1 gewoon werken.
        log(`Template ${t.name}: voorbeeldfoto uploaden mislukt (${scrub(up.error, env)}).`);
        out.failed.push(t.name);
        continue;
      }
      handle = up.handle;
    }
    const c = await g(`${encodeURIComponent(waba)}/message_templates`, { method: "POST", body: metaBody(t, handle) });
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

module.exports = { registerNumber, ensureTemplates, scrub, metaBody, TEMPLATES, V3_FOOTER, V5_FOOTER, V3_EXAMPLE_IMAGE };
