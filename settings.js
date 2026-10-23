/**
 * Instellingen: standaardwaarden, samenvoegen met wat in de database staat,
 * en controleren wat het dashboard opstuurt. Geen afhankelijkheden, zodat de
 * tests dit zonder database kunnen laden.
 */

// Landen waarvoor de code al klaar is (voor latere markten).
const KNOWN_COUNTRIES = ["NL", "BE", "DE", "AT", "CH", "PL", "GB", "IE"];

// Welke landen überhaupt aan MOGEN. Standaard alleen NL en BE: de winkel verkoopt nu
// alleen daar. Een ander land kan pas na een bewuste wijziging van ALLOWED_COUNTRIES in
// Railway (en een goedgekeurd template in die taal), niet met een klik in het dashboard.
function allowedCountries() {
  const raw = String(process.env.ALLOWED_COUNTRIES || "NL,BE").toUpperCase();
  return raw.split(",").map((x) => x.trim()).filter((c) => KNOWN_COUNTRIES.includes(c));
}

const DEFAULT_SETTINGS = {
  // Hoofdschakelaar. Standaard UIT: er gaat niets de deur uit tot Stijn hem aanzet.
  enabled: false,
  // Testmodus: alleen versturen naar de nummers in testPhones.
  testMode: true,
  testPhones: [],
  // Moment waarop versturen (opnieuw) aanging. Checkouts die daarvoor zijn
  // aangemaakt krijgen nooit een bericht: geen inhaalactie, en geen dubbel bericht
  // naast CK bij het overstappen.
  activeSince: null,

  reminder1: { enabled: true, delayMinutes: 15 },
  // Tweede herinnering bestaat nog, maar staat standaard uit (zoals bij CK nu).
  reminder2: { enabled: false, delayMinutes: 1440 },

  discount: {
    code: "20", // Stijn 23 okt: korting blijft 20% met code 20. Leeg = geen korting.
    // Wat als de code niet (meer) bruikbaar is: "without" = bericht zonder korting,
    // "skip" = helemaal geen bericht.
    whenInactive: "without",
    // Code moet nog minstens zoveel uur geldig zijn, anders beloven we hem niet.
    minHoursLeft: 24,
  },

  countries: { NL: true, BE: true, DE: false, AT: false, CH: false, PL: false, GB: false, IE: false },

  maxAgeGraceHours: 12, // hoe lang na de wachttijd een checkout nog benaderd mag worden
  phoneCooldownHours: 24, // hetzelfde nummer hooguit 1 bericht per zoveel uur
  optOutButton: true, // afmeldknop "Geen berichten meer" meesturen
  requireOptIn: false, // zelfde als CK nu: ook zonder marketing-toestemming versturen
  // Wat er in de aanhef komt als de klant geen voornaam invulde.
  nameFallback: { nl: "daar", de: "du", pl: "Kliencie", en: "there" },
};

const clone = (o) => JSON.parse(JSON.stringify(o));

// Opgeslagen instellingen aanvullen met de standaard, zodat nieuwe velden na een
// update altijd bestaan.
function mergeSettings(saved) {
  const s = saved && typeof saved === "object" ? saved : {};
  const d = clone(DEFAULT_SETTINGS);
  return {
    ...d,
    ...s,
    reminder1: { ...d.reminder1, ...(s.reminder1 || {}) },
    reminder2: { ...d.reminder2, ...(s.reminder2 || {}) },
    discount: { ...d.discount, ...(s.discount || {}) },
    countries: { ...d.countries, ...(s.countries || {}) },
    nameFallback: { ...d.nameFallback, ...(s.nameFallback || {}) },
    testPhones: Array.isArray(s.testPhones) ? s.testPhones : d.testPhones,
  };
}

function clampInt(v, min, max, fallback) {
  const n = parseInt(v, 10);
  if (!Number.isFinite(n)) return fallback;
  return Math.min(max, Math.max(min, n));
}

// Kortingscodes in Shopify: geen spaties of rare tekens (die breken de link).
function cleanCode(v) {
  const c = String(v || "").trim();
  if (!c) return "";
  if (!/^[A-Za-z0-9_-]{1,40}$/.test(c)) throw new Error("Kortingscode mag alleen letters, cijfers, - en _ bevatten");
  return c;
}

/**
 * Controleert de instellingen uit het dashboard.
 * @param {object} body wat het dashboard stuurt
 * @param {object} prev de huidige instellingen
 * @param {(raw:string)=>string|null} normalizePhone om testnummers op te schonen
 */
function sanitizeSettings(body, prev, normalizePhone) {
  if (!body || typeof body !== "object") throw new Error("Ongeldige instellingen");
  const p = mergeSettings(prev);
  const b = mergeSettings(body);
  const out = clone(p);

  out.enabled = !!b.enabled;
  out.testMode = !!b.testMode;
  const phones = [];
  for (const raw of b.testPhones || []) {
    const n = normalizePhone(String(raw), "NL");
    if (!n) throw new Error(`Testnummer klopt niet: ${raw}`);
    if (!phones.includes(n)) phones.push(n);
  }
  out.testPhones = phones.slice(0, 10);

  out.reminder1 = { enabled: !!b.reminder1.enabled, delayMinutes: clampInt(b.reminder1.delayMinutes, 5, 1440, 15) };
  out.reminder2 = { enabled: !!b.reminder2.enabled, delayMinutes: clampInt(b.reminder2.delayMinutes, 60, 4320, 1440) };
  if (out.reminder2.enabled && out.reminder2.delayMinutes <= out.reminder1.delayMinutes) {
    throw new Error("Wachttijd herinnering 2 moet langer zijn dan die van herinnering 1");
  }

  out.discount = {
    code: cleanCode(b.discount.code),
    whenInactive: b.discount.whenInactive === "skip" ? "skip" : "without",
    minHoursLeft: clampInt(b.discount.minHoursLeft, 0, 168, 24),
  };

  out.countries = {};
  const allowed = allowedCountries();
  for (const c of KNOWN_COUNTRIES) out.countries[c] = !!b.countries[c] && allowed.includes(c);

  out.maxAgeGraceHours = clampInt(b.maxAgeGraceHours, 1, 48, 12);
  out.phoneCooldownHours = clampInt(b.phoneCooldownHours, 0, 168, 24);
  out.optOutButton = !!b.optOutButton;
  out.requireOptIn = !!b.requireOptIn;
  out.nameFallback = {};
  for (const l of ["nl", "de", "pl", "en"]) {
    // Leeg mag niet: Meta weigert een template met een lege parameter.
    out.nameFallback[l] = String(b.nameFallback[l] || "").replace(/\s+/g, " ").trim().slice(0, 30) || "there";
  }

  // Elke keer dat er "echt" verstuurd gaat worden (aan, of testmodus uit) begint
  // de klok opnieuw. Wat daarvoor verlaten is, laten we liggen.
  const wasLive = p.enabled && !p.testMode;
  const isLive = out.enabled && !out.testMode;
  if ((out.enabled && !p.enabled) || (isLive && !wasLive) || !out.activeSince) {
    out.activeSince = new Date().toISOString();
  }
  return out;
}

module.exports = { DEFAULT_SETTINGS, KNOWN_COUNTRIES, allowedCountries, mergeSettings, sanitizeSettings };
