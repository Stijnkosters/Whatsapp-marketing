/**
 * Tests voor de koppeling met Drivemax HQ (/hq/api/* met X-HQ-Sleutel) en ALLEEN_VIA_HQ.
 * Draaien: npm test (of: node --test test-hq.js).
 * GEEN echte netwerkcall: fetch is dichtgezet (alleen 127.0.0.1), Shopify staat bewust "niet ingesteld",
 * de database is nagebootst en er wordt GEEN WhatsApp-bericht of mail verstuurd.
 */
const test = require("node:test");
const assert = require("node:assert/strict");

const SLEUTEL = "hq-test-sleutel-0123456789-abcdefghijklmnop"; // alleen voor de test
Object.assign(process.env, {
  ADMIN_USER: "stijn",
  ADMIN_PASSWORD: "test-admin-wachtwoord",
  HQ_SLEUTEL: SLEUTEL,
  META_PHONE_ID: "1234567890",
  META_TOKEN: "test-meta-token",
  PUBLIC_URL: "https://go.example.test",
  META_APP_SECRET: "test-app-secret",
});
// Shopify niet ingesteld: een run doet dan niets (missingConfig), omzet/korting worden niet opgevraagd.
for (const k of ["SHOPIFY_STORE", "SHOPIFY_CLIENT_ID", "SHOPIFY_CLIENT_SECRET", "SHOPIFY_TOKEN", "ALLOWED_COUNTRIES", "ALLEEN_VIA_HQ",
  "SMTP_HOST", "SMTP_PORT", "SMTP_USER", "SMTP_PASS", "SMTP_FROM", "NOTIFY_EMAIL"]) delete process.env[k];

const echteFetch = globalThis.fetch;
const buiten = [];
globalThis.fetch = (url, opts) => {
  const u = new URL(String(url));
  if (u.hostname !== "127.0.0.1") { buiten.push(String(url)); throw new Error(`Test probeerde naar buiten te gaan: ${u.hostname}`); }
  return echteFetch(url, opts);
};

const { mergeSettings } = require("./settings");
const db = require("./db");
const R = require("./recovery");

// ---------- Nep-database (alleen wat de API-routes gebruiken) ----------
const st = { settings: mergeSettings({ discount: { code: "" } }), saved: [], claims: [], read: [] };
Object.assign(db, {
  async getSettings() { return mergeSettings(st.settings); },
  async saveSettings(s) { st.saved.push(s); st.settings = s; },
  async getStats() { return { totals: [{ sent: 3, with_discount: 1, failed: 0, unknown: 0, recovered: 1, cart_value: 120, recovered_value: 40 }], perDay: [], recent: [], clicks: [], optOuts: 2 }; },
  async getInbox() { return { inbound: [], replies: [], optedOut: [], unread: 0, counts: {} }; },
  async markInboundRead(phone, upTo) { st.read.push({ phone, upTo }); return 1; },
});
// replyToCustomer gebruikt de database via de test-haak: klantbericht van net binnen, claim legt vast en
// geeft null terug (= "al verstuurd"), zodat er nooit iets naar Meta gaat.
R._setTestHooks({
  db: {
    async lastInboundAt() { return new Date(Date.now() - 60e3); },
    async maxInboundId() { return 7; },
    async claimReply(m) { st.claims.push(m); return null; },
  },
});

const { app, HQ_ROUTES } = require("./server");
let server, basis;
test.before(async () => {
  await new Promise((r) => { server = app.listen(0, "127.0.0.1", r); });
  basis = `http://127.0.0.1:${server.address().port}`;
});
test.after(() => { server.close(); globalThis.fetch = echteFetch; });

const AUTH = "Basic " + Buffer.from("stijn:test-admin-wachtwoord").toString("base64");
async function vraag(methode, pad, { headers = {}, body, ip } = {}) {
  const h = { ...headers };
  if (ip) h["X-Forwarded-For"] = ip;
  let b;
  if (body !== undefined) { b = typeof body === "string" ? body : JSON.stringify(body); h["Content-Type"] = h["Content-Type"] || "application/json"; }
  const r = await fetch(basis + pad, { method: methode, headers: h, body: b, redirect: "manual" });
  const tekst = await r.text();
  let json = null;
  try { json = JSON.parse(tekst); } catch { /* geen json */ }
  return { status: r.status, headers: r.headers, tekst, json };
}
const hq = (methode, pad, opts = {}) => vraag(methode, pad, { ...opts, headers: { "X-HQ-Sleutel": SLEUTEL, ...(opts.headers || {}) } });
const eigen = (methode, pad, opts = {}) => vraag(methode, pad, { ...opts, headers: { Authorization: AUTH, ...(opts.headers || {}) } });

test("HQ: overzicht met de goede sleutel = zelfde als het eigen dashboard, no-store", async () => {
  const a = await hq("GET", "/hq/api/overview", { ip: "203.0.113.1" });
  const b = await eigen("GET", "/api/overview");
  assert.equal(a.status, 200);
  assert.equal(a.headers.get("cache-control"), "no-store");
  const zonderTijd = (j) => ({ ...j, now: null });
  assert.deepEqual(zonderTijd(a.json), zonderTijd(b.json));
  assert.equal(a.json.config.hqKoppeling, true);
  assert.equal(a.json.config.alleenViaHq, false);
  assert.ok(!a.tekst.includes(SLEUTEL) && !a.tekst.includes("test-meta-token"));
});

test("HQ: zonder of met foute sleutel 401; Basic Auth opent /hq/api niet", async () => {
  for (const headers of [{}, { "X-HQ-Sleutel": "fout" }, { "X-HQ-Sleutel": SLEUTEL + "x" }, { Authorization: AUTH }]) {
    const r = await vraag("GET", "/hq/api/overview", { headers, ip: "203.0.113.2" });
    assert.equal(r.status, 401, JSON.stringify(Object.keys(headers)));
    assert.ok(!r.json || !("settings" in r.json));
  }
});

test("HQ: de sleutel opent het eigen dashboard en /api niet", async () => {
  for (const p of ["/", "/api/overview", "/api/messages"]) {
    const r = await vraag("GET", p, { headers: { "X-HQ-Sleutel": SLEUTEL } });
    assert.equal(r.status, 401, p);
  }
});

test("HQ: alleen de vaste lijst; /diag en onbekende routes 404 (ook met sleutel), zonder sleutel 401", async () => {
  assert.deepEqual([...HQ_ROUTES].sort(), ["GET /messages", "GET /overview", "POST /messages/read", "POST /messages/reply", "POST /notify/test", "POST /run", "POST /settings"]);
  for (const [m, p] of [["GET", "/hq/api/diag"], ["GET", "/hq/api/settings"], ["POST", "/hq/api/overview"], ["GET", "/hq/api"], ["GET", "/hq/api/Overview"], ["GET", "/hq/api/overview/"], ["DELETE", "/hq/api/settings"]]) {
    assert.equal((await hq(m, p, { body: m === "GET" ? undefined : {} })).status, 404, `${m} ${p}`);
    assert.equal((await vraag(m, p, { ip: "203.0.113.3" })).status, 401, `${m} ${p} zonder sleutel`);
  }
});

test("HQ: instellingen gaan door dezelfde validatie als in het dashboard", async () => {
  const fout = { ...mergeSettings({}), reminder2: { enabled: true, delayMinutes: 60 }, reminder1: { enabled: true, delayMinutes: 120 } };
  const a = await hq("POST", "/hq/api/settings", { body: fout });
  const b = await eigen("POST", "/api/settings", { body: fout });
  assert.equal(a.status, 400);
  assert.deepEqual(a.json, b.json);
  assert.match(a.json.error, /herinnering 2 moet langer/);
  const tel = await hq("POST", "/hq/api/settings", { body: { ...mergeSettings({}), testPhones: ["abc"] } });
  assert.equal(tel.status, 400);
  assert.match(tel.json.error, /Testnummer klopt niet/);
  // Geldig: opgeslagen zoals sanitizeSettings het maakt (testnummer genormaliseerd, land buiten de lijst uit).
  const voor = st.saved.length;
  const ok = await hq("POST", "/hq/api/settings", { body: { ...mergeSettings({}), testPhones: ["06 12345678"], countries: { NL: true, BE: false, DE: true } } });
  assert.equal(ok.status, 200);
  assert.equal(st.saved.length, voor + 1);
  assert.deepEqual(ok.json.settings.testPhones, ["31612345678"]);
  assert.equal(ok.json.settings.countries.DE, false);
});

test("HQ: wijzigen alleen als JSON (415), zoals in het dashboard", async () => {
  const r = await hq("POST", "/hq/api/settings", { body: "enabled=1", headers: { "Content-Type": "application/x-www-form-urlencoded" } });
  assert.equal(r.status, 415);
});

test("HQ: run en proefrun gaan naar dezelfde run (Shopify niet ingesteld = er gebeurt niets)", async () => {
  const proef = await hq("POST", "/hq/api/run?dry=1", { body: {} });
  assert.equal(proef.status, 200);
  assert.match(proef.json.error, /Instellingen ontbreken: SHOPIFY_STORE/);
  const echt = await hq("POST", "/hq/api/run", { body: {} });
  assert.equal(echt.status, 200);
  assert.match(echt.json.error, /Instellingen ontbreken/);
});

test("HQ: antwoord gaat door replyToCustomer (24 uur, clientId) met afzender 'stijn (HQ)'", async () => {
  const leeg = await hq("POST", "/hq/api/messages/reply", { body: { phone: "31612345678", text: "   ", clientId: "abcdefgh12" } });
  assert.equal(leeg.status, 400);
  assert.equal(leeg.json.retryable, true);
  const r = await hq("POST", "/hq/api/messages/reply", { body: { phone: "31612345678", text: "Hoi!", clientId: "abcdefgh12", seenUpTo: 7 } });
  assert.equal(r.status, 409);
  assert.equal(r.json.duplicate, true);
  const claim = st.claims.at(-1);
  assert.equal(claim.sentBy, "stijn (HQ)");
  assert.equal(claim.clientId, "abcdefgh12");
  // Via het eigen dashboard blijft de afzender 'stijn'.
  await eigen("POST", "/api/messages/reply", { body: { phone: "31612345678", text: "Hoi!", clientId: "abcdefgh13" } });
  assert.equal(st.claims.at(-1).sentBy, "stijn");
});

test("HQ: gelezen, berichten en testmail (mail staat uit: er gaat niets weg)", async () => {
  const g = await hq("POST", "/hq/api/messages/read", { body: { phone: "31612345678", upToId: 5 } });
  assert.equal(g.status, 200);
  assert.deepEqual(st.read.at(-1), { phone: "31612345678", upTo: 5 });
  const m = await hq("GET", "/hq/api/messages?expand=31612345678");
  assert.equal(m.status, 200);
  assert.deepEqual(m.json.conversations, []);
  const t = await hq("POST", "/hq/api/notify/test", { body: {} });
  assert.equal(t.status, 400);
  assert.equal(t.json.sent, false);
});

test("ALLEEN_VIA_HQ=1: eigen dashboard alleen-lezen, HQ kan wel wijzigen; weghalen = weer gewoon", async () => {
  process.env.ALLEEN_VIA_HQ = "1";
  try {
    for (const [p, body] of [["/api/settings", mergeSettings({})], ["/api/run?dry=1", {}], ["/api/messages/read", { phone: "31612345678", upToId: 1 }], ["/api/messages/reply", { phone: "31612345678", text: "x" }], ["/api/notify/test", {}]]) {
      const r = await eigen("POST", p, { body });
      assert.equal(r.status, 403, p);
      assert.match(r.json.error, /alleen via Drivemax HQ/);
    }
    assert.equal((await eigen("GET", "/api/overview")).json.config.alleenViaHq, true);
    assert.equal((await eigen("GET", "/api/messages")).status, 200);
    assert.equal((await hq("POST", "/hq/api/settings", { body: mergeSettings({}) })).status, 200);
  } finally {
    delete process.env.ALLEEN_VIA_HQ;
  }
  assert.equal((await eigen("POST", "/api/settings", { body: mergeSettings({}) })).status, 200);
});

test("HQ: 20 foute sleutels per adres = 429 (ook daarna met de goede sleutel)", async () => {
  const ip = "198.51.100.77";
  for (let i = 0; i < 20; i++) assert.equal((await vraag("GET", "/hq/api/overview", { headers: { "X-HQ-Sleutel": "fout" + i }, ip })).status, 401);
  assert.equal((await vraag("GET", "/hq/api/overview", { headers: { "X-HQ-Sleutel": SLEUTEL }, ip })).status, 429);
  assert.equal((await hq("GET", "/hq/api/overview", { ip: "198.51.100.78" })).status, 200);
});

test("HQ: geen enkele call naar buiten", () => {
  assert.deepEqual(buiten, []);
});

test("HQ-poort: dicht (503) zonder, met te korte of met dezelfde sleutel als het wachtwoord", () => {
  const { maakHqPoort } = require("./hq-koppeling");
  for (const [sleutel, pw] of [[undefined, "pw"], ["x".repeat(31), "pw"], ["y".repeat(40), "y".repeat(40)]]) {
    const poort = maakHqPoort({ sleutel, adminPassword: pw });
    let status = 0, door = false;
    poort({ ip: "1.2.3.4", get: () => sleutel }, { set() {}, status(s) { status = s; return { json() {} }; } }, () => { door = true; });
    assert.equal(door, false);
    assert.equal(status, 503);
  }
});
