/**
 * Lokale tests — draaien met:  npm test   (of: node --test test.js)
 * Shopify en Meta zijn nagebootst: er gaat GEEN echte netwerkcall de deur uit en er
 * wordt GEEN WhatsApp-bericht verstuurd. Elke onbekende URL laat de test falen.
 * Geen database nodig: een nep-database in het geheugen.
 */
const test = require("node:test");
const assert = require("node:assert/strict");
const crypto = require("crypto");

// Nep-omgeving (geen echte sleutels).
Object.assign(process.env, {
  SHOPIFY_STORE: "test-shop.myshopify.com",
  SHOPIFY_CLIENT_ID: "test-client-id",
  SHOPIFY_CLIENT_SECRET: "test-client-secret",
  META_PHONE_ID: "1234567890",
  META_TOKEN: "test-meta-token",
  PUBLIC_URL: "https://go.example.test",
  META_APP_SECRET: "test-app-secret",
});
delete process.env.ALLOWED_COUNTRIES;
delete process.env.SHOPIFY_TOKEN;
delete process.env.SHOPIFY_API_VERSION;
delete process.env.META_API_VERSION;
delete process.env.TEMPLATE_KORTING;
delete process.env.TEMPLATE_ZONDER;

const { DEFAULT_SETTINGS, mergeSettings, sanitizeSettings } = require("./settings");
const R = require("./recovery");

// ---------- Nep-database ----------

// Zelfde als in db.js: deze statussen tellen als "misschien aangekomen".
const MAYBE_DELIVERED = ["sent", "pending", "unknown"];

function memDb(settings) {
  const st = { settings: mergeSettings(settings), rows: [], links: [], optOuts: new Map(), settingsReads: 0, locked: false };
  return {
    st,
    async getSettings() { st.settingsReads++; return mergeSettings(st.onSettingsRead ? st.onSettingsRead(st.settingsReads, st.settings) : st.settings); },
    async withRunLock(fn) { if (st.locked) return null; st.locked = true; try { return await fn(); } finally { st.locked = false; } },
    async releaseClaim(id, n) { st.rows = st.rows.filter((r) => !(r.checkoutId === id && r.reminder === n && r.status === "pending")); },
    async lastSentAt(id) { const t = st.rows.filter((r) => r.checkoutId === id && MAYBE_DELIVERED.includes(r.status)).map((r) => r.at); return t.length ? Math.max(...t) : null; },
    async hasSent(id, n) { return st.rows.some((r) => r.checkoutId === id && r.reminder === n); },
    async sentToPhoneWithin(hash, hours, exceptId) {
      const since = Date.now() - hours * 3600000;
      return st.rows.some((r) => r.phoneHash === hash && r.checkoutId !== exceptId && MAYBE_DELIVERED.includes(r.status) && r.at > since);
    },
    async claimSend(m) {
      if (st.rows.some((r) => r.checkoutId === m.checkoutId && r.reminder === m.reminder)) return false;
      st.rows.push({ ...m, status: "pending", at: Date.now() });
      if (st.onClaim) await st.onClaim(m);
      return true;
    },
    async markSent(id, n, wa) { Object.assign(st.rows.find((r) => r.checkoutId === id && r.reminder === n), { status: "sent", wa }); },
    async markUnknown(id, n, error) { Object.assign(st.rows.find((r) => r.checkoutId === id && r.reminder === n), { status: "unknown", error, at: Date.now() }); },
    async markFailed(id, n, error) { Object.assign(st.rows.find((r) => r.checkoutId === id && r.reminder === n), { status: "failed", error }); },
    async markFailedByWaId(wa, error) { const r = st.rows.find((x) => x.wa === wa); if (r) Object.assign(r, { status: "failed", error }); },
    async markRecovered(id, at, amount) { for (const r of st.rows) if (r.checkoutId === id && r.status === "sent") Object.assign(r, { recoveredAt: at, amount }); },
    async getOrCreateLink(id, n, url) {
      let l = st.links.find((x) => x.checkoutId === id && x.reminder === n);
      if (l) l.url = url;
      else st.links.push((l = { code: "code" + (st.links.length + 1), checkoutId: id, reminder: n, url }));
      return l.code;
    },
    async isOptedOut(phone) { return st.optOuts.has(phone); },
    async addOptOut(phone, masked, source) { if (!st.optOuts.has(phone)) st.optOuts.set(phone, source); },
  };
}

// ---------- Nep-Shopify en nep-Meta ----------

const DAY = 86400000;
const iso = (msAgo) => new Date(Date.now() - msAgo).toISOString();
const minAgo = (m) => iso(m * 60000);

function discountNode(over = {}) {
  return {
    id: "gid://shopify/DiscountCodeNode/1",
    codeDiscount: {
      __typename: "DiscountCodeBasic",
      title: "20",
      status: "ACTIVE",
      startsAt: iso(30 * DAY),
      endsAt: null,
      usageLimit: null,
      asyncUsageCount: 1,
      appliesOncePerCustomer: false,
      context: { __typename: "DiscountBuyerSelectionAll", all: "ALL" },
      customerGets: {
        appliesOnOneTimePurchase: true,
        value: { __typename: "DiscountPercentage", percentage: 0.2 },
        items: { __typename: "AllDiscountItems", allItems: true },
      },
      minimumRequirement: null,
      ...over,
    },
  };
}

let world;
function resetWorld(settings = {}) {
  world = {
    checkouts: [],
    discount: discountNode(),
    discountError: false,
    ordersFor: () => [],
    metaError: null,
    metaUnclear: null,
    unclearSends: 0,
    sends: [],
    calls: [],
    queries: [],
  };
  const db = memDb({ enabled: true, testMode: false, activeSince: iso(2 * DAY), ...settings });
  R._setTestHooks({ db, sleep: async () => {} });
  return db;
}

const json = (obj, status = 200) => ({ ok: status < 400, status, json: async () => obj });

global.fetch = async (url, init = {}) => {
  url = String(url);
  world.calls.push(url);
  if (url === "https://test-shop.myshopify.com/admin/oauth/access_token") {
    assert.match(String(init.body), /grant_type=client_credentials/);
    return json({ access_token: "nep-token", scope: "read_orders", expires_in: 86399 });
  }
  if (url === "https://test-shop.myshopify.com/admin/api/2026-10/graphql.json") {
    assert.equal(init.headers["X-Shopify-Access-Token"], "nep-token");
    const { query, variables } = JSON.parse(init.body);
    world.queries.push(query.match(/query\s+(\w+)/)?.[1] || "?");
    if (query.includes("abandonedCheckouts")) {
      return json({ data: { abandonedCheckouts: { pageInfo: { hasNextPage: false, endCursor: null }, nodes: world.checkouts } } });
    }
    if (query.includes("codeDiscountNodeByCode")) {
      if (world.discountError) return json({ errors: [{ message: "Throttled" }] });
      return json({ data: { codeDiscountNodeByCode: world.discount } });
    }
    if (query.includes("orders(")) return json({ data: { orders: { nodes: world.ordersFor(variables.q) } } });
    throw new Error("Onbekende Shopify-query in test");
  }
  if (url === "https://graph.facebook.com/v26.0/1234567890/messages") {
    const body = JSON.parse(init.body);
    if (world.metaUnclear === "netwerk") { world.unclearSends++; throw new TypeError("fetch failed (socket hang up)"); }
    if (world.metaUnclear === "timeout") { world.unclearSends++; throw new DOMException("The operation was aborted due to timeout", "TimeoutError"); }
    if (world.metaUnclear === "500") { world.unclearSends++; return json({ error: { code: 131000, message: "Something went wrong" } }, 500); }
    if (world.metaUnclear === "geen-id") { world.unclearSends++; return json({ messaging_product: "whatsapp" }); }
    if (world.metaError) return json({ error: world.metaError }, 400);
    world.sends.push(body);
    return json({ messages: [{ id: "wamid.TEST" + world.sends.length }] });
  }
  throw new Error(`Onverwachte netwerkcall in test: ${url}`);
};

let nextId = 1;
function checkout(o = {}) {
  const id = o.id || `gid://shopify/AbandonedCheckout/${nextId++}`;
  const country = o.country === undefined ? "NL" : o.country;
  const addr = country ? { firstName: null, phone: o.phone === undefined ? "06 12345678" : o.phone, countryCodeV2: country } : null;
  const c = {
    id,
    name: "#" + id.split("/").pop(),
    createdAt: minAgo(o.createdMin ?? o.min ?? 16),
    updatedAt: minAgo(o.min ?? 16),
    completedAt: o.completedAt || null,
    abandonedCheckoutUrl: `https://drivemax.nl/88/checkouts/ac/tok${id.split("/").pop()}/recover?key=abc&locale=nl`,
    discountCodes: o.discountCodes || [],
    totalPriceSet: { shopMoney: { amount: "49.95" } },
    subtotalPriceSet: { shopMoney: { amount: o.subtotal || "44.95", currencyCode: "EUR" } },
    customer: o.noCustomer ? null : {
      id: o.customerId || "gid://shopify/Customer/77",
      firstName: o.firstName === undefined ? "jan" : o.firstName,
      defaultPhoneNumber: o.defaultPhone ? { phoneNumber: o.defaultPhone, smsMarketingConsent: { state: o.consent || "NOT_SUBSCRIBED" } } : null,
      defaultAddress: null,
    },
    billingAddress: addr,
    shippingAddress: addr,
    lineItems: { nodes: [{ title: "DiagMax", quantity: 1 }] },
  };
  world.checkouts.push(c);
  return c;
}

const bodyParams = (send) => send.template.components[0].parameters.map((p) => p.text);
const urlButton = (send) => send.template.components.find((c) => c.sub_type === "url");

// ---------- Tests ----------

test("standaardinstellingen: 1 bericht na 15 min, tweede uit, alleen NL/BE, code 20, opt-in niet verplicht, hoofdschakelaar uit", () => {
  assert.equal(DEFAULT_SETTINGS.reminder1.enabled, true);
  assert.equal(DEFAULT_SETTINGS.reminder1.delayMinutes, 15);
  assert.equal(DEFAULT_SETTINGS.reminder2.enabled, false);
  assert.deepEqual(Object.keys(DEFAULT_SETTINGS.countries).filter((c) => DEFAULT_SETTINGS.countries[c]), ["NL", "BE"]);
  assert.equal(DEFAULT_SETTINGS.discount.code, "20");
  assert.equal(DEFAULT_SETTINGS.requireOptIn, false);
  assert.equal(DEFAULT_SETTINGS.enabled, false);
  assert.equal(DEFAULT_SETTINGS.testMode, true);
});

test("alleen NL en BE, allebei in het Nederlands; andere landen nooit", async () => {
  resetWorld();
  checkout({ country: "NL", phone: "06 11111111" });
  checkout({ country: "BE", phone: "0470 22 33 44" });
  checkout({ country: "DE", phone: "+49 151 23456789" });
  checkout({ country: "FR", phone: "+33 6 12 34 56 78" });
  checkout({ country: "US", phone: "+1 415 555 0101" });
  checkout({ country: null });
  const r = await R.runRecovery();
  assert.equal(r.sent, 2);
  assert.deepEqual(world.sends.map((s) => s.to).sort(), ["31611111111", "32470223344"]);
  for (const s of world.sends) assert.equal(s.template.language.code, "nl");
  assert.equal(r.skipped.country, 3); // DE, FR, US
  assert.equal(r.skipped.phone, 1); // checkout zonder land en zonder adres
});

test("timing: pas na 15 minuten, niet terwijl de klant nog bezig is, en niet als hij te oud is", async () => {
  resetWorld();
  checkout({ min: 10, phone: "06 11111111" }); // te vroeg
  checkout({ min: 16, phone: "06 22222222" }); // op tijd
  checkout({ createdMin: 40, min: 5, phone: "06 33333333" }); // 5 min geleden nog actief
  checkout({ createdMin: 13 * 60, min: 13 * 60, phone: "06 44444444" }); // ouder dan 15 min + 12 uur
  const r = await R.runRecovery();
  assert.equal(r.sent, 1);
  assert.equal(world.sends[0].to, "31622222222");
});

test("tweede herinnering staat standaard uit", async () => {
  const db = resetWorld();
  const c = checkout({ createdMin: 25 * 60, min: 25 * 60 });
  db.st.rows.push({ checkoutId: c.id, reminder: 1, status: "sent", at: Date.now() - 25 * 3600000 });
  const r = await R.runRecovery();
  assert.equal(r.sent, 0);
  assert.equal(world.sends.length, 0);
});

test("nooit dubbel: zelfde checkout twee runs, en zelfde nummer bij twee checkouts", async () => {
  resetWorld();
  checkout({ phone: "06 12345678" });
  await R.runRecovery();
  await R.runRecovery();
  assert.equal(world.sends.length, 1);
  checkout({ phone: "+31 6 1234 5678" }); // zelfde klant, nieuwe checkout
  const r = await R.runRecovery();
  assert.equal(world.sends.length, 1);
  assert.equal(r.skipped.cooldown, 1);
});

test("code actief → variant MET korting, percentage uit Shopify, link met code naar eigen checkout", async () => {
  const db = resetWorld();
  const c = checkout({ firstName: "jan" });
  const r = await R.runRecovery();
  assert.equal(r.withDiscount, 1);
  const s = world.sends[0];
  assert.equal(s.template.name, "drivemax_winkelwagen_korting");
  assert.deepEqual(bodyParams(s), ["Jan", "20"]);
  assert.equal(urlButton(s).index, "0");
  const link = db.st.links.find((l) => l.checkoutId === c.id);
  assert.equal(urlButton(s).parameters[0].text, link.code);
  const u = new URL(link.url);
  assert.equal(u.origin + u.pathname, "https://drivemax.nl/discount/20");
  assert.equal(u.searchParams.get("redirect"), "/88/checkouts/ac/tok" + c.id.split("/").pop() + "/recover?key=abc&locale=nl");
  const quick = s.template.components.find((x) => x.sub_type === "quick_reply");
  assert.equal(quick.index, "1");
  assert.equal(quick.parameters[0].payload, R.OPT_OUT_PAYLOAD);
});

for (const [label, setup] of [
  ["verlopen (EXPIRED)", () => { world.discount = discountNode({ status: "EXPIRED", endsAt: iso(8 * 3600000) }); }],
  ["bestaat niet", () => { world.discount = null; }],
  ["Shopify geeft een fout", () => { world.discountError = true; }],
  ["loopt binnen 24 uur af", () => { world.discount = discountNode({ endsAt: new Date(Date.now() + 3 * 3600000).toISOString() }); }],
  ["vast bedrag i.p.v. procent", () => { world.discount = discountNode({ customerGets: { appliesOnOneTimePurchase: true, value: { __typename: "DiscountAmount" }, items: { __typename: "AllDiscountItems", allItems: true } } }); }],
  ["alleen voor bepaalde klanten", () => { world.discount = discountNode({ context: { __typename: "DiscountCustomers" } }); }],
  ["gebruikslimiet bereikt", () => { world.discount = discountNode({ usageLimit: 1, asyncUsageCount: 1 }); }],
  ["minimumbedrag niet gehaald", () => { world.discount = discountNode({ minimumRequirement: { __typename: "DiscountMinimumSubtotal", greaterThanOrEqualToSubtotal: { amount: "75.0", currencyCode: "EUR" } } }); }],
  ["staat op 1x per klant (niet zeker te controleren)", () => { world.discount = discountNode({ appliesOncePerCustomer: true }); }],
  ["is SCHEDULED", () => { world.discount = discountNode({ status: "SCHEDULED" }); }],
  ["klant heeft al een andere code", () => { world.checkoutOverride = { discountCodes: ["ANDERE10"] }; }],
]) {
  test(`code ${label} → variant ZONDER korting, geen code in de link`, async () => {
    const db = resetWorld();
    setup();
    checkout(world.checkoutOverride || {});
    const r = await R.runRecovery();
    assert.equal(r.sent, 1);
    assert.equal(r.withDiscount, 0);
    const s = world.sends[0];
    assert.equal(s.template.name, "drivemax_winkelwagen");
    assert.deepEqual(bodyParams(s), ["Jan"]);
    assert.ok(!db.st.links[0].url.includes("/discount/"));
    assert.equal(db.st.rows[0].discountCode, null);
  });
}

test("code niet bruikbaar en instelling 'geen bericht' → niets versturen", async () => {
  resetWorld({ discount: { code: "20", whenInactive: "skip", minHoursLeft: 24 } });
  world.discount = discountNode({ status: "EXPIRED" });
  checkout();
  const r = await R.runRecovery();
  assert.equal(r.sent, 0);
  assert.equal(r.skipped.discount, 1);
});

test("geen code ingesteld → variant zonder korting, Shopify wordt niet naar een code gevraagd", async () => {
  resetWorld({ discount: { code: "", whenInactive: "without", minHoursLeft: 24 } });
  checkout();
  await R.runRecovery();
  assert.equal(world.sends[0].template.name, "drivemax_winkelwagen");
  assert.ok(!world.queries.includes("DiscountByCode"));
});

test("afmelden via knop, getypt 'Stop!', WhatsApp-instelling en mislukte status 131050 worden gerespecteerd", async () => {
  const db = resetWorld();
  await R.handleWebhook({ entry: [{ changes: [{ value: {
    messages: [
      { from: "31611111111", type: "button", button: { payload: R.OPT_OUT_PAYLOAD, text: "Geen berichten meer" } },
      { from: "31622222222", type: "text", text: { body: "Stop!" } },
      { from: "31699999999", type: "text", text: { body: "Hoi, wanneer wordt het geleverd?" } },
    ],
    statuses: [{ id: "wamid.X", status: "failed", recipient_id: "31633333333", errors: [{ code: 131050, title: "marketing gestopt" }] }],
    user_preferences: [{ wa_id: "32470444444", category: "marketing_messages", value: "stop" }],
  } }] }] });
  assert.deepEqual([...db.st.optOuts.keys()].sort(), ["31611111111", "31622222222", "31633333333", "32470444444"]);
  checkout({ phone: "06 11111111" });
  checkout({ phone: "06 22222222" });
  checkout({ phone: "06 33333333" });
  checkout({ country: "BE", phone: "0470 44 44 44" });
  checkout({ phone: "06 99999999" });
  const r = await R.runRecovery();
  assert.equal(r.skipped.optOut, 4);
  assert.deepEqual(world.sends.map((s) => s.to), ["31699999999"]);
});

test("telefoonnummers: 06…, +31…, (0), 0031…, Belgisch 04…, vaste nummers afgewezen", () => {
  const cases = [
    ["06 12345678", "NL", "31612345678"],
    ["06-12345678", "NL", "31612345678"],
    ["+31 6 12345678", "NL", "31612345678"],
    ["+31 (0)6 1234 5678", "NL", "31612345678"],
    ["0031612345678", "NL", "31612345678"],
    ["31612345678", "NL", "31612345678"],
    ["612345678", "NL", "31612345678"],
    ["0470 12 34 56", "BE", "32470123456"],
    ["0470/12.34.56", "BE", "32470123456"],
    ["+32 470 12 34 56", "BE", "32470123456"],
    ["0032 470 12 34 56", "BE", "32470123456"],
    ["+32 (0)470 12 34 56", "BE", "32470123456"],
    ["06 12345678", "BE", "31612345678"], // NL-nummer van een Belgische klant
    ["020 123 4567", "NL", null], // vast nummer
    ["02 123 45 67", "BE", null], // vast nummer
    ["06 1234", "NL", null], // te kort
    ["+49 151 23456789", "NL", "4915123456789"],
    ["", "NL", null],
    ["geen", "NL", null],
  ];
  for (const [raw, country, want] of cases) assert.equal(R.normalizePhone(raw, country), want, `${raw} (${country})`);
});

test("webhook-handtekening: alleen een geldige handtekening met het App Secret telt", () => {
  const secret = "test-app-secret";
  const raw = Buffer.from(JSON.stringify({ entry: [] }));
  const good = "sha256=" + crypto.createHmac("sha256", secret).update(raw).digest("hex");
  assert.equal(R.verifySignature(raw, good, secret), true);
  assert.equal(R.verifySignature(raw, good.replace(/.$/, (c) => (c === "0" ? "1" : "0")), secret), false);
  assert.equal(R.verifySignature(Buffer.from('{"entry":[1]}'), good, secret), false); // body aangepast
  assert.equal(R.verifySignature(raw, good, "ander-secret"), false);
  assert.equal(R.verifySignature(raw, "", secret), false);
  assert.equal(R.verifySignature(raw, good, ""), false); // geen secret = weigeren
});

test("hoofdschakelaar uit → niets; testmodus → alleen testnummer", async () => {
  resetWorld({ enabled: false });
  checkout();
  const off = await R.runRecovery();
  assert.equal(off.disabled, true);
  assert.equal(world.sends.length, 0);

  resetWorld({ testMode: true, testPhones: ["31688888888"] });
  checkout({ phone: "06 12345678" });
  checkout({ phone: "06 88888888" });
  const r = await R.runRecovery();
  assert.deepEqual(world.sends.map((s) => s.to), ["31688888888"]);
  assert.equal(r.skipped.test, 1);
});

test("checkouts van vóór het aanzetten krijgen niets (geen dubbel bericht naast CK)", async () => {
  resetWorld({ activeSince: minAgo(5) });
  checkout({ min: 16 });
  const r = await R.runRecovery();
  assert.equal(r.sent, 0);
  assert.equal(r.skipped.old, 1);
});

test("al besteld via een andere checkout, of checkout afgerekend → geen bericht", async () => {
  const db = resetWorld();
  world.ordersFor = (q) => (q.includes("created_at:>=") ? [{ id: "gid://shopify/Order/9" }] : []);
  checkout();
  let r = await R.runRecovery();
  assert.equal(r.sent, 0);
  assert.equal(r.skipped.ordered, 1);

  const db2 = resetWorld();
  checkout({ completedAt: minAgo(1) });
  r = await R.runRecovery();
  assert.equal(r.sent, 0);
  assert.equal(db2.st.rows.length, 0);
  assert.equal(db.st.rows.length, 0);
});

test("mislukt bij Meta → genoteerd, niet elke run opnieuw; 131050 = afgemeld", async () => {
  const db = resetWorld();
  world.metaError = { code: 132001, message: "Template does not exist" };
  checkout({ phone: "06 12345678" });
  let r = await R.runRecovery();
  assert.equal(r.failed, 1);
  assert.equal(db.st.rows[0].status, "failed");
  world.metaError = null;
  r = await R.runRecovery();
  assert.equal(world.sends.length, 0);

  const db2 = resetWorld();
  world.metaError = { code: 131050, message: "stopped marketing" };
  checkout({ phone: "06 55555555" });
  await R.runRecovery();
  assert.ok(db2.st.optOuts.has("31655555555"));
});

test("proefrun verstuurt niets en schrijft niets weg", async () => {
  const db = resetWorld({ enabled: false });
  checkout();
  const r = await R.runRecovery({ dryRun: true });
  assert.equal(world.sends.length, 0);
  assert.equal(db.st.rows.length, 0);
  assert.equal(r.planned.length, 1);
  assert.equal(r.planned[0].template, "drivemax_winkelwagen_korting");
});

test("geen voornaam → 'daar'; percentage netjes", async () => {
  resetWorld();
  checkout({ firstName: null });
  await R.runRecovery();
  assert.deepEqual(bodyParams(world.sends[0]), ["daar", "20"]);
  assert.equal(R.percentText(0.2), "20");
  assert.equal(R.percentText(0.15), "15");
  assert.equal(R.percentText(0.125), "12,5");
});

test("instellingen opslaan: start-moment bij aanzetten en bij live gaan, testnummers opgeschoond, rare code geweigerd", () => {
  const prev = mergeSettings({});
  const on = sanitizeSettings({ ...prev, enabled: true, testMode: true, testPhones: ["06 12345678"] }, prev, R.normalizePhone);
  assert.ok(on.activeSince);
  assert.deepEqual(on.testPhones, ["31612345678"]);
  const live = sanitizeSettings({ ...on, testMode: false, activeSince: "1999-01-01T00:00:00Z" }, { ...on, activeSince: "2000-01-01T00:00:00Z" }, R.normalizePhone);
  assert.notEqual(live.activeSince, "2000-01-01T00:00:00Z");
  assert.notEqual(live.activeSince, "1999-01-01T00:00:00Z");
  assert.throws(() => sanitizeSettings({ ...prev, discount: { code: "20 %" } }, prev, R.normalizePhone));
  assert.throws(() => sanitizeSettings({ ...prev, testPhones: ["123"] }, prev, R.normalizePhone));
});

test("er ging geen enkele call naar iets anders dan de nagebootste adressen", () => {
  // De nep-fetch gooit een fout bij elke onbekende URL; hier nog eens expliciet.
  const allowed = [
    "https://test-shop.myshopify.com/admin/oauth/access_token",
    "https://test-shop.myshopify.com/admin/api/2026-10/graphql.json",
    "https://graph.facebook.com/v26.0/1234567890/messages",
  ];
  for (const u of world.calls) assert.ok(allowed.includes(u), u);
});

// ---------- Tests bij de bevindingen van Astra (review 23 okt) ----------

test("korting wordt vóór ELK bericht vers in Shopify gecontroleerd (geen cache)", async () => {
  resetWorld();
  checkout({ phone: "06 11111111", customerId: "gid://shopify/Customer/1" });
  checkout({ phone: "06 22222222", customerId: "gid://shopify/Customer/2" });
  await R.runRecovery();
  assert.equal(world.sends.length, 2);
  assert.equal(world.queries.filter((q) => q === "DiscountByCode").length, 2);
});

test("code verloopt tussen twee berichten in dezelfde run → tweede bericht zonder korting", async () => {
  resetWorld();
  checkout({ phone: "06 11111111", customerId: "gid://shopify/Customer/1" });
  checkout({ phone: "06 22222222", customerId: "gid://shopify/Customer/2" });
  const realFetch = global.fetch;
  let n = 0;
  global.fetch = async (url, init) => {
    if (String(url).includes("graphql") && JSON.parse(init.body).query.includes("codeDiscountNodeByCode") && ++n === 2) {
      world.discount = discountNode({ status: "EXPIRED" });
    }
    return realFetch(url, init);
  };
  try {
    await R.runRecovery();
  } finally {
    global.fetch = realFetch;
  }
  assert.deepEqual(world.sends.map((x) => x.template.name), ["drivemax_winkelwagen_korting", "drivemax_winkelwagen"]);
});

test("zonder META_APP_SECRET wordt er niet verstuurd (anders kan niemand zich afmelden)", async () => {
  resetWorld();
  checkout();
  const keep = process.env.META_APP_SECRET;
  delete process.env.META_APP_SECRET;
  try {
    const r = await R.runRecovery();
    assert.match(r.error, /META_APP_SECRET/);
    assert.equal(world.sends.length, 0);
  } finally {
    process.env.META_APP_SECRET = keep;
  }
});

test("afmelding die binnenkomt vlak vóór versturen wordt alsnog gerespecteerd", async () => {
  const db = resetWorld();
  checkout({ phone: "06 12345678" });
  db.st.onClaim = async () => db.addOptOut("31612345678", "x", "knop");
  const r = await R.runRecovery();
  assert.equal(world.sends.length, 0);
  assert.equal(r.skipped.optOut, 1);
  assert.equal(db.st.rows.length, 0); // claim teruggedraaid
});

test("hoofdschakelaar uit tijdens een run → er gaat daarna niets meer uit", async () => {
  const db = resetWorld();
  checkout({ phone: "06 11111111", customerId: "gid://shopify/Customer/1" });
  checkout({ phone: "06 22222222", customerId: "gid://shopify/Customer/2" });
  checkout({ phone: "06 33333333", customerId: "gid://shopify/Customer/3" });
  // lees 1 = begin run, lees 2 = laatste check bericht 1, lees 3 = laatste check bericht 2 → dan uit
  db.st.onSettingsRead = (n, cur) => (n >= 3 ? { ...cur, enabled: false } : cur);
  const r = await R.runRecovery();
  assert.equal(world.sends.length, 1);
  assert.equal(r.skipped.stopped, 1);
  assert.equal(db.st.rows.filter((x) => x.status === "pending").length, 0);
});

for (const [label, change] of [
  ["testmodus aan", (cur) => ({ ...cur, testMode: true, testPhones: ["31699999999"] })],
  ["opt-in verplicht gemaakt", (cur) => ({ ...cur, requireOptIn: true })],
  ["startmoment vernieuwd", (cur) => ({ ...cur, activeSince: new Date().toISOString() })],
  ["keuze 'geen bericht' bij niet-werkende code", (cur) => ({ ...cur, discount: { ...cur.discount, whenInactive: "skip" } })],
  ["minimale geldigheid code aangepast", (cur) => ({ ...cur, discount: { ...cur.discount, minHoursLeft: 72 } })],
]) {
  test(`instelling verandert tijdens een run (${label}) → run stopt, niets verstuurd, claim weg`, async () => {
    const db = resetWorld();
    checkout({ phone: "06 11111111", customerId: "gid://shopify/Customer/1" });
    db.st.onSettingsRead = (n, cur) => (n >= 2 ? change(cur) : cur);
    const r = await R.runRecovery();
    assert.equal(world.sends.length, 0);
    assert.equal(r.skipped.stopped, 1);
    assert.equal(db.st.rows.length, 0);
  });
}

test("ander land aanzetten kan niet via het dashboard; alleen via ALLOWED_COUNTRIES", async () => {
  const prev = mergeSettings({});
  const saved = sanitizeSettings({ ...prev, countries: { ...prev.countries, DE: true } }, prev, R.normalizePhone);
  assert.equal(saved.countries.DE, false);

  resetWorld({ countries: { NL: true, BE: true, DE: true } }); // ook als het toch in de database staat
  checkout({ country: "DE", phone: "+49 151 23456789" });
  let r = await R.runRecovery();
  assert.equal(world.sends.length, 0);
  assert.equal(r.skipped.country, 1);

  process.env.ALLOWED_COUNTRIES = "NL,BE,DE";
  try {
    resetWorld({ countries: { NL: true, BE: true, DE: true } });
    checkout({ country: "DE", phone: "+49 151 23456789" });
    r = await R.runRecovery();
    assert.equal(world.sends[0].template.language.code, "de");
  } finally {
    delete process.env.ALLOWED_COUNTRIES;
  }
});

test("alleen met opt-in: alleen naar precies het nummer met toestemming", async () => {
  resetWorld({ requireOptIn: true });
  // toestemming hoort bij een vast nummer; mobiel nummer in het adres heeft geen toestemming
  checkout({ defaultPhone: "+31201234567", consent: "SUBSCRIBED", phone: "06 11111111", customerId: "gid://shopify/Customer/1" });
  // geen toestemming
  checkout({ defaultPhone: "+31622222222", consent: "NOT_SUBSCRIBED", phone: "06 22222222", customerId: "gid://shopify/Customer/2" });
  // wel toestemming op het mobiele nummer zelf; adres heeft een ander nummer
  checkout({ defaultPhone: "+31633333333", consent: "SUBSCRIBED", phone: "06 44444444", customerId: "gid://shopify/Customer/3" });
  const r = await R.runRecovery();
  assert.deepEqual(world.sends.map((x) => x.to), ["31633333333"]);
  assert.equal(r.skipped.noConsent, 1);
  assert.equal(r.skipped.phone, 1);
});

test("herinnering 2 nooit vlak na herinnering 1", async () => {
  const db = resetWorld({ reminder2: { enabled: true, delayMinutes: 60 } });
  const c = checkout({ createdMin: 70, min: 70 });
  db.st.rows.push({ checkoutId: c.id, reminder: 1, status: "sent", at: Date.now() - 5 * 60000 });
  const r = await R.runRecovery();
  assert.equal(world.sends.length, 0);
  assert.equal(r.skipped.tooSoon, 1);
});

test("draait er al een run in een andere kopie van de app → deze doet niets", async () => {
  const db = resetWorld();
  checkout();
  db.st.locked = true;
  const r = await R.runRecovery();
  assert.match(r.error, /Andere run/);
  assert.equal(world.sends.length, 0);
});

test("webhook: pas 200 als de afmelding is opgeslagen; fout bij opslaan = 500 (Meta probeert opnieuw)", async () => {
  const db = resetWorld();
  const secret = "test-app-secret";
  const body = { entry: [{ changes: [{ value: { messages: [{ from: "31612345678", type: "text", text: { body: "stop" } }] } }] }] };
  const raw = Buffer.from(JSON.stringify(body));
  const sig = "sha256=" + crypto.createHmac("sha256", secret).update(raw).digest("hex");
  assert.equal(await R.webhookStatus(raw, sig, body, ""), 503);
  assert.equal(await R.webhookStatus(raw, "sha256=fout", body, secret), 401);
  assert.equal(db.st.optOuts.size, 0);
  const keep = db.addOptOut;
  db.addOptOut = async () => { throw new Error("database weg"); };
  assert.equal(await R.webhookStatus(raw, sig, body, secret), 500);
  db.addOptOut = keep;
  assert.equal(await R.webhookStatus(raw, sig, body, secret), 200);
  assert.ok(db.st.optOuts.has("31612345678"));
});

// ---------- Tests bij de eindreview van Astra (24 okt) ----------

for (const mode of ["netwerk", "timeout", "500", "geen-id"]) {
  test(`onduidelijk verzendresultaat (${mode}) → telt als verstuurd: afkoelperiode geldt, checkout nooit opnieuw`, async () => {
    const db = resetWorld();
    checkout({ phone: "06 12345678", customerId: "gid://shopify/Customer/1" });
    world.metaUnclear = mode;
    let r = await R.runRecovery();
    assert.equal(r.unknown, 1);
    assert.equal(r.failed, 0);
    assert.equal(r.sent, 0);
    assert.equal(db.st.rows[0].status, "unknown");
    assert.equal(world.unclearSends, 1);

    // Meta werkt weer: dezelfde checkout krijgt géén tweede poging.
    world.metaUnclear = null;
    r = await R.runRecovery();
    assert.equal(world.unclearSends + world.sends.length, 1);

    // Nieuwe checkout van hetzelfde nummer binnen 24 uur: afkoelperiode, niets versturen.
    checkout({ phone: "+31 6 1234 5678", customerId: "gid://shopify/Customer/2" });
    r = await R.runRecovery();
    assert.equal(r.skipped.cooldown, 1);
    assert.equal(world.sends.length, 0);

    // Een ander nummer gaat gewoon door.
    checkout({ phone: "06 87654321", customerId: "gid://shopify/Customer/3" });
    r = await R.runRecovery();
    assert.deepEqual(world.sends.map((x) => x.to), ["31687654321"]);
  });
}

test("alleen een duidelijke afwijzing (4xx met concrete foutcode) telt als 'mislukt'; 4xx zonder foutcode = onduidelijk", async () => {
  let db = resetWorld();
  world.metaError = { code: 132001, message: "Template does not exist" };
  checkout({ phone: "06 12345678" });
  let r = await R.runRecovery();
  assert.equal(r.failed, 1);
  assert.equal(r.unknown, 0);
  assert.equal(db.st.rows[0].status, "failed");

  db = resetWorld();
  world.metaError = { message: "Bad request" }; // geen code: niet zeker dat er niets aankwam
  checkout({ phone: "06 12345678" });
  r = await R.runRecovery();
  assert.equal(r.unknown, 1);
  assert.equal(db.st.rows[0].status, "unknown");
});

test("afmelden met gewone zinnen (NL/EN) telt; een gewone vraag niet", async () => {
  const db = resetWorld();
  const stopZinnen = [
    "Ik wil geen berichten meer",
    "Stop alsjeblieft",
    "STOP!!!",
    "Hoe kan ik me afmelden?",
    "Stuur me niet meer",
    "Geen WhatsApp meer aub 🙏",
    "Ik wil dit niet meer ontvangen",
    "Please unsubscribe me",
    "Don't message me again",
    "no more messages",
    "Ik wens geen berichten te ontvangen",
    "Ik wens niet benaderd te worden",
    "Graag geen contact meer",
    "I do not wish to receive messages",
  ];
  const vragen = [
    "wanneer wordt het geleverd?", "Past de lader in het stopcontact?", "De link werkt niet meer", "Ik heb geen bericht ontvangen",
    "Ik krijg geen contact met de klantenservice",
  ];
  const messages = [
    ...stopZinnen.map((body, i) => ({ from: `3161000000${i}`, type: "text", text: { body } })),
    ...vragen.map((body, i) => ({ from: `3162000000${i}`, type: "text", text: { body } })),
  ];
  const res = await R.handleWebhook({ entry: [{ changes: [{ value: { messages } }] }] });
  assert.equal(res.optOuts, stopZinnen.length);
  for (let i = 0; i < stopZinnen.length; i++) assert.equal(db.st.optOuts.get(`3161000000${i}`), "tekst", stopZinnen[i]);
  for (let i = 0; i < vragen.length; i++) assert.ok(!db.st.optOuts.has(`3162000000${i}`), vragen[i]);

  // Afgemeld via een zin → volgende checkout krijgt niets; wie een vraag stelde wel.
  checkout({ phone: "06 10000000", customerId: "gid://shopify/Customer/1" });
  checkout({ phone: "06 20000000", customerId: "gid://shopify/Customer/2" });
  const r = await R.runRecovery();
  assert.equal(r.skipped.optOut, 1);
  assert.deepEqual(world.sends.map((x) => x.to), ["31620000000"]);
});

test("afmeldknop met andere knoptekst, keuze uit een lijst en bijschrift bij een foto tellen ook", async () => {
  const db = resetWorld();
  await R.handleWebhook({ entry: [{ changes: [{ value: { messages: [
    { from: "31611111111", type: "interactive", interactive: { type: "button_reply", button_reply: { id: R.OPT_OUT_PAYLOAD, title: "Nee dank je" } } },
    { from: "31622222222", type: "image", image: { caption: "stop met deze berichten" } },
    { from: "31633333333", type: "interactive", interactive: { type: "list_reply", list_reply: { id: "x", title: "Afmelden" } } },
  ] } }] }] });
  assert.deepEqual([...db.st.optOuts.keys()].sort(), ["31611111111", "31622222222", "31633333333"]);
});

test("er ging geen enkele call naar iets anders dan de nagebootste adressen (ook na de extra tests)", () => {
  const allowed = [
    "https://test-shop.myshopify.com/admin/oauth/access_token",
    "https://test-shop.myshopify.com/admin/api/2026-10/graphql.json",
    "https://graph.facebook.com/v26.0/1234567890/messages",
  ];
  for (const u of world.calls) assert.ok(allowed.includes(u), u);
});

// ---------- setup-meta (nummer registreren, templates) ----------
{
  const { registerNumber, ensureTemplates, TEMPLATES } = require("./setup-meta");
  const fakeFetch = (routes, calls) => async (url, opts = {}) => {
    calls.push({ url, method: opts.method || "GET", body: opts.body ? JSON.parse(opts.body) : null });
    const key = Object.keys(routes).find((k) => url.includes(k) && (routes[k].method || "GET") === (opts.method || "GET"));
    const r = key ? routes[key] : { status: 404, json: { error: "x" } };
    return { ok: (r.status || 200) < 400, status: r.status || 200, text: async () => JSON.stringify(r.json || {}) };
  };
  const quiet = () => {};

  test("setup-meta: registreren overgeslagen zonder pincode", async () => {
    const calls = [];
    const r = await registerNumber({ META_TOKEN: "t", META_PHONE_ID: "1" }, fakeFetch({}, calls), quiet);
    assert.equal(r.skipped, "geen META_REGISTER_PIN");
    assert.equal(calls.length, 0);
  });

  test("setup-meta: al verbonden nummer niet opnieuw registreren", async () => {
    const calls = [];
    const r = await registerNumber(
      { META_TOKEN: "t", META_PHONE_ID: "1", META_REGISTER_PIN: "123456" },
      fakeFetch({ "1?fields=": { json: { platform_type: "CLOUD_API", status: "CONNECTED" } } }, calls),
      quiet
    );
    assert.equal(r.skipped, "al verbonden");
    assert.ok(!calls.some((c) => c.url.includes("/register")));
  });

  test("setup-meta: nieuw nummer wordt geregistreerd met pincode", async () => {
    const calls = [];
    const r = await registerNumber(
      { META_TOKEN: "t", META_PHONE_ID: "1", META_REGISTER_PIN: "123456" },
      fakeFetch({ "1?fields=": { json: { platform_type: "NOT_APPLICABLE", status: "PENDING" } }, "1/register": { method: "POST", json: { success: true } } }, calls),
      quiet
    );
    assert.equal(r.ok, true);
    const reg = calls.find((c) => c.url.includes("/register"));
    assert.deepEqual(reg.body, { messaging_product: "whatsapp", pin: "123456" });
  });

  test("setup-meta: alleen ontbrekende templates worden ingediend", async () => {
    const calls = [];
    const routes = {
      "message_templates?name=drivemax_winkelwagen_korting": { json: { data: [{ name: "drivemax_winkelwagen_korting", language: "nl", status: "APPROVED" }] } },
      "message_templates?name=drivemax_winkelwagen&": { json: { data: [] } },
      "/message_templates": { method: "POST", json: { id: "9", status: "PENDING" } },
    };
    const r = await ensureTemplates({ META_TOKEN: "t", META_WABA_ID: "w" }, fakeFetch(routes, calls), quiet);
    assert.deepEqual(r.existing, ["drivemax_winkelwagen_korting"]);
    assert.deepEqual(r.created, ["drivemax_winkelwagen"]);
    const posts = calls.filter((c) => c.method === "POST");
    assert.equal(posts.length, 1);
    assert.equal(posts[0].body.name, "drivemax_winkelwagen");
    assert.equal(TEMPLATES.length, 2);
  });
}

{
  const { registerNumber, ensureTemplates, scrub } = require("./setup-meta");
  test("setup-meta: geen registratie als de status onbekend is", async () => {
    const calls = [];
    const fetchFn = async (url, opts = {}) => {
      calls.push({ url, method: opts.method || "GET" });
      return { ok: false, status: 500, text: async () => "boom" };
    };
    const r = await registerNumber({ META_TOKEN: "t", META_PHONE_ID: "1", META_REGISTER_PIN: "123456" }, fetchFn, () => {});
    assert.equal(r.skipped, "status onbekend");
    assert.ok(!calls.some((c) => c.url.includes("/register")));
  });

  test("setup-meta: geen token of pin in de log, ook als Meta ze terugstuurt", async () => {
    const lines = [];
    const env = { META_TOKEN: "geheim-token-123", META_PHONE_ID: "1", META_REGISTER_PIN: "654321", META_WABA_ID: "w" };
    const fetchFn = async (url) => {
      if (url.includes("?fields=")) return { ok: true, status: 200, text: async () => JSON.stringify({ status: "PENDING" }) };
      return { ok: false, status: 400, text: async () => JSON.stringify({ error: { code: 100, message: "token geheim-token-123 pin 654321" } }) };
    };
    await registerNumber(env, fetchFn, (l) => lines.push(l));
    await ensureTemplates(env, fetchFn, (l) => lines.push(l));
    const all = lines.join("\n");
    assert.ok(!all.includes("geheim-token-123") && !all.includes("654321"), all);
    assert.equal(scrub("x geheim-token-123 y 654321", env), "x *** y ***");
  });
}

{
  const { registerNumber } = require("./setup-meta");
  for (const [naam, body] of [["lege json", {}], ["CONNECTED zonder platform", { status: "CONNECTED" }]]) {
    test(`setup-meta: geen registratie bij ${naam}`, async () => {
      const calls = [];
      const fetchFn = async (url, opts = {}) => {
        calls.push({ url, method: opts.method || "GET" });
        return { ok: true, status: 200, text: async () => JSON.stringify(body) };
      };
      await registerNumber({ META_TOKEN: "t", META_PHONE_ID: "1", META_REGISTER_PIN: "123456" }, fetchFn, () => {});
      assert.ok(!calls.some((c) => c.url.includes("/register")));
    });
  }
}
