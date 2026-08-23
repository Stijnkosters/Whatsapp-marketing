/**
 * Database-laag (Railway Postgres via DATABASE_URL)
 * - sent_messages: elk verstuurd bericht (dedup + dashboard)
 * - links: korte doorstuurlinks per checkout + kliks
 * - opt_outs: klanten die zich hebben afgemeld (nooit meer benaderen)
 * - settings: instelbaar via dashboard
 */
const { Pool } = require("pg");
const crypto = require("crypto");

// Railway's private network (*.railway.internal) en localhost doen geen TLS;
// publieke hosts (proxy.rlwy.net e.d.) juist wel, met self-signed cert.
function sslFor(url) {
  if (!url) return false;
  let host = "";
  try {
    host = new URL(url).hostname;
  } catch {
    return false;
  }
  if (host.endsWith(".internal") || host === "localhost" || host === "127.0.0.1") return false;
  return { rejectUnauthorized: false };
}

const pool = new Pool({
  connectionString: process.env.DATABASE_URL,
  ssl: sslFor(process.env.DATABASE_URL),
});

const DEFAULT_SETTINGS = {
  reminder1: { enabled: true, delayMinutes: 60 },
  reminder2: { enabled: true, delayMinutes: 1440, discountCode: "TERUG5" },
  languages: { nl: true, de: true, pl: true, en: true },
  maxAgeGraceHours: 12, // hoe lang na de delay een cart nog benaderd mag worden
  useButtons: true, // templates met linkknop + afmeldknop (zie SETUP-RAILWAY.md)
  optOutButton: true, // tweede knop "geen berichten meer" meesturen
  requireOptIn: false, // alleen versturen bij marketing-opt-in in Shopify
  // Wat er in de aanhef komt als de klant geen voornaam heeft ingevuld.
  nameFallback: { nl: "daar", de: "du", pl: "Kliencie", en: "there" },
};

async function init() {
  if (!process.env.DATABASE_URL) {
    throw new Error("DATABASE_URL ontbreekt — koppel de Postgres-service aan deze app in Railway.");
  }
  await pool.query(`
    CREATE TABLE IF NOT EXISTS sent_messages (
      id SERIAL PRIMARY KEY,
      checkout_id TEXT NOT NULL,
      checkout_name TEXT,
      reminder INT NOT NULL,
      phone_masked TEXT,
      first_name TEXT,
      amount NUMERIC DEFAULT 0,
      product TEXT,
      lang TEXT,
      country TEXT,
      sent_at TIMESTAMPTZ DEFAULT now(),
      UNIQUE (checkout_id, reminder)
    );
    CREATE TABLE IF NOT EXISTS settings (
      key TEXT PRIMARY KEY,
      value JSONB NOT NULL
    );
    CREATE TABLE IF NOT EXISTS links (
      code TEXT PRIMARY KEY,
      checkout_id TEXT NOT NULL,
      reminder INT NOT NULL,
      url TEXT NOT NULL,
      clicks INT NOT NULL DEFAULT 0,
      first_click_at TIMESTAMPTZ,
      last_click_at TIMESTAMPTZ,
      created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
      UNIQUE (checkout_id, reminder)
    );
    CREATE TABLE IF NOT EXISTS opt_outs (
      phone TEXT PRIMARY KEY,
      phone_masked TEXT,
      source TEXT,
      opted_out_at TIMESTAMPTZ NOT NULL DEFAULT now()
    );
  `);
  const r = await pool.query(`SELECT 1 FROM settings WHERE key='config'`);
  if (!r.rowCount) {
    await pool.query(`INSERT INTO settings (key, value) VALUES ('config', $1)`, [
      JSON.stringify(DEFAULT_SETTINGS),
    ]);
  }
}

async function getSettings() {
  const r = await pool.query(`SELECT value FROM settings WHERE key='config'`);
  // merge met defaults zodat nieuwe velden na updates altijd bestaan
  const saved = r.rows[0]?.value || {};
  return {
    ...DEFAULT_SETTINGS,
    ...saved,
    nameFallback: { ...DEFAULT_SETTINGS.nameFallback, ...(saved.nameFallback || {}) },
  };
}

async function saveSettings(value) {
  await pool.query(
    `INSERT INTO settings (key, value) VALUES ('config', $1)
     ON CONFLICT (key) DO UPDATE SET value = $1`,
    [JSON.stringify(value)]
  );
}

async function hasSent(checkoutId, reminder) {
  const r = await pool.query(
    `SELECT 1 FROM sent_messages WHERE checkout_id=$1 AND reminder=$2`,
    [checkoutId, reminder]
  );
  return r.rowCount > 0;
}

async function recordSent(m) {
  await pool.query(
    `INSERT INTO sent_messages
       (checkout_id, checkout_name, reminder, phone_masked, first_name, amount, product, lang, country)
     VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9)
     ON CONFLICT (checkout_id, reminder) DO NOTHING`,
    [m.checkoutId, m.checkoutName, m.reminder, m.phoneMasked, m.firstName, m.amount, m.product, m.lang, m.country]
  );
}

// ---------- Korte doorstuurlinks ----------

// Zonder i/l/o/0/1: die haalt niemand uit elkaar als hij ze moet overtypen.
const ALPHABET = "abcdefghjkmnpqrstuvwxyz23456789";
function makeCode(len = 7) {
  const bytes = crypto.randomBytes(len);
  let out = "";
  for (let i = 0; i < len; i++) out += ALPHABET[bytes[i] % ALPHABET.length];
  return out;
}

// Eén code per checkout+reminder, zodat kliks per reminder te tellen zijn.
// Bij een herhaalde run komt dezelfde code terug in plaats van een nieuwe.
async function getOrCreateLink(checkoutId, reminder, url) {
  const existing = await pool.query(
    `SELECT code FROM links WHERE checkout_id=$1 AND reminder=$2`,
    [checkoutId, reminder]
  );
  if (existing.rowCount) return existing.rows[0].code;

  for (let attempt = 0; attempt < 5; attempt++) {
    const code = makeCode();
    const r = await pool.query(
      `INSERT INTO links (code, checkout_id, reminder, url)
       VALUES ($1,$2,$3,$4)
       ON CONFLICT (code) DO NOTHING
       RETURNING code`,
      [code, checkoutId, reminder, url]
    );
    if (r.rowCount) return r.rows[0].code;
  }
  throw new Error("Kon geen unieke linkcode maken na 5 pogingen");
}

async function resolveLink(code) {
  const r = await pool.query(`SELECT url FROM links WHERE code=$1`, [code]);
  return r.rows[0]?.url || null;
}

async function registerClick(code) {
  await pool.query(
    `UPDATE links
        SET clicks = clicks + 1,
            first_click_at = COALESCE(first_click_at, now()),
            last_click_at = now()
      WHERE code=$1`,
    [code]
  );
}

// ---------- Afmeldingen ----------

async function isOptedOut(phone) {
  const r = await pool.query(`SELECT 1 FROM opt_outs WHERE phone=$1`, [phone]);
  return r.rowCount > 0;
}

async function addOptOut(phone, phoneMasked, source) {
  await pool.query(
    `INSERT INTO opt_outs (phone, phone_masked, source) VALUES ($1,$2,$3)
     ON CONFLICT (phone) DO NOTHING`,
    [phone, phoneMasked, source]
  );
}

// ---------- Dashboard ----------

async function getStats() {
  const totals = await pool.query(`
    SELECT reminder,
           COUNT(*)::int AS sent,
           COALESCE(SUM(amount),0)::float AS cart_value
    FROM sent_messages
    WHERE sent_at > now() - interval '30 days'
    GROUP BY reminder
  `);
  const perDay = await pool.query(`
    SELECT to_char(sent_at AT TIME ZONE 'Europe/Amsterdam','YYYY-MM-DD') AS day,
           reminder, COUNT(*)::int AS n
    FROM sent_messages
    WHERE sent_at > now() - interval '14 days'
    GROUP BY 1,2 ORDER BY 1
  `);
  const perLang = await pool.query(`
    SELECT lang, COUNT(*)::int AS n
    FROM sent_messages
    WHERE sent_at > now() - interval '30 days'
    GROUP BY lang ORDER BY n DESC
  `);
  const clicks = await pool.query(`
    SELECT reminder,
           COUNT(*) FILTER (WHERE clicks > 0)::int AS clicked,
           COALESCE(SUM(clicks),0)::int AS total_clicks
    FROM links
    WHERE created_at > now() - interval '30 days'
    GROUP BY reminder
  `);
  const optOuts = await pool.query(`SELECT COUNT(*)::int AS n FROM opt_outs`);
  const recent = await pool.query(`
    SELECT s.checkout_name, s.reminder, s.phone_masked, s.first_name, s.amount::float,
           s.product, s.lang, s.country, s.sent_at,
           COALESCE(l.clicks,0)::int AS clicks
    FROM sent_messages s
    LEFT JOIN links l ON l.checkout_id = s.checkout_id AND l.reminder = s.reminder
    ORDER BY s.sent_at DESC LIMIT 30
  `);
  return {
    totals: totals.rows,
    perDay: perDay.rows,
    perLang: perLang.rows,
    clicks: clicks.rows,
    optOuts: optOuts.rows[0]?.n || 0,
    recent: recent.rows,
  };
}

module.exports = {
  pool,
  init,
  getSettings,
  saveSettings,
  hasSent,
  recordSent,
  getOrCreateLink,
  resolveLink,
  registerClick,
  isOptedOut,
  addOptOut,
  getStats,
};
