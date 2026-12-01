/**
 * Database-laag (Railway Postgres via DATABASE_URL)
 * - sent_messages: elk bericht (eerst vastgelegd, dan verstuurd → nooit dubbel)
 *   status: pending (bezig) · sent · unknown (onduidelijk, telt als verstuurd) · failed (afgewezen)
 * - links: korte doorstuurlinks per checkout + kliks
 * - opt_outs: klanten die zich hebben afgemeld (nooit meer benaderen)
 * - inbound_messages: berichten die klanten ons sturen (Berichten in het dashboard)
 * - outbound_replies: onze gewone antwoorden daarop (alleen binnen 24 uur)
 * - test_messages: testberichten vanuit het dashboard ("Stuur test"); bewust een eigen tabel, zodat ze
 *   nooit meetellen in de cijfers, de afkoelperiode per nummer of de koppeling van klantberichten
 * - settings: instelbaar via dashboard
 */
const { Pool } = require("pg");
const crypto = require("crypto");
const { DEFAULT_SETTINGS, mergeSettings } = require("./settings");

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
    ALTER TABLE sent_messages ADD COLUMN IF NOT EXISTS status TEXT NOT NULL DEFAULT 'sent';
    ALTER TABLE sent_messages ADD COLUMN IF NOT EXISTS phone_hash TEXT;
    ALTER TABLE sent_messages ADD COLUMN IF NOT EXISTS template TEXT;
    ALTER TABLE sent_messages ADD COLUMN IF NOT EXISTS discount_code TEXT;
    ALTER TABLE sent_messages ADD COLUMN IF NOT EXISTS wa_message_id TEXT;
    ALTER TABLE sent_messages ADD COLUMN IF NOT EXISTS error TEXT;
    ALTER TABLE sent_messages ADD COLUMN IF NOT EXISTS recovered_at TIMESTAMPTZ;
    ALTER TABLE sent_messages ADD COLUMN IF NOT EXISTS recovered_amount NUMERIC;
    CREATE INDEX IF NOT EXISTS sent_messages_phone_hash ON sent_messages (phone_hash, sent_at);
    CREATE INDEX IF NOT EXISTS sent_messages_wa_id ON sent_messages (wa_message_id);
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
    -- Berichten van klanten. wa_message_id is uniek: stuurt Meta hetzelfde bericht twee keer, dan één regel.
    -- phone = volledig nummer (nodig om te antwoorden); in de log komt alleen phone_masked.
    CREATE TABLE IF NOT EXISTS inbound_messages (
      id SERIAL PRIMARY KEY,
      wa_message_id TEXT NOT NULL UNIQUE,
      phone TEXT NOT NULL,
      phone_masked TEXT,
      profile_name TEXT,
      type TEXT,
      text TEXT,
      is_opt_out BOOLEAN NOT NULL DEFAULT false,
      checkout_name TEXT,
      product TEXT,
      received_at TIMESTAMPTZ NOT NULL DEFAULT now(),
      read_at TIMESTAMPTZ,
      replied_at TIMESTAMPTZ,
      created_at TIMESTAMPTZ NOT NULL DEFAULT now()
    );
    CREATE INDEX IF NOT EXISTS inbound_messages_phone ON inbound_messages (phone, received_at);
    CREATE INDEX IF NOT EXISTS inbound_messages_received ON inbound_messages (received_at);
    -- Onze antwoorden. client_id is uniek: dubbelklik of opnieuw versturen vanuit de browser = één bericht.
    CREATE TABLE IF NOT EXISTS outbound_replies (
      id SERIAL PRIMARY KEY,
      client_id TEXT NOT NULL UNIQUE,
      phone TEXT NOT NULL,
      phone_masked TEXT,
      text TEXT NOT NULL,
      status TEXT NOT NULL DEFAULT 'pending',
      wa_message_id TEXT,
      error TEXT,
      sent_by TEXT,
      created_at TIMESTAMPTZ NOT NULL DEFAULT now()
    );
    CREATE INDEX IF NOT EXISTS outbound_replies_phone ON outbound_replies (phone, created_at);
    CREATE INDEX IF NOT EXISTS outbound_replies_wa_id ON outbound_replies (wa_message_id);
    -- Testberichten ("Stuur test"). Alleen het gemaskeerde nummer; link_code = korte link voor v1
    -- (9 tekens, echte herinneringen hebben er 7: nooit dezelfde code).
    CREATE TABLE IF NOT EXISTS test_messages (
      id SERIAL PRIMARY KEY,
      created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
      sent_by TEXT,
      phone_masked TEXT,
      first_name TEXT,
      template TEXT,
      product TEXT,
      discount_code TEXT,
      link_code TEXT UNIQUE,
      link_url TEXT,
      status TEXT NOT NULL DEFAULT 'pending',
      wa_message_id TEXT,
      error TEXT,
      clicks INT NOT NULL DEFAULT 0
    );
    CREATE INDEX IF NOT EXISTS test_messages_created ON test_messages (created_at);
    CREATE INDEX IF NOT EXISTS test_messages_wa_id ON test_messages (wa_message_id);
  `);
  const r = await pool.query(`SELECT 1 FROM settings WHERE key='config'`);
  if (!r.rowCount) {
    await pool.query(`INSERT INTO settings (key, value) VALUES ('config', $1)`, [JSON.stringify(DEFAULT_SETTINGS)]);
  }
}

async function getSettings() {
  const r = await pool.query(`SELECT value FROM settings WHERE key='config'`);
  return mergeSettings(r.rows[0]?.value);
}

async function saveSettings(value) {
  await pool.query(
    `INSERT INTO settings (key, value) VALUES ('config', $1)
     ON CONFLICT (key) DO UPDATE SET value = $1`,
    [JSON.stringify(value)]
  );
}

// ---------- Berichten ----------

// Bestaat er al een regel (verstuurd, bezig of mislukt)? Dan niet nog eens.
async function hasSent(checkoutId, reminder) {
  const r = await pool.query(`SELECT 1 FROM sent_messages WHERE checkout_id=$1 AND reminder=$2`, [checkoutId, reminder]);
  return r.rowCount > 0;
}

// Statussen die als "misschien aangekomen" tellen: verstuurd, bezig, en onduidelijk verzendresultaat.
// Alleen 'failed' (duidelijk afgewezen door Meta) telt niet mee.
const MAYBE_DELIVERED = `('sent','pending','unknown')`;

// Kreeg dit nummer (bij een andere checkout) de laatste X uur al een bericht?
async function sentToPhoneWithin(phoneHash, hours, exceptCheckoutId) {
  const r = await pool.query(
    `SELECT 1 FROM sent_messages
      WHERE phone_hash=$1 AND checkout_id<>$3 AND status IN ${MAYBE_DELIVERED}
        AND sent_at > now() - make_interval(hours => $2::int)
      LIMIT 1`,
    [phoneHash, hours, exceptCheckoutId]
  );
  return r.rowCount > 0;
}

// Eerst de plek claimen, dan pas versturen. Lukt de claim niet, dan was een andere run sneller.
async function claimSend(m) {
  const r = await pool.query(
    `INSERT INTO sent_messages
       (checkout_id, checkout_name, reminder, phone_masked, phone_hash, first_name, amount, product, lang, country,
        template, discount_code, status)
     VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,'pending')
     ON CONFLICT (checkout_id, reminder) DO NOTHING
     RETURNING id`,
    [m.checkoutId, m.checkoutName, m.reminder, m.phoneMasked, m.phoneHash, m.firstName, m.amount, m.product, m.lang,
     m.country, m.template, m.discountCode]
  );
  return r.rowCount > 0;
}

// Claim terugdraaien als er op het laatste moment toch niet verstuurd mag worden.
async function releaseClaim(checkoutId, reminder) {
  await pool.query(`DELETE FROM sent_messages WHERE checkout_id=$1 AND reminder=$2 AND status='pending'`, [checkoutId, reminder]);
}

// Wanneer kreeg deze checkout zijn laatste bericht? (ms, of null)
async function lastSentAt(checkoutId) {
  const r = await pool.query(
    `SELECT MAX(sent_at) AS at FROM sent_messages WHERE checkout_id=$1 AND status IN ${MAYBE_DELIVERED}`,
    [checkoutId]
  );
  return r.rows[0]?.at ? new Date(r.rows[0].at).getTime() : null;
}

// Eén run tegelijk, ook als er (even) twee kopieën van de app draaien (bv. tijdens een deploy).
// Postgres advisory lock op één vaste verbinding. Geeft null terug als een andere run bezig is.
const RUN_LOCK_KEY = 4815162342;
async function withRunLock(fn) {
  const client = await pool.connect();
  try {
    const r = await client.query(`SELECT pg_try_advisory_lock($1) AS ok`, [RUN_LOCK_KEY]);
    if (!r.rows[0].ok) return null;
    try {
      return await fn();
    } finally {
      await client.query(`SELECT pg_advisory_unlock($1)`, [RUN_LOCK_KEY]).catch(() => {});
    }
  } finally {
    client.release();
  }
}

async function markSent(checkoutId, reminder, waMessageId) {
  await pool.query(
    `UPDATE sent_messages SET status='sent', wa_message_id=$3, sent_at=now() WHERE checkout_id=$1 AND reminder=$2`,
    [checkoutId, reminder, waMessageId]
  );
}

// Onduidelijk verzendresultaat (time-out, netwerkfout, geen duidelijke fout van Meta): misschien wél
// aangekomen. Telt mee voor de afkoelperiode en wordt nooit opnieuw geprobeerd.
async function markUnknown(checkoutId, reminder, error) {
  await pool.query(
    `UPDATE sent_messages SET status='unknown', error=$3, sent_at=now() WHERE checkout_id=$1 AND reminder=$2`,
    [checkoutId, reminder, String(error).slice(0, 500)]
  );
}

async function markFailed(checkoutId, reminder, error) {
  await pool.query(`UPDATE sent_messages SET status='failed', error=$3 WHERE checkout_id=$1 AND reminder=$2`, [
    checkoutId, reminder, String(error).slice(0, 500),
  ]);
}

// Meta meldt later via de webhook dat een bericht toch niet aankwam (herinnering of antwoord).
async function markFailedByWaId(waMessageId, error) {
  await pool.query(`UPDATE sent_messages SET status='failed', error=$2 WHERE wa_message_id=$1`, [
    waMessageId, String(error).slice(0, 500),
  ]);
  await pool.query(`UPDATE outbound_replies SET status='failed', error=$2 WHERE wa_message_id=$1`, [
    waMessageId, String(error).slice(0, 500),
  ]);
  // Testbericht: alleen de status in het dashboard bijwerken (telt verder nergens mee).
  await pool.query(`UPDATE test_messages SET status='failed', error=$2 WHERE wa_message_id=$1`, [
    waMessageId, String(error).slice(0, 500),
  ]);
}

// ---------- v3 (productfoto): terugval zonder foto ----------

// a) Meta weigert v3 meteen: dezelfde claim gaat direct als v2/v1 de deur uit; template bijwerken.
async function updateClaimTemplate(checkoutId, reminder, template) {
  await pool.query(
    `UPDATE sent_messages SET template=$3 WHERE checkout_id=$1 AND reminder=$2 AND status='pending'`,
    [checkoutId, reminder, template]
  );
}

// b) Meta meldt later (webhook) dat de foto niet te laden was (131052/131053): dan mag die checkout
//    één keer opnieuw, zonder foto. Alleen een v3-regel met zo'n mediafout; na de herkansing staat er
//    v2/v1 in de regel en kan het niet nog eens.
const PHOTO_RETRY_WHERE = `checkout_id=$1 AND reminder=$2 AND status='failed' AND template = ANY($3::text[])
  AND split_part(COALESCE(error, ''), ':', 1) IN ('131052','131053')`;

async function canRetryWithoutPhoto(checkoutId, reminder, photoTemplates) {
  const r = await pool.query(`SELECT 1 FROM sent_messages WHERE ${PHOTO_RETRY_WHERE}`, [checkoutId, reminder, photoTemplates]);
  return r.rowCount > 0;
}

// Zelfde regel opnieuw claimen (pending) met het nieuwe template. Lukt dat niet, dan was een andere run sneller.
async function reclaimWithoutPhoto(checkoutId, reminder, photoTemplates, m) {
  const r = await pool.query(
    `UPDATE sent_messages
        SET status='pending', template=$4, discount_code=$5, first_name=$6, wa_message_id=NULL, sent_at=now(),
            error=LEFT('eerder met foto: ' || COALESCE(error, ''), 500)
      WHERE ${PHOTO_RETRY_WHERE}
      RETURNING id`,
    [checkoutId, reminder, photoTemplates, m.template, m.discountCode, m.firstName]
  );
  return r.rowCount > 0;
}

// Checkout alsnog afgerekend na ons bericht → telt als teruggekomen.
async function markRecovered(checkoutId, completedAt, amount) {
  await pool.query(
    `UPDATE sent_messages SET recovered_at=$2, recovered_amount=$3
      WHERE checkout_id=$1 AND status='sent' AND recovered_at IS NULL AND sent_at <= $2`,
    [checkoutId, completedAt, amount]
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

// Eén code per checkout+herinnering, zodat kliks per herinnering te tellen zijn.
// De url wordt elke keer bijgewerkt (met of zonder korting, wat er net verstuurd wordt).
async function getOrCreateLink(checkoutId, reminder, url) {
  const existing = await pool.query(`SELECT code FROM links WHERE checkout_id=$1 AND reminder=$2`, [checkoutId, reminder]);
  if (existing.rowCount) {
    await pool.query(`UPDATE links SET url=$2 WHERE code=$1`, [existing.rows[0].code, url]);
    return existing.rows[0].code;
  }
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
  if (r.rows[0]?.url) return r.rows[0].url;
  // Korte link van een testbericht (v1): naar de productpagina.
  const t = await pool.query(`SELECT link_url FROM test_messages WHERE link_code=$1`, [code]);
  return t.rows[0]?.link_url || null;
}

async function registerClick(code) {
  const r = await pool.query(
    `UPDATE links
        SET clicks = clicks + 1,
            first_click_at = COALESCE(first_click_at, now()),
            last_click_at = now()
      WHERE code=$1`,
    [code]
  );
  // Klik op een testlink: alleen bij de test zelf, niet in de cijfers.
  if (!r.rowCount) await pool.query(`UPDATE test_messages SET clicks = clicks + 1 WHERE link_code=$1`, [code]);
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

// ---------- Klantberichten (Berichten in het dashboard) ----------

/**
 * Bericht van een klant opslaan. Dubbel binnengekomen (zelfde wa_message_id) = niets doen.
 * Koppelt aan de herinnering waar de klant op antwoordde (context.id), anders aan de laatste
 * herinnering naar dit nummer vóór het bericht (1 minuut speling voor klokverschil met Meta).
 * Antwoord op een testbericht ("Stuur test"): gekoppeld als "TEST", nooit aan een echte winkelwagen.
 * Geeft { isNew, checkoutName, product }.
 */
async function saveInbound(m) {
  const r = await pool.query(
    `WITH test AS (
       SELECT 'TEST'::text AS checkout_name, product FROM test_messages
        WHERE $9::text IS NOT NULL AND wa_message_id = $9::text
        LIMIT 1
     ),
     link AS (
       SELECT checkout_name, product FROM sent_messages
        WHERE ($9::text IS NOT NULL AND wa_message_id = $9::text)
           OR (phone_hash = $4::text AND status IN ${MAYBE_DELIVERED} AND sent_at <= $8::timestamptz + interval '1 minute')
        ORDER BY COALESCE(wa_message_id = $9::text, false) DESC, sent_at DESC
        LIMIT 1
     )
     INSERT INTO inbound_messages
       (wa_message_id, phone, phone_masked, profile_name, type, text, is_opt_out, received_at, read_at, checkout_name, product)
     SELECT $1::text, $2::text, $3::text, $5::text, $6::text, $7::text, $10::boolean, $8::timestamptz, $11::timestamptz,
            COALESCE((SELECT checkout_name FROM test), (SELECT checkout_name FROM link)),
            CASE WHEN EXISTS (SELECT 1 FROM test) THEN (SELECT product FROM test) ELSE (SELECT product FROM link) END
     ON CONFLICT (wa_message_id) DO NOTHING
     RETURNING id, checkout_name, product`,
    [m.waMessageId, m.phone, m.phoneMasked, m.phoneHash, m.profileName || null, m.type || null, m.text || "",
     m.receivedAt, m.contextId || null, !!m.isOptOut, m.readAt || null]
  );
  if (!r.rowCount) return { isNew: false };
  return { isNew: true, id: r.rows[0].id, checkoutName: r.rows[0].checkout_name, product: r.rows[0].product };
}

// Laatste bericht van dit nummer dat het 24-uursvenster van Meta opent (ms, of null).
async function lastInboundAt(phone, excludedTypes = []) {
  const r = await pool.query(
    `SELECT MAX(received_at) AS at FROM inbound_messages WHERE phone=$1 AND NOT (COALESCE(type,'') = ANY($2::text[]))`,
    [phone, excludedTypes]
  );
  return r.rows[0]?.at ? new Date(r.rows[0].at).getTime() : null;
}

// Eerst het antwoord vastleggen, dan pas versturen. Bestaat client_id al, dan was het al verstuurd (dubbelklik).
async function claimReply(m) {
  const r = await pool.query(
    `INSERT INTO outbound_replies (client_id, phone, phone_masked, text, sent_by, status)
     VALUES ($1,$2,$3,$4,$5,'pending')
     ON CONFLICT (client_id) DO NOTHING
     RETURNING id`,
    [m.clientId, m.phone, m.phoneMasked, m.text, m.sentBy || null]
  );
  return r.rowCount ? r.rows[0].id : null;
}

async function finishReply(id, { status, waMessageId = null, error = null }) {
  await pool.query(`UPDATE outbound_replies SET status=$2, wa_message_id=$3, error=$4 WHERE id=$1`, [
    id, status, waMessageId, error ? String(error).slice(0, 500) : null,
  ]);
}

// Hoogste id van een bericht van dit nummer (0 als er geen is): de grens voor gelezen/beantwoord.
async function maxInboundId(phone) {
  const r = await pool.query(`SELECT COALESCE(MAX(id),0)::int AS id FROM inbound_messages WHERE phone=$1`, [phone]);
  return r.rows[0]?.id || 0;
}

// Na een antwoord: de berichten van dit nummer tot en met upToId als gelezen en beantwoord.
// Wat later binnenkwam (ook tijdens het versturen) blijft ongelezen.
async function markInboundReplied(phone, upToId) {
  await pool.query(
    `UPDATE inbound_messages SET replied_at=now(), read_at=COALESCE(read_at, now())
      WHERE phone=$1 AND replied_at IS NULL AND id <= $2`,
    [phone, upToId]
  );
}

// Knop "Gelezen": alleen de berichten die in beeld waren (tot en met upToId).
async function markInboundRead(phone, upToId) {
  const r = await pool.query(`UPDATE inbound_messages SET read_at=now() WHERE phone=$1 AND read_at IS NULL AND id <= $2`, [
    phone, upToId,
  ]);
  return r.rowCount;
}

// Gesprekken voor het dashboard: de 40 nummers met de nieuwste berichten (laatste 90 dagen) plus
// ALLE nummers met een ongelezen bericht (hoe oud ook). Per nummer de laatste 50 berichten plus
// ALLE ongelezen berichten, en de laatste 50 antwoorden. Voor nummers in expand (knop "Toon oudere
// berichten") tot 1000. Met per nummer het echte aantal ongelezen/totaal, en of het afgemeld is.
async function getInbox(expand = []) {
  const inbound = await pool.query(`
    WITH phones AS (
      (SELECT phone FROM inbound_messages
        WHERE received_at > now() - interval '90 days'
        GROUP BY phone ORDER BY MAX(received_at) DESC LIMIT 40)
      UNION
      (SELECT DISTINCT phone FROM inbound_messages WHERE read_at IS NULL)
    ),
    ranked AS (
      SELECT i.id, i.phone, i.phone_masked, i.profile_name, i.type, i.text, i.is_opt_out, i.checkout_name, i.product,
             i.received_at, i.read_at, i.replied_at,
             ROW_NUMBER() OVER (PARTITION BY i.phone ORDER BY i.received_at DESC, i.id DESC) AS rn
        FROM inbound_messages i JOIN phones p ON p.phone = i.phone
    )
    SELECT id, phone, phone_masked, profile_name, type, text, is_opt_out, checkout_name, product, received_at, read_at, replied_at
      FROM ranked WHERE rn <= 50 OR read_at IS NULL OR (phone = ANY($1::text[]) AND rn <= 1000)
     ORDER BY received_at DESC, id DESC`, [expand]);
  const phones = [...new Set(inbound.rows.map((x) => x.phone))];
  if (!phones.length) return { inbound: [], replies: [], optedOut: [], unread: 0, counts: {} };
  const replies = await pool.query(
    `SELECT id, phone, text, status, error, created_at FROM (
       SELECT id, phone, text, status, error, created_at,
              ROW_NUMBER() OVER (PARTITION BY phone ORDER BY created_at DESC, id DESC) AS rn
         FROM outbound_replies WHERE phone = ANY($1::text[])
     ) r WHERE rn <= 50 OR (phone = ANY($2::text[]) AND rn <= 1000)
     ORDER BY created_at DESC`,
    [phones, expand]
  );
  const countRows = await pool.query(
    `SELECT phone, COUNT(*) FILTER (WHERE read_at IS NULL)::int AS unread, COUNT(*)::int AS total
       FROM inbound_messages WHERE phone = ANY($1::text[]) GROUP BY phone`,
    [phones]
  );
  const counts = {};
  for (const r of countRows.rows) counts[r.phone] = { unread: r.unread, total: r.total };
  const opt = await pool.query(`SELECT phone FROM opt_outs WHERE phone = ANY($1::text[])`, [phones]);
  const unread = await pool.query(`SELECT COUNT(*)::int AS n FROM inbound_messages WHERE read_at IS NULL`);
  return { inbound: inbound.rows, replies: replies.rows, optedOut: opt.rows.map((x) => x.phone), unread: unread.rows[0]?.n || 0, counts };
}

// ---------- Testberichten ("Stuur test") ----------

const TEST_LOCK_KEY = 4815162343;
const TEST_CODE_LEN = 9;

// Hoeveel tests in het laatste uur, en wanneer er weer één bij mag.
async function testUsageWith(q) {
  const r = await q.query(
    `SELECT COUNT(*)::int AS n, MIN(created_at) AS first FROM test_messages WHERE created_at > now() - interval '1 hour'`
  );
  const first = r.rows[0]?.first;
  return { used: r.rows[0]?.n || 0, resetAt: first ? new Date(new Date(first).getTime() + 3600000).toISOString() : null };
}
const testUsage = () => testUsageWith(pool);

/**
 * Test vastleggen vóór het versturen, alleen als er dit uur nog ruimte is (limit per uur). Tellen en
 * vastleggen in één transactie met een slot, zodat twee klikken (of twee kopieën van de app) samen
 * nooit over de limiet gaan. Geeft { id, linkCode, used } of { limited: true, used, resetAt }.
 */
async function claimTestSend(m, limit) {
  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    await client.query(`SELECT pg_advisory_xact_lock($1)`, [TEST_LOCK_KEY]);
    const usage = await testUsageWith(client);
    if (usage.used >= limit) {
      await client.query("ROLLBACK");
      return { limited: true, ...usage };
    }
    for (let attempt = 0; attempt < 5; attempt++) {
      const code = makeCode(TEST_CODE_LEN);
      const r = await client.query(
        `INSERT INTO test_messages (sent_by, phone_masked, first_name, template, product, discount_code, link_code, link_url)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8)
         ON CONFLICT (link_code) DO NOTHING
         RETURNING id`,
        [m.sentBy, m.phoneMasked, m.firstName, m.template, m.product, m.discountCode, code, m.linkUrl]
      );
      if (r.rowCount) {
        await client.query("COMMIT");
        return { id: r.rows[0].id, linkCode: code, used: usage.used + 1 };
      }
    }
    throw new Error("Kon geen unieke testlink maken na 5 pogingen");
  } catch (e) {
    await client.query("ROLLBACK").catch(() => {});
    throw e;
  } finally {
    client.release();
  }
}

// Is dit bericht-id van een testbericht? (webhook: een test zet niemand op de afmeldlijst)
async function isTestMessage(waMessageId) {
  const r = await pool.query(`SELECT 1 FROM test_messages WHERE wa_message_id=$1 LIMIT 1`, [waMessageId]);
  return r.rowCount > 0;
}

async function finishTestSend(id, { status, waMessageId = null, error = null, template = null }) {
  await pool.query(
    `UPDATE test_messages SET status=$2, wa_message_id=$3, error=$4, template=COALESCE($5, template) WHERE id=$1`,
    [id, status, waMessageId, error ? String(error).slice(0, 500) : null, template]
  );
}

// ---------- Dashboard ----------

async function getStats() {
  const totals = await pool.query(`
    SELECT reminder,
           COUNT(*) FILTER (WHERE status='sent')::int AS sent,
           COUNT(*) FILTER (WHERE status='sent' AND discount_code IS NOT NULL)::int AS with_discount,
           COUNT(*) FILTER (WHERE status='failed')::int AS failed,
           COUNT(*) FILTER (WHERE status='unknown')::int AS unknown,
           COUNT(*) FILTER (WHERE recovered_at IS NOT NULL)::int AS recovered,
           COALESCE(SUM(recovered_amount) FILTER (WHERE recovered_at IS NOT NULL),0)::float AS recovered_value,
           COALESCE(SUM(amount) FILTER (WHERE status='sent'),0)::float AS cart_value
    FROM sent_messages
    WHERE sent_at > now() - interval '30 days'
    GROUP BY reminder
  `);
  const perDay = await pool.query(`
    SELECT to_char(sent_at AT TIME ZONE 'Europe/Amsterdam','YYYY-MM-DD') AS day,
           reminder, COUNT(*)::int AS n
    FROM sent_messages
    WHERE status='sent' AND sent_at > now() - interval '14 days'
    GROUP BY 1,2 ORDER BY 1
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
  // Testberichten apart: in "Laatste berichten" met het label TEST, verder nergens meegeteld.
  const recentTests = await pool.query(`
    SELECT created_at AS sent_at, phone_masked, first_name, template, product, discount_code, status, error, clicks
    FROM test_messages ORDER BY created_at DESC LIMIT 10
  `);
  const recent = await pool.query(`
    SELECT s.checkout_name, s.reminder, s.phone_masked, s.first_name, s.amount::float,
           s.product, s.lang, s.country, s.sent_at, s.status, s.error, s.discount_code, s.recovered_at,
           COALESCE(l.clicks,0)::int AS clicks
    FROM sent_messages s
    LEFT JOIN links l ON l.checkout_id = s.checkout_id AND l.reminder = s.reminder
    ORDER BY s.sent_at DESC LIMIT 30
  `);
  return {
    totals: totals.rows,
    perDay: perDay.rows,
    clicks: clicks.rows,
    optOuts: optOuts.rows[0]?.n || 0,
    recent: recent.rows,
    recentTests: recentTests.rows,
  };
}

module.exports = {
  pool,
  init,
  getSettings,
  saveSettings,
  hasSent,
  sentToPhoneWithin,
  claimSend,
  releaseClaim,
  lastSentAt,
  withRunLock,
  markSent,
  markUnknown,
  markFailed,
  markFailedByWaId,
  updateClaimTemplate,
  canRetryWithoutPhoto,
  reclaimWithoutPhoto,
  markRecovered,
  getOrCreateLink,
  resolveLink,
  registerClick,
  isOptedOut,
  addOptOut,
  saveInbound,
  lastInboundAt,
  claimReply,
  finishReply,
  maxInboundId,
  markInboundReplied,
  markInboundRead,
  getInbox,
  testUsage,
  claimTestSend,
  finishTestSend,
  isTestMessage,
  getStats,
};
