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
delete process.env.TEMPLATE_KORTING_V2;
delete process.env.TEMPLATE_ZONDER_V2;
delete process.env.TEMPLATE_KORTING_V3;
delete process.env.TEMPLATE_ZONDER_V3;
delete process.env.META_APP_ID;
delete process.env.SHOP_LINK_BASE;
delete process.env.META_WABA_ID;
// Mail-seintje standaard uit in de tests (geen SMTP); tests die mail nodig hebben zetten nep-waarden.
for (const k of ["SMTP_HOST", "SMTP_PORT", "SMTP_USER", "SMTP_PASS", "SMTP_FROM", "NOTIFY_EMAIL"]) delete process.env[k];

const { DEFAULT_SETTINGS, mergeSettings, sanitizeSettings } = require("./settings");
const R = require("./recovery");
const N = require("./notify");
const I = require("./inbox");

// ---------- Nep-database ----------

// Zelfde als in db.js: deze statussen tellen als "misschien aangekomen".
const MAYBE_DELIVERED = ["sent", "pending", "unknown"];

// Mislukte v3-regel met een mediafout (131052/131053) = één herkansing zonder foto.
const photoRetryRow = (r, id, n, tpls) => r.checkoutId === id && r.reminder === n && r.status === "failed"
  && tpls.includes(r.template) && ["131052", "131053"].includes(String(r.error || "").split(":")[0]);

function memDb(settings) {
  const st = { settings: mergeSettings(settings), rows: [], links: [], optOuts: new Map(), settingsReads: 0, locked: false, inbound: [], replies: [], tests: [] };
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
    async markFailedByWaId(wa, error) {
      const r = st.rows.find((x) => x.wa === wa); if (r) Object.assign(r, { status: "failed", error });
      const a = st.replies.find((x) => x.wa_message_id === wa); if (a) Object.assign(a, { status: "failed", error });
      const t = st.tests.find((x) => x.waMessageId === wa); if (t) Object.assign(t, { status: "failed", error });
    },
    // Testberichten ("Stuur test"): eigen lijst, zoals de eigen tabel test_messages in db.js (limiet per uur).
    async testUsage() {
      const recent = st.tests.filter((t) => t.at > Date.now() - 3600000);
      return { used: recent.length, resetAt: recent.length ? new Date(Math.min(...recent.map((t) => t.at)) + 3600000).toISOString() : null };
    },
    async claimTestSend(m, limit) {
      const usage = await this.testUsage();
      if (usage.used >= limit) return { limited: true, ...usage };
      const t = { id: st.tests.length + 1, ...m, linkCode: "tst" + String(st.tests.length + 1).padStart(6, "0"), status: "pending", at: Date.now() };
      st.tests.push(t);
      return { id: t.id, linkCode: t.linkCode, used: usage.used + 1 };
    },
    async isTestMessage(wa) { return st.tests.some((t) => t.waMessageId === wa); },
    async finishTestSend(id, { status, waMessageId = null, error = null, template = null }) {
      const t = st.tests.find((x) => x.id === id);
      Object.assign(t, { status, waMessageId, error }, template ? { template } : {});
    },
    // v3-terugval: zelfde regels als db.js (updateClaimTemplate, canRetryWithoutPhoto, reclaimWithoutPhoto).
    async updateClaimTemplate(id, n, template) { const r = st.rows.find((x) => x.checkoutId === id && x.reminder === n && x.status === "pending"); if (r) r.template = template; },
    async canRetryWithoutPhoto(id, n, tpls) { return st.rows.some((r) => photoRetryRow(r, id, n, tpls)); },
    async reclaimWithoutPhoto(id, n, tpls, m) {
      const r = st.rows.find((x) => photoRetryRow(x, id, n, tpls));
      if (!r) return false;
      Object.assign(r, { status: "pending", template: m.template, discountCode: m.discountCode, firstName: m.firstName, wa: null, at: Date.now(), error: "eerder met foto: " + r.error });
      return true;
    },
    async markRecovered(id, at, amount) { for (const r of st.rows) if (r.checkoutId === id && r.status === "sent") Object.assign(r, { recoveredAt: at, amount }); },
    async getOrCreateLink(id, n, url) {
      let l = st.links.find((x) => x.checkoutId === id && x.reminder === n);
      if (l) l.url = url;
      else st.links.push((l = { code: "code" + (st.links.length + 1), checkoutId: id, reminder: n, url }));
      return l.code;
    },
    async isOptedOut(phone) { return st.optOuts.has(phone); },
    async addOptOut(phone, masked, source) { if (!st.optOuts.has(phone)) st.optOuts.set(phone, source); },
    // Klantberichten: zelfde regels als db.js (uniek op wa_message_id, koppeling via context.id of laatste herinnering).
    async saveInbound(m) {
      if (st.failSaveInbound) throw new Error("database weg");
      if (st.inbound.some((x) => x.wa_message_id === m.waMessageId)) return { isNew: false };
      // Antwoord op een testbericht: "TEST", nooit een echte winkelwagen (zoals db.js).
      const testRow = m.contextId ? st.tests.find((t) => t.waMessageId === m.contextId) : null;
      let link = m.contextId ? st.rows.find((r) => r.wa === m.contextId) : null;
      if (!link) {
        link = st.rows
          .filter((r) => r.phoneHash === m.phoneHash && MAYBE_DELIVERED.includes(r.status) && r.at <= new Date(m.receivedAt).getTime() + 60000)
          .sort((a, b) => b.at - a.at)[0];
      }
      const row = {
        id: st.inbound.length + 1, wa_message_id: m.waMessageId, phone: m.phone, phone_masked: m.phoneMasked,
        profile_name: m.profileName, type: m.type, text: m.text, is_opt_out: m.isOptOut, received_at: m.receivedAt,
        read_at: m.readAt, replied_at: null, checkout_name: testRow ? "TEST" : link?.checkoutName || null,
        product: testRow ? testRow.product : link?.product || null,
      };
      st.inbound.push(row);
      return { isNew: true, id: row.id, checkoutName: row.checkout_name, product: row.product };
    },
    async lastInboundAt(phone, excluded = []) {
      const t = st.inbound.filter((x) => x.phone === phone && !excluded.includes(x.type)).map((x) => new Date(x.received_at).getTime());
      return t.length ? Math.max(...t) : null;
    },
    async claimReply(m) {
      if (st.replies.some((r) => r.client_id === m.clientId)) return null;
      const r = { id: st.replies.length + 1, client_id: m.clientId, phone: m.phone, text: m.text, status: "pending", created_at: new Date().toISOString() };
      st.replies.push(r);
      return r.id;
    },
    async finishReply(id, { status, waMessageId = null, error = null }) { Object.assign(st.replies.find((r) => r.id === id), { status, wa_message_id: waMessageId, error }); },
    async maxInboundId(phone) { return st.inbound.filter((x) => x.phone === phone).reduce((m, x) => Math.max(m, x.id), 0); },
    async markInboundReplied(phone, upToId) {
      if (st.failMarkReplied) throw new Error("database weg na versturen");
      for (const x of st.inbound) if (x.phone === phone && !x.replied_at && x.id <= upToId) { x.replied_at = new Date().toISOString(); x.read_at = x.read_at || x.replied_at; }
    },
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
    mails: [],
    photoQueries: [],
    attempts: [],
  };
  const db = memDb({ enabled: true, testMode: false, activeSince: iso(2 * DAY), ...settings });
  // Standaard een nep-mailer die alleen onthoudt wat er gemaild zou worden.
  R._setTestHooks({ db, sleep: async () => {}, notify: { notifyInbound: async (m) => { world.mails.push(m); return { sent: true }; } } });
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
    // "Stuur test": lijst met actieve producten en één product (vers vóór het versturen).
    if (query.includes("products(")) {
      return json({ data: { products: { pageInfo: { hasNextPage: false, endCursor: null }, nodes: (world.products || []).filter((p) => p.status === "ACTIVE") } } });
    }
    if (query.includes("product(id:")) return json({ data: { product: (world.products || []).find((p) => p.id === variables.id) || null } });
    if (query.includes("node(id:")) {
      // Productfoto (v3): regels van één checkout. Met productgegevens alleen als read_products er is.
      const withProduct = query.includes("product {");
      world.photoQueries.push(withProduct ? "met product" : "zonder product");
      if (world.photoError) return json({ errors: [{ message: "Throttled" }] });
      if (withProduct && world.productDenied) {
        return json({ errors: [{ message: "Access denied for product field. Required access: `read_products` access scope.", extensions: { code: "ACCESS_DENIED" } }], data: { node: null } });
      }
      const c = world.checkouts.find((x) => x.id === variables.id);
      const nodes = (c?._lines || []).map(({ product, ...rest }) => (withProduct ? { ...rest, product } : rest));
      return json({ data: { node: { lineItems: { nodes } } } });
    }
    throw new Error("Onbekende Shopify-query in test");
  }
  if (url.startsWith("https://graph.facebook.com/v26.0/waba-test/message_templates?name=")) {
    const name = decodeURIComponent(url.split("name=")[1].split("&")[0]);
    if (world.templateLookupError) return json({ error: { code: 1, message: "x" } }, 500);
    const st = (world.templateStatus || {})[name];
    return json({ data: st ? [{ name, language: "nl", status: st }] : [] });
  }
  if (url === "https://graph.facebook.com/v26.0/1234567890/messages") {
    const body = JSON.parse(init.body);
    if (world.metaUnclear === "netwerk") { world.unclearSends++; throw new TypeError("fetch failed (socket hang up)"); }
    if (world.metaUnclear === "timeout") { world.unclearSends++; throw new DOMException("The operation was aborted due to timeout", "TimeoutError"); }
    if (world.metaUnclear === "500") { world.unclearSends++; return json({ error: { code: 131000, message: "Something went wrong" } }, 500); }
    if (world.metaUnclear === "geen-id") { world.unclearSends++; return json({ messaging_product: "whatsapp" }); }
    if (world.metaError) return json({ error: world.metaError }, 400);
    world.attempts.push(body.template?.name || body.type);
    if (world.onAttempt) await world.onAttempt(body);
    if (world.metaErrorFor?.[body.template?.name]) return json({ error: world.metaErrorFor[body.template.name] }, 400);
    if (world.metaUnclearFor && world.metaUnclearFor === body.template?.name) { world.unclearSends++; throw new TypeError("fetch failed (socket hang up)"); }
    if (body.type === "text" && world.textError) return json({ error: world.textError }, 400);
    if (body.type === "text" && world.onText) await world.onText();
    world.sends.push(body);
    return json({ messages: [{ id: "wamid.TEST" + world.sends.length }] });
  }
  throw new Error(`Onverwachte netwerkcall in test: ${url}`);
};

// Eén winkelwagenregel zoals Shopify hem geeft (met product = featured image en dmx-metafields).
const cdn = (f) => `https://cdn.shopify.com/s/files/1/0942/5787/3235/files/${f}?v=1794320861`;
function line(title, amount, o = {}) {
  const slug = title.split(/\s/)[0].toLowerCase().replace(/[^a-z0-9]/g, "");
  return {
    title,
    originalTotalPriceSet: { shopMoney: { amount: String(o.orig ?? amount) } },
    discountedTotalPriceSet: { shopMoney: { amount: String(amount) } },
    image: o.noImage ? null : { url: o.lineImage || cdn(`${slug}-variant.jpg`) },
    product: o.noProduct ? null : {
      title,
      tags: o.tags || [],
      korteNaam: o.kort ? { value: o.kort } : null,
      dmxTitel: o.titel ? { value: o.titel } : null,
      featuredMedia: o.noImage ? null : { image: { url: o.featured || cdn(`${slug}-hoofdfoto.jpg`) } },
    },
  };
}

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
    // Regels zoals de losse productfoto-query (v3) ze teruggeeft.
    _lines: o.lines || [line("DiagMax – OBD2 scanner voor auto diagnose en foutcode uitlezen", 49.95, { kort: "DiagMax" })],
  };
  world.checkouts.push(c);
  return c;
}

const bodyParams = (send) => send.template.components.find((c) => c.type === "body").parameters.map((p) => p.text);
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
  assert.equal(u.origin + u.pathname, "https://drivemax.nl/88/checkouts/ac/tok" + c.id.split("/").pop() + "/recover");
  assert.equal(u.searchParams.get("key"), "abc");
  assert.equal(u.searchParams.get("discount"), "20");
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

// ---------- Berichten van klanten (21 nov): opslaan, antwoorden binnen 24 uur, mail-seintje ----------

const secs = (msAgo) => String(Math.floor((Date.now() - msAgo) / 1000));
const HOUR = 3600000;
const inMsg = (o = {}) => ({
  id: o.id || "wamid.IN" + Math.random().toString(36).slice(2, 10),
  from: o.from || "31612345678",
  timestamp: o.timestamp || secs(o.agoMs ?? 60000),
  type: o.type || "text",
  ...(o.type && o.type !== "text" ? {} : { text: { body: o.body ?? "Is er ook een zwarte?" } }),
  ...(o.extra || {}),
});
const hook = (messages, contacts) => ({ entry: [{ changes: [{ value: { messaging_product: "whatsapp", contacts, messages } }] }] });
const signed = (body, secret = "test-app-secret") => {
  const raw = Buffer.from(JSON.stringify(body));
  return { raw, sig: "sha256=" + crypto.createHmac("sha256", secret).update(raw).digest("hex") };
};

// Alles wat de app logt opvangen, om te controleren dat er geen volledig nummer in staat.
async function captureLogs(fn) {
  const lines = [];
  const keep = { log: console.log, error: console.error };
  console.log = (...a) => lines.push(a.join(" "));
  console.error = (...a) => lines.push(a.join(" "));
  try { await fn(); } finally { Object.assign(console, keep); }
  return lines.join("\n");
}

test("klantbericht wordt opgeslagen (naam, tekst, koppeling aan de herinnering); dubbele webhook = één regel en één mail", async () => {
  const db = resetWorld();
  checkout({ phone: "06 12345678" });
  await R.runRecovery();
  assert.equal(world.sends.length, 1); // herinnering → wamid.TEST1
  const body = hook(
    [inMsg({ id: "wamid.IN1", body: "Is er ook een zwarte?", extra: { context: { from: "31600000000", id: "wamid.TEST1" } } })],
    [{ wa_id: "31612345678", profile: { name: "Jan Jansen" } }]
  );
  const { raw, sig } = signed(body);
  let logs = await captureLogs(async () => {
    assert.equal(await R.webhookStatus(raw, sig, body, "test-app-secret"), 200);
  });
  assert.equal(db.st.inbound.length, 1);
  const m = db.st.inbound[0];
  assert.equal(m.phone, "31612345678");
  assert.equal(m.profile_name, "Jan Jansen");
  assert.equal(m.text, "Is er ook een zwarte?");
  assert.equal(m.type, "text");
  assert.equal(m.read_at, null);
  assert.equal(m.is_opt_out, false);
  assert.equal(m.checkout_name, db.st.rows[0].checkoutName);
  assert.equal(m.product, "DiagMax");
  await new Promise((r) => setImmediate(r));
  assert.equal(world.mails.length, 1);
  assert.equal(world.mails[0].checkoutName, db.st.rows[0].checkoutName);
  assert.ok(!logs.includes("31612345678"), "volledig nummer in de log");

  // Meta stuurt hetzelfde bericht nog een keer: 200, maar geen tweede regel en geen tweede mail.
  logs += await captureLogs(async () => {
    assert.equal(await R.webhookStatus(raw, sig, body, "test-app-secret"), 200);
  });
  await new Promise((r) => setImmediate(r));
  assert.equal(db.st.inbound.length, 1);
  assert.equal(world.mails.length, 1);
  assert.ok(!logs.includes("31612345678"), "volledig nummer in de log");
  // Geen opt-out door een gewone vraag.
  assert.equal(db.st.optOuts.size, 0);
});

test("berichten zonder tekst krijgen een leesbaar label; zonder id van Meta toch geen dubbele regel", async () => {
  const db = resetWorld();
  const msgs = [
    inMsg({ id: "a1", type: "image", extra: { image: { id: "m1", caption: "kapot aangekomen" } } }),
    inMsg({ id: "a2", type: "audio", extra: { audio: { id: "m2", voice: true } } }),
    inMsg({ id: "a3", type: "document", extra: { document: { id: "m3", filename: "factuur.pdf" } } }),
    inMsg({ id: "a4", type: "location", extra: { location: { latitude: 52, longitude: 6, name: "Goor" } } }),
    inMsg({ id: "a5", type: "sticker", extra: { sticker: { id: "m5" } } }),
    inMsg({ id: "a6", type: "reaction", extra: { reaction: { message_id: "wamid.X", emoji: "👍" } } }),
    inMsg({ id: "a7", type: "button", extra: { button: { text: "Naar mijn winkelwagen", payload: "x" } } }),
    inMsg({ id: "a8", body: "Hoi‮evil\u0007 daar" }),
  ];
  const res = await R.handleWebhook(hook(msgs));
  await Promise.all(res.mails);
  assert.deepEqual(db.st.inbound.map((x) => x.text), [
    "[foto] kapot aangekomen", "[spraakbericht]", "[document: factuur.pdf]", "[locatie: Goor]", "[sticker]", "[reactie 👍]",
    "Naar mijn winkelwagen", "Hoievil daar",
  ]);
  // Een duimpje is gelezen en geeft geen mail; de rest wel.
  assert.ok(db.st.inbound.find((x) => x.type === "reaction").read_at);
  assert.equal(world.mails.length, 7);

  const noId = { from: "31687654321", timestamp: secs(1000), type: "text", text: { body: "zonder id" } };
  await R.handleWebhook(hook([noId]));
  await R.handleWebhook(hook([noId]));
  assert.equal(db.st.inbound.filter((x) => x.phone === "31687654321").length, 1);
});

test("afmelding blijft werken: knop en 'stop' worden afgemeld, als afmelding opgeslagen, en geven geen mail", async () => {
  const db = resetWorld();
  const res = await R.handleWebhook(hook([
    inMsg({ id: "o1", from: "31611111111", type: "button", extra: { button: { payload: R.OPT_OUT_PAYLOAD, text: "Geen berichten meer" } } }),
    inMsg({ id: "o2", from: "31622222222", body: "Stop!" }),
  ]));
  await Promise.all(res.mails);
  assert.equal(res.optOuts, 2);
  assert.deepEqual([...db.st.optOuts.keys()].sort(), ["31611111111", "31622222222"]);
  assert.deepEqual(db.st.inbound.map((x) => x.is_opt_out), [true, true]);
  assert.ok(db.st.inbound[0].read_at, "knop-afmelding hoeft niet gelezen te worden");
  assert.equal(db.st.inbound[1].read_at, null, "getypte afmelding blijft ongelezen (kan een vraag bevatten)");
  assert.equal(world.mails.length, 0);
  checkout({ phone: "06 11111111", customerId: "gid://shopify/Customer/1" });
  checkout({ phone: "06 22222222", customerId: "gid://shopify/Customer/2" });
  const r = await R.runRecovery();
  assert.equal(r.skipped.optOut, 2);
  assert.equal(world.sends.length, 0);
});

test("opslaan mislukt → 500 (Meta stuurt opnieuw), afmelding staat er dan al wel", async () => {
  const db = resetWorld();
  const body = hook([inMsg({ id: "f1", body: "stop" })]);
  const { raw, sig } = signed(body);
  db.st.failSaveInbound = true;
  assert.equal(await R.webhookStatus(raw, sig, body, "test-app-secret"), 500);
  assert.ok(db.st.optOuts.has("31612345678"));
  db.st.failSaveInbound = false;
  assert.equal(await R.webhookStatus(raw, sig, body, "test-app-secret"), 200);
  assert.equal(db.st.inbound.length, 1);
});

test("24-uursregel: binnen 24 uur een gewoon tekstbericht (ook in testmodus en met versturen uit); daarna niet", async () => {
  const db = resetWorld({ enabled: false, testMode: true, testPhones: [] });
  await R.handleWebhook(hook([inMsg({ id: "w1", from: "31612345678", agoMs: 23 * HOUR, body: "Wanneer leveren jullie?" })]));
  let r = await R.replyToCustomer({ phone: "+31 6 12345678", text: "  Morgen al!  ", clientId: "client-0001" });
  assert.equal(r.status, 200);
  assert.equal(world.sends.length, 1);
  assert.deepEqual(world.sends[0], { messaging_product: "whatsapp", recipient_type: "individual", to: "31612345678", type: "text", text: { preview_url: false, body: "Morgen al!" } });
  assert.equal(db.st.replies[0].status, "sent");
  assert.ok(db.st.inbound[0].replied_at);
  assert.ok(db.st.inbound[0].read_at);

  // Zelfde clientId nog een keer (dubbelklik): niet nog eens versturen.
  r = await R.replyToCustomer({ phone: "31612345678", text: "Morgen al!", clientId: "client-0001" });
  assert.equal(r.status, 409);
  assert.equal(r.duplicate, true);
  assert.equal(world.sends.length, 1);

  // Laatste bericht 25 uur geleden: geweigerd, en er gaat niets naar Meta.
  await R.handleWebhook(hook([inMsg({ id: "w2", from: "31655555555", agoMs: 25 * HOUR })]));
  r = await R.replyToCustomer({ phone: "31655555555", text: "Sorry voor de late reactie" });
  assert.equal(r.status, 409);
  assert.equal(r.windowClosed, true);
  assert.equal(r.error, "Meer dan 24 uur geleden: bel of mail de klant");
  // Alleen een duimpje binnen 24 uur opent het venster niet.
  await R.handleWebhook(hook([inMsg({ id: "w3", from: "31655555555", agoMs: HOUR, type: "reaction", extra: { reaction: { emoji: "👍" } } })]));
  r = await R.replyToCustomer({ phone: "31655555555", text: "Sorry voor de late reactie" });
  assert.equal(r.status, 409);
  // Nooit een bericht van dit nummer: geen antwoord mogelijk.
  r = await R.replyToCustomer({ phone: "31677777777", text: "Hallo" });
  assert.equal(r.status, 404);
  assert.equal(world.sends.length, 1);

  // Leeg of te lang: geweigerd.
  assert.equal((await R.replyToCustomer({ phone: "31612345678", text: "   " })).status, 400);
  assert.equal((await R.replyToCustomer({ phone: "31612345678", text: "x".repeat(4097) })).status, 400);
  assert.equal(world.sends.length, 1);

  // Het dashboard ziet hetzelfde: 23 uur = antwoorden kan, 25 uur = niet.
  const convs = I.groupConversations(
    [...db.st.inbound].reverse(), db.st.replies, new Set()
  );
  assert.equal(convs.find((c) => c.phone === "31612345678").canReply, true);
  assert.equal(convs.find((c) => c.phone === "31655555555").canReply, false);
  assert.equal(I.replyWindow(Date.now() - 24 * HOUR).open, false);
  assert.equal(I.replyWindow(Date.now() - 23.9 * HOUR).open, true);
});

test("antwoord: Meta zegt 'buiten 24 uur' (131047) → venster dicht; afgemeld nummer mag een antwoord op een eigen vraag", async () => {
  const db = resetWorld();
  await R.handleWebhook(hook([inMsg({ id: "x1", from: "31612345678", body: "Stop, maar waar blijft mijn pakket?" })]));
  assert.ok(db.st.optOuts.has("31612345678"));
  let r = await R.replyToCustomer({ phone: "31612345678", text: "Je pakket komt morgen." });
  assert.equal(r.status, 200, "keuze: een afgemeld nummer mag een antwoord op een eigen vraag");
  world.textError = { code: 131047, message: "Re-engagement message" };
  r = await R.replyToCustomer({ phone: "31612345678", text: "Nog iets" });
  assert.equal(r.status, 409);
  assert.equal(r.windowClosed, true);
  assert.equal(db.st.replies[1].status, "failed");
  // Meta meldt later via de webhook dat een antwoord mislukte → status mislukt.
  await R.handleWebhook({ entry: [{ changes: [{ value: { statuses: [{ id: db.st.replies[0].wa_message_id, status: "failed", recipient_id: "31612345678", errors: [{ code: 131026, title: "undeliverable" }] }] } }] }] });
  assert.equal(db.st.replies[0].status, "failed");
});

test("mail-seintje uit zonder SMTP-instellingen: geen mail, geen fout, dashboard ziet 'uit'", async () => {
  let made = 0;
  N._setTestHooks({ createTransport: () => { made++; return { sendMail: async () => {} }; } });
  const st = N.mailStatus();
  assert.equal(st.on, false);
  assert.deepEqual(st.missing, ["SMTP_HOST", "SMTP_USER", "SMTP_PASS"]);
  assert.equal(st.to, "info@drivemax.nl");

  const db = resetWorld();
  R._setTestHooks({ notify: N });
  const body = hook([inMsg({ id: "m1" })]);
  const { raw, sig } = signed(body);
  let res;
  const logs = await captureLogs(async () => {
    assert.equal(await R.webhookStatus(raw, sig, body, "test-app-secret"), 200);
    res = await R.handleWebhook(hook([inMsg({ id: "m2" })]));
    assert.deepEqual(await Promise.all(res.mails), [{ sent: false, reason: "uit" }]);
  });
  assert.equal(made, 0);
  assert.equal(db.st.inbound.length, 2);
  assert.match(logs, /geen mail-seintje \(uit: SMTP_HOST, SMTP_USER, SMTP_PASS\)/);
  assert.equal((await N.sendTestMail()).sent, false);
});

test("mail-seintje: juiste inhoud; een mislukte mail breekt de webhook niet (Meta krijgt 200, bericht staat erin)", async () => {
  Object.assign(process.env, { SMTP_HOST: "smtp.gmail.com", SMTP_PORT: "465", SMTP_USER: "info@drivemax.nl", SMTP_PASS: "abcd efgh ijkl mnop" });
  try {
    const sent = [];
    let opts = null;
    N._setTestHooks({ createTransport: (o) => { opts = o; return { sendMail: async (m) => { sent.push(m); return { messageId: "x" }; } }; } });
    assert.equal(N.mailStatus().on, true);
    const db = resetWorld();
    R._setTestHooks({ notify: N });
    checkout({ phone: "06 12345678" });
    await R.runRecovery();
    let res;
    const logs = await captureLogs(async () => {
      res = await R.handleWebhook(hook([inMsg({ id: "s1", agoMs: 0, body: "Past dit op mijn auto?\nGroet" })], [{ wa_id: "31612345678", profile: { name: "Jan\nBcc: x@y.nl" } }]));
      await Promise.all(res.mails);
    });
    assert.equal(sent.length, 1);
    assert.equal(opts.auth.pass, "abcdefghijklmnop"); // spaties van Google eruit
    assert.equal(opts.secure, true);
    assert.equal(sent[0].to, "info@drivemax.nl");
    assert.equal(sent[0].subject, "WhatsApp van Jan Bcc: x@y.nl (5678)"); // geen regeleinde in het onderwerp
    assert.match(sent[0].text, /Past dit op mijn auto\?\nGroet/);
    assert.match(sent[0].text, /Nummer: \+31612345678/);
    assert.match(sent[0].text, new RegExp(`Winkelwagen: ${db.st.rows[0].checkoutName} · DiagMax`));
    assert.match(sent[0].text, /https:\/\/go\.example\.test/);
    assert.ok(!logs.includes("31612345678"), "volledig nummer in de log");
    assert.ok(!logs.includes("abcd"), "wachtwoord in de log");

    // Mailserver weigert (async fout) en mailer kapot (sync fout): webhook blijft 200, bericht opgeslagen.
    for (const broken of [
      () => ({ sendMail: async () => { throw Object.assign(new Error("Invalid login"), { code: "EAUTH" }); } }),
      () => { throw new Error("transport stuk"); },
    ]) {
      N._setTestHooks({ createTransport: broken });
      const id = "s" + Math.random().toString(36).slice(2, 8);
      const body = hook([inMsg({ id, from: "31699999999" })]);
      const { raw, sig } = signed(body);
      const before = db.st.inbound.length;
      const logs2 = await captureLogs(async () => {
        assert.equal(await R.webhookStatus(raw, sig, body, "test-app-secret"), 200);
        await new Promise((r) => setTimeout(r, 5));
      });
      assert.equal(db.st.inbound.length, before + 1);
      assert.match(logs2, /mail-seintje mislukt/);
      assert.ok(!logs2.includes("31699999999"), "volledig nummer in de log");
      assert.ok(!logs2.includes("abcdefgh"), "wachtwoord in de log");
    }
    // Ook als de mailmodule zelf een fout gooit (buiten notify om) blijft het 200.
    R._setTestHooks({ notify: { notifyInbound: () => { throw new Error("kapot"); } } });
    const body = hook([inMsg({ id: "s-last", from: "31688888888" })]);
    const { raw, sig } = signed(body);
    await captureLogs(async () => {
      assert.equal(await R.webhookStatus(raw, sig, body, "test-app-secret"), 200);
      await new Promise((r) => setTimeout(r, 5));
    });
    assert.ok(db.st.inbound.some((x) => x.wa_message_id === "s-last"));
  } finally {
    for (const k of ["SMTP_HOST", "SMTP_PORT", "SMTP_USER", "SMTP_PASS"]) delete process.env[k];
    N._setTestHooks({ createTransport: null });
  }
});

test("gesprekken: nieuwste eerst, ongelezen geteld, antwoorden in het gesprek, afgemeld zichtbaar", () => {
  const now = Date.now();
  const inbound = [
    { id: 3, phone: "31622222222", phone_masked: "3162•••222", profile_name: "Piet", type: "text", text: "nieuw", received_at: new Date(now - 60000).toISOString(), read_at: null },
    { id: 2, phone: "31611111111", phone_masked: "3161•••111", profile_name: "Jan", type: "text", text: "tweede", received_at: new Date(now - 2 * HOUR).toISOString(), read_at: null, checkout_name: "#12", product: "DiagMax" },
    { id: 1, phone: "31611111111", phone_masked: "3161•••111", profile_name: null, type: "text", text: "eerste", received_at: new Date(now - 3 * HOUR).toISOString(), read_at: new Date().toISOString() },
  ];
  const replies = [{ id: 1, phone: "31611111111", text: "antwoord", status: "sent", created_at: new Date(now - 2.5 * HOUR).toISOString() }];
  const c = I.groupConversations(inbound, replies, new Set(["31611111111"]), { now });
  assert.deepEqual(c.map((x) => x.phone), ["31622222222", "31611111111"]);
  const jan = c[1];
  assert.equal(jan.unread, 1);
  assert.equal(jan.profileName, "Jan");
  assert.equal(jan.checkoutName, "#12");
  assert.equal(jan.optedOut, true);
  assert.deepEqual(jan.items.map((x) => `${x.dir}:${x.text}`), ["in:eerste", "out:antwoord", "in:tweede"]);
  assert.equal(jan.canReply, true);
});

// ---------- Tests bij de review van Astra (21 nov) ----------

test("antwoord verstuurd maar database daarna stuk → toch 'ok' (niet opnieuw versturen); alleen zeker-niet-verstuurd is 'retryable'", async () => {
  const db = resetWorld();
  await R.handleWebhook(hook([inMsg({ id: "d1", from: "31612345678" })]));
  db.st.failMarkReplied = true;
  const logs = await captureLogs(async () => {
    const r = await R.replyToCustomer({ phone: "31612345678", text: "Komt goed", clientId: "client-db-1" });
    assert.equal(r.status, 200);
    assert.equal(r.ok, true);
  });
  assert.equal(world.sends.length, 1);
  assert.match(logs, /verstuurd, maar opslaan van de status mislukte/);
  assert.ok(!logs.includes("31612345678"));
  db.st.failMarkReplied = false;
  // Zelfde klik nog eens: wordt geweigerd als dubbel, niet opnieuw verstuurd.
  const again = await R.replyToCustomer({ phone: "31612345678", text: "Komt goed", clientId: "client-db-1" });
  assert.equal(again.duplicate, true);
  assert.notEqual(again.retryable, true);
  assert.equal(world.sends.length, 1);

  // Onduidelijk → niet retryable (dashboard houdt dezelfde sleutel); duidelijk geweigerd → wel.
  world.metaUnclear = "timeout";
  let r = await R.replyToCustomer({ phone: "31612345678", text: "x", clientId: "client-db-2" });
  assert.equal(r.unclear, true);
  assert.notEqual(r.retryable, true);
  world.metaUnclear = null;
  world.textError = { code: 131026, message: "Message undeliverable" };
  r = await R.replyToCustomer({ phone: "31612345678", text: "y", clientId: "client-db-3" });
  assert.equal(r.status, 502);
  assert.equal(r.retryable, true);
});

test("vraag die binnenkomt terwijl het antwoord onderweg is, blijft ongelezen en onbeantwoord", async () => {
  const db = resetWorld();
  await R.handleWebhook(hook([inMsg({ id: "b1", from: "31612345678", body: "Vraag 1" })]));
  world.onText = async () => {
    await R.handleWebhook(hook([inMsg({ id: "b2", from: "31612345678", agoMs: 0, body: "Vraag 2, net binnen" })]));
  };
  const r = await R.replyToCustomer({ phone: "31612345678", text: "Antwoord op vraag 1", seenUpTo: 1 });
  assert.equal(r.status, 200);
  const [q1, q2] = db.st.inbound;
  assert.ok(q1.replied_at && q1.read_at);
  assert.equal(q2.replied_at, null);
  assert.equal(q2.read_at, null);
});

test("foutmeldingen in de log zonder telefoonnummer en zonder geheimen", async () => {
  Object.assign(process.env, { SMTP_HOST: "smtp.gmail.com", SMTP_PORT: "465", SMTP_USER: "info@drivemax.nl", SMTP_PASS: "geheim wachtwoord-xyz" });
  try {
    N._setTestHooks({ createTransport: () => ({ sendMail: async () => {
      throw Object.assign(new Error("Recipient +31 6 1234 5678 rejected; auth geheimwachtwoord-xyz / geheim wachtwoord-xyz failed"), { code: "EENVELOPE" });
    } }) });
    const db = resetWorld();
    R._setTestHooks({ notify: N });
    const logs = await captureLogs(async () => {
      const res = await R.handleWebhook(hook([inMsg({ id: "l1", from: "31612345678" })]));
      await Promise.all(res.mails);
      // Meta-fout met nummer erin bij een antwoord
      world.textError = { code: 131030, message: "Recipient 31612345678 not in allowed list" };
      await R.replyToCustomer({ phone: "31612345678", text: "hoi" });
    });
    assert.match(logs, /mail-seintje mislukt/);
    assert.match(logs, /\[nummer\]/);
    assert.ok(!/31612345678|1234 5678/.test(logs), "nummer in de log: " + logs);
    assert.ok(!logs.includes("wachtwoord-xyz"), "geheim in de log");
    assert.equal(db.st.inbound.length, 1);
  } finally {
    for (const k of ["SMTP_HOST", "SMTP_PORT", "SMTP_USER", "SMTP_PASS"]) delete process.env[k];
    N._setTestHooks({ createTransport: null });
  }
});

test("mail-seintje per bericht, ook bij veel berichten van één klant; alleen boven 100 per uur een waarschuwing", async () => {
  Object.assign(process.env, { SMTP_HOST: "smtp.example.test", SMTP_PORT: "587", SMTP_USER: "info@drivemax.nl", SMTP_PASS: "x-geheim" });
  try {
    const sent = [];
    let opts;
    N._setTestHooks({ createTransport: (o) => { opts = o; return { sendMail: async (m) => { sent.push(m); } }; } });
    resetWorld();
    R._setTestHooks({ notify: N });
    await captureLogs(async () => {
      let res = await R.handleWebhook(hook(Array.from({ length: 11 }, (_, i) => inMsg({ id: "k" + i, from: "31612345678", body: "bericht " + i }))));
      await Promise.all(res.mails);
      assert.equal(sent.length, 11);
      assert.equal(opts.secure, false);
      assert.equal(opts.requireTLS, true); // 587 = STARTTLS verplicht
      res = await R.handleWebhook(hook(Array.from({ length: 95 }, (_, i) => inMsg({ id: "v" + i, from: "3169" + String(1000000 + i), body: "flood" }))));
      await Promise.all(res.mails);
    });
    // 100 seintjes + 1 waarschuwing; de overige 6 berichten staan alleen in het dashboard.
    assert.equal(sent.filter((m) => m.subject.startsWith("WhatsApp van")).length, 100);
    assert.equal(sent.filter((m) => /gepauzeerd/.test(m.subject)).length, 1);
  } finally {
    for (const k of ["SMTP_HOST", "SMTP_PORT", "SMTP_USER", "SMTP_PASS"]) delete process.env[k];
    N._setTestHooks({ createTransport: null });
  }
});

test("gesprekken: echte ongelezen-telling uit de database, oudere berichten gemeld, grens voor gelezen; tijd nooit in de toekomst", () => {
  const now = Date.now();
  const inbound = [
    { id: 9, phone: "31611111111", type: "text", text: "nieuwste", received_at: new Date(now - 1000).toISOString(), read_at: null },
    { id: 8, phone: "31611111111", type: "text", text: "ouder", received_at: new Date(now - 2000).toISOString(), read_at: null },
  ];
  const c = I.groupConversations(inbound, [], new Set(), { now, perConversation: 50, counts: { "31611111111": { unread: 5, total: 60 } } })[0];
  assert.equal(c.unread, 5);
  assert.equal(c.olderHidden, 58);
  assert.equal(c.seenUpTo, 9);
  assert.equal(I.receivedAt({ timestamp: String(Math.floor((now + 4 * 60000) / 1000)) }, now).getTime(), now);
  assert.equal(I.receivedAt({}, now).getTime(), now);
});

test("gesprekken: veel antwoorden duwen klantberichten niet uit beeld; alle ongelezen berichten blijven zichtbaar", () => {
  const now = Date.now();
  const inbound = Array.from({ length: 51 }, (_, i) => ({
    id: 51 - i, phone: "31611111111", type: "text", text: "vraag " + (51 - i),
    received_at: new Date(now - 100 * HOUR + (51 - i) * 1000).toISOString(), read_at: null,
  }));
  const replies = Array.from({ length: 60 }, (_, i) => ({ id: i + 1, phone: "31611111111", text: "antwoord", status: "failed", created_at: new Date(now - i * 1000).toISOString() }));
  const c = I.groupConversations(inbound, replies, new Set(), { now, counts: { "31611111111": { unread: 51, total: 51 } } })[0];
  assert.equal(c.items.filter((x) => x.dir === "in").length, 51);
  assert.equal(c.items.filter((x) => x.dir === "out").length, 60);
  assert.equal(c.seenUpTo, 51);
  assert.equal(c.olderHidden, 0);
  assert.equal(c.unread, 51);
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
      "message_templates?name=drivemax_winkelwagen_korting_v2&": { json: { data: [] } },
      "message_templates?name=drivemax_winkelwagen_v2&": { json: { data: [] } },
      "message_templates?name=drivemax_winkelwagen_korting&": { json: { data: [{ name: "drivemax_winkelwagen_korting", language: "nl", status: "APPROVED" }] } },
      "message_templates?name=drivemax_winkelwagen&": { json: { data: [] } },
      "/message_templates": { method: "POST", json: { id: "9", status: "PENDING" } },
    };
    const r = await ensureTemplates({ META_TOKEN: "t", META_WABA_ID: "w" }, fakeFetch(routes, calls), quiet);
    assert.deepEqual(r.existing, ["drivemax_winkelwagen_korting"]);
    assert.deepEqual(r.created, ["drivemax_winkelwagen", "drivemax_winkelwagen_korting_v2", "drivemax_winkelwagen_v2"]);
    const posts = calls.filter((c) => c.method === "POST");
    assert.equal(posts.length, 3);
    assert.equal(posts[0].body.name, "drivemax_winkelwagen");
    assert.equal(TEMPLATES.length, 8); // v1, v2, v3 en v5 (v3/v5 hier niet op te vragen → mislukt, volgende start opnieuw)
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


// ---------- v2: korte tekst, knop naar www.drivemax.nl (22 nov) ----------
{
  const { TEMPLATES } = require("./setup-meta");
  const v2 = TEMPLATES.filter((t) => t.name.endsWith("_v2"));

  test("v2-templates: kort genoeg, voettekst, knopbasis = SHOP_LINK_BASE, afmeldknop als tweede", () => {
    assert.equal(v2.length, 2);
    for (const t of v2) {
      const body = t.components.find((c) => c.type === "BODY").text;
      // Met een voorbeeldnaam van 10 tekens blijft hij onder ±140 tekens (anders "Read more").
      const filled = body.replace("{{1}}", "Alexandria").replace("{{2}}", "20");
      assert.ok(filled.length <= 140, `${t.name} te lang: ${filled.length}`);
      assert.equal(t.components.find((c) => c.type === "FOOTER").text, "Gratis verzending · 30 dagen bedenktijd");
      const btns = t.components.find((c) => c.type === "BUTTONS").buttons;
      assert.equal(btns[0].type, "URL");
      assert.equal(btns[0].url, "https://www.drivemax.nl/{{1}}");
      assert.ok(btns[0].example[0].startsWith("https://www.drivemax.nl/"));
      assert.equal(btns[1].type, "QUICK_REPLY");
      assert.equal(btns[1].text, "Geen berichten meer");
    }
  });

  test("discountUrl: herstel-link met ?discount=, geen /discount/-redirect (die eindigt op de homepage)", () => {
    const target = R.discountUrl("https://drivemax.nl/88/checkouts/ac/tok1/recover?key=abc&locale=nl", "20");
    const t = new URL(target);
    assert.equal(t.pathname, "/88/checkouts/ac/tok1/recover");
    assert.equal(t.searchParams.get("key"), "abc");
    assert.equal(t.searchParams.get("locale"), "nl");
    assert.equal(t.searchParams.get("discount"), "20");
    assert.ok(!target.includes("/discount/"));
    // code met tekens die in een URL iets betekenen blijft één waarde
    assert.equal(new URL(R.discountUrl("https://drivemax.nl/88/checkouts/ac/t/recover?key=k", "A&B=C 1")).searchParams.get("discount"), "A&B=C 1");
  });

  test("shopLinkSuffix: pad + query zonder voorloopslash, met UTM, herstel-link en korting blijven intact", () => {
    const target = R.discountUrl("https://drivemax.nl/88/checkouts/ac/tok1/recover?key=abc&locale=nl", "20");
    const suf = R.shopLinkSuffix(target, 1);
    assert.ok(suf.startsWith("88/checkouts/ac/tok1/recover?"));
    const u = new URL("https://www.drivemax.nl/" + suf);
    assert.equal(u.pathname, "/88/checkouts/ac/tok1/recover");
    assert.equal(u.searchParams.get("key"), "abc");
    assert.equal(u.searchParams.get("discount"), "20");
    assert.equal(u.searchParams.get("utm_source"), "whatsapp");
    assert.equal(u.searchParams.get("utm_medium"), "recovery");
    assert.equal(u.searchParams.get("utm_campaign"), "herinnering1");
  });

  const withWaba = async (fn) => {
    process.env.META_WABA_ID = "waba-test";
    R._resetTemplateCache();
    try { await fn(); } finally { delete process.env.META_WABA_ID; R._resetTemplateCache(); }
  };

  test("v2 goedgekeurd → v2 met korting, knop = pad op www.drivemax.nl met code en UTM", async () => {
    await withWaba(async () => {
      resetWorld();
      world.templateStatus = { drivemax_winkelwagen_korting_v2: "APPROVED", drivemax_winkelwagen_v2: "APPROVED" };
      const c = checkout({ firstName: "jan" });
      const r = await R.runRecovery();
      assert.equal(r.sent, 1);
      const s = world.sends[0];
      assert.equal(s.template.name, "drivemax_winkelwagen_korting_v2");
      assert.deepEqual(bodyParams(s), ["Jan", "20"]);
      const u = new URL("https://www.drivemax.nl/" + urlButton(s).parameters[0].text);
      assert.equal(u.pathname, "/88/checkouts/ac/tok" + c.id.split("/").pop() + "/recover");
      assert.equal(u.searchParams.get("key"), "abc");
      assert.equal(u.searchParams.get("discount"), "20");
      assert.equal(u.searchParams.get("utm_source"), "whatsapp");
      const quick = s.template.components.find((x) => x.sub_type === "quick_reply");
      assert.equal(quick.parameters[0].payload, R.OPT_OUT_PAYLOAD);
    });
  });

  test("v2 goedgekeurd, korting niet bruikbaar → v2 zonder korting, knop naar eigen checkout", async () => {
    await withWaba(async () => {
      resetWorld();
      world.templateStatus = { drivemax_winkelwagen_korting_v2: "APPROVED", drivemax_winkelwagen_v2: "APPROVED" };
      world.discount = null;
      const c = checkout({ firstName: "jan" });
      await R.runRecovery();
      const s = world.sends[0];
      assert.equal(s.template.name, "drivemax_winkelwagen_v2");
      assert.deepEqual(bodyParams(s), ["Jan"]);
      const u = new URL("https://www.drivemax.nl/" + urlButton(s).parameters[0].text);
      assert.equal(u.pathname, "/88/checkouts/ac/tok" + c.id.split("/").pop() + "/recover");
      assert.ok(!u.pathname.includes("/discount/"));
    });
  });

  for (const [label, setup] of [
    ["nog in beoordeling (PENDING)", () => { world.templateStatus = { drivemax_winkelwagen_korting_v2: "PENDING" }; }],
    ["afgewezen (REJECTED)", () => { world.templateStatus = { drivemax_winkelwagen_korting_v2: "REJECTED" }; }],
    ["bestaat nog niet", () => { world.templateStatus = {}; }],
    ["Meta geeft een fout bij opvragen", () => { world.templateLookupError = true; }],
  ]) {
    test(`v2 ${label} → oude v1 met korte link (go-link)`, async () => {
      await withWaba(async () => {
        const db = resetWorld();
        setup();
        const c = checkout({ firstName: "jan" });
        await R.runRecovery();
        const s = world.sends[0];
        assert.equal(s.template.name, "drivemax_winkelwagen_korting");
        const link = db.st.links.find((l) => l.checkoutId === c.id);
        assert.equal(urlButton(s).parameters[0].text, link.code);
      });
    });
  }

  test("v2: heel lange voornaam → gewone begroeting (past zonder Read more)", async () => {
    await withWaba(async () => {
      resetWorld();
      world.templateStatus = { drivemax_winkelwagen_korting_v2: "APPROVED" };
      checkout({ firstName: "Wilhelminatoren" });
      await R.runRecovery();
      assert.deepEqual(bodyParams(world.sends[0]), ["daar", "20"]);
    });
  });

  test("v2: Meta-fout wordt zonder link/sleutel opgeslagen", async () => {
    await withWaba(async () => {
      const db = resetWorld();
      world.templateStatus = { drivemax_winkelwagen_korting_v2: "APPROVED" };
      const c = checkout({ firstName: "jan" });
      world.metaError = { code: 132000, message: "Param mismatch for https://www.drivemax.nl/discount/20?redirect=/88/checkouts/ac/tok" + c.id.split("/").pop() + "/recover?key=abc" };
      await R.runRecovery();
      const row = db.st.rows.find((x) => x.checkoutId === c.id);
      assert.ok(row.error.includes("132000"));
      assert.ok(!row.error.includes("key=abc"));
      assert.ok(row.error.includes("[link]"));
    });
  });

  test("v2: afgekapte foutmelding (zonder https) lekt geen checkout-sleutel", async () => {
    await withWaba(async () => {
      const db = resetWorld();
      world.templateStatus = { drivemax_winkelwagen_korting_v2: "APPROVED" };
      const c = checkout({ firstName: "jan" });
      world.metaError = { code: 132000, message: "Invalid parameter discount/20?redirect=%2F88%2Fcheckouts%2Fac%2Ftok" + c.id.split("/").pop() + "%2Frecover%3Fkey%3Dab" };
      await R.runRecovery();
      const row = db.st.rows.find((x) => x.checkoutId === c.id);
      assert.ok(!row.error.includes("tok" + c.id.split("/").pop()));
      assert.ok(row.error.includes("[link]"));
    });
  });

  test("zonder META_WABA_ID wordt de templatestatus niet opgevraagd (v1)", async () => {
    resetWorld();
    R._resetTemplateCache();
    checkout({ firstName: "jan" });
    await R.runRecovery();
    assert.equal(world.sends[0].template.name, "drivemax_winkelwagen_korting");
    assert.ok(!world.calls.some((u) => u.includes("message_templates")));
  });
}

// ---------- v3: productfoto bovenaan en korte productnaam (1 dec) ----------
{
  const { TEMPLATES, ensureTemplates, metaBody, V3_FOOTER, V5_FOOTER, V3_EXAMPLE_IMAGE } = require("./setup-meta");
  const v3 = TEMPLATES.filter((t) => t.name.endsWith("_v3"));
  const v5 = TEMPLATES.filter((t) => t.name.endsWith("_v5"));
  const FOOTER = "drivemax.nl · Gratis verzending · 30 dagen bedenktijd";
  const FOOTER5 = "Gratis verzending · 30 dagen bedenktijd";
  const V3_KORTING = "drivemax_winkelwagen_korting_v3";
  const V3_ZONDER = "drivemax_winkelwagen_v3";
  const V5_KORTING = "drivemax_winkelwagen_korting_v5";
  const V5_ZONDER = "drivemax_winkelwagen_v5";
  const ALL_APPROVED = {
    drivemax_winkelwagen_korting_v3: "APPROVED", drivemax_winkelwagen_v3: "APPROVED",
    drivemax_winkelwagen_korting_v2: "APPROVED", drivemax_winkelwagen_v2: "APPROVED",
  };
  const withWaba = async (fn) => {
    process.env.META_WABA_ID = "waba-test";
    R._resetTemplateCache();
    try { await fn(); } finally { delete process.env.META_WABA_ID; R._resetTemplateCache(); }
  };
  const header = (send) => send.template.components.find((c) => c.type === "header");
  const PLUGWAVE = "PlugWave 2.0 – Draadloze Apple CarPlay & Android Auto USB Adapter voor Auto";

  test("v3-templates: tekst zoals goedgekeurd, voettekst zonder WebwinkelKeur, foto bovenaan, knoppen als v2", () => {
    assert.deepEqual(v3.map((t) => t.name), [V3_KORTING, V3_ZONDER]);
    assert.equal(V3_FOOTER, FOOTER);
    assert.equal(FOOTER.length, 53);
    const bodies = {
      [V3_KORTING]: "Hoi {{1}}, je *{{2}}* ligt nog in je winkelwagen bij Drivemax. Rond je bestelling af met *{{3}}% korting* via de knop hieronder.",
      [V3_ZONDER]: "Hoi {{1}}, je *{{2}}* ligt nog in je winkelwagen bij Drivemax. Rond je bestelling af via de knop hieronder.",
    };
    for (const t of v3) {
      assert.equal(t.category, "MARKETING");
      assert.equal(t.language, "nl");
      assert.deepEqual(t.components[0], { type: "HEADER", format: "IMAGE" });
      const body = t.components.find((c) => c.type === "BODY");
      assert.equal(body.text, bodies[t.name]);
      // Voorbeeldwaarden: evenveel als er {{n}} in de tekst staan; productnaam = PlugWave.
      assert.equal(body.example.body_text[0].length, (body.text.match(/\{\{\d\}\}/g) || []).length);
      assert.equal(body.example.body_text[0][1], "PlugWave");
      const footer = t.components.find((c) => c.type === "FOOTER").text;
      assert.equal(footer, FOOTER);
      assert.ok(footer.length <= 60 && !/webwinkelkeur|8,2/i.test(footer));
      const btns = t.components.find((c) => c.type === "BUTTONS").buttons;
      assert.equal(btns[0].type, "URL");
      assert.equal(btns[0].text, "Naar mijn winkelwagen");
      assert.equal(btns[0].url, "https://www.drivemax.nl/{{1}}");
      assert.ok(btns[0].example[0].startsWith("https://www.drivemax.nl/"));
      assert.deepEqual(btns[1], { type: "QUICK_REPLY", text: "Geen berichten meer" });
      // Voorbeeldfoto voor Meta: echte hoofdfoto van de PlugWave op de Shopify-CDN, 800 breed, jpg.
      assert.equal(t.exampleImageUrl, V3_EXAMPLE_IMAGE);
      const u = new URL(V3_EXAMPLE_IMAGE);
      assert.equal(u.hostname, "cdn.shopify.com");
      assert.ok(u.pathname.endsWith("/plugwave-galerij-01-hoofdfoto.jpg"));
      assert.equal(u.searchParams.get("width"), "800");
      assert.equal(u.searchParams.get("format"), "pjpg");
      // Wat naar Meta gaat: zonder eigen veld, met de geüploade voorbeeldfoto als header_handle.
      const sent = metaBody(t, "4::handle");
      assert.ok(!("exampleImageUrl" in sent));
      assert.deepEqual(sent.components[0], { type: "HEADER", format: "IMAGE", example: { header_handle: ["4::handle"] } });
      assert.ok(!("example" in t.components[0]), "origineel blijft ongewijzigd");
    }
    // v1/v2 gaan ongewijzigd naar Meta.
    const v2 = TEMPLATES.find((t) => t.name === "drivemax_winkelwagen_v2");
    assert.deepEqual(metaBody(v2, null), v2);
  });

  test("v5-templates: kortere tekst (past onder de foto zonder 'Meer informatie'), voettekst zonder drivemax.nl, verder gelijk aan v3", () => {
    assert.deepEqual(v5.map((t) => t.name), [V5_KORTING, V5_ZONDER]);
    assert.equal(V5_FOOTER, FOOTER5);
    const bodies = {
      [V5_KORTING]: "Hoi {{1}}, je *{{2}}* staat nog in je winkelwagen. Via de knop krijg je direct *{{3}}% korting*.",
      [V5_ZONDER]: "Hoi {{1}}, je *{{2}}* staat nog in je winkelwagen. Rond je bestelling af via de knop.",
    };
    for (const t of v5) {
      const t3 = TEMPLATES.find((x) => x.name === t.name.replace(/_v5$/, "_v3"));
      const body = t.components.find((c) => c.type === "BODY");
      assert.equal(body.text, bodies[t.name]);
      // Zelfde variabelen en voorbeelden als v3, dus dezelfde parameters vanuit de app.
      assert.deepEqual(body.text.match(/\{\{\d\}\}/g), t3.components.find((c) => c.type === "BODY").text.match(/\{\{\d\}\}/g));
      assert.deepEqual(body.example, t3.components.find((c) => c.type === "BODY").example);
      // Met een lange voornaam (12) en productnaam (12 tekens): hooguit 3 regels van ±38 tekens op een telefoon
      // (Stijns scherm 1 dec: "Hoi Stijn, je PlugWave ligt nog in je" = één regel).
      const shown = body.text.replace(/\*/g, "").replace("{{1}}", "Alexandertje").replace("{{2}}", "Navion One X").replace("{{3}}", "20");
      assert.ok(shown.length <= 3 * 38, `${t.name}: ${shown.length} tekens`);
      assert.equal(t.components.find((c) => c.type === "FOOTER").text, FOOTER5);
      assert.ok(FOOTER5.length < 40);
      for (const k of ["category", "language", "exampleImageUrl"]) assert.equal(t[k], t3[k]);
      assert.deepEqual(t.components[0], t3.components[0]);
      assert.deepEqual(t.components.find((c) => c.type === "BUTTONS"), t3.components.find((c) => c.type === "BUTTONS"));
    }
  });

  for (const [label, status, discount, expected] of [
    ["v5 goedgekeurd, met korting → v5 met foto", { ...ALL_APPROVED, [V5_KORTING]: "APPROVED" }, true, V5_KORTING],
    ["v5 goedgekeurd, zonder korting → v5 met foto", { ...ALL_APPROVED, [V5_ZONDER]: "APPROVED" }, false, V5_ZONDER],
    ["v5 nog in beoordeling → v3 met foto", { ...ALL_APPROVED, [V5_KORTING]: "PENDING", [V5_ZONDER]: "PENDING" }, true, V3_KORTING],
    ["v5 afgekeurd → v3 met foto", { ...ALL_APPROVED, [V5_KORTING]: "REJECTED" }, true, V3_KORTING],
  ]) {
    test(`v5: ${label}`, async () => {
      await withWaba(async () => {
        resetWorld();
        world.templateStatus = status;
        if (!discount) world.discount = null;
        checkout({ firstName: "jan", lines: [line(PLUGWAVE, 39.95, { kort: "PlugWave" })] });
        await R.runRecovery();
        const s = world.sends[0];
        assert.equal(s.template.name, expected);
        assert.ok(header(s).parameters[0].image.link.startsWith("https://cdn.shopify.com/"));
        assert.deepEqual(bodyParams(s), discount ? ["Jan", "PlugWave", "20"] : ["Jan", "PlugWave"]);
      });
    });
  }

  // Nep-Meta voor setup-meta met de Resumable Upload API.
  function uploadFetch({ existing = [], imageStatus = 200, imageType = "image/jpeg", sessionFail = false } = {}) {
    const calls = [];
    const fn = async (url, opts = {}) => {
      const method = opts.method || "GET";
      calls.push({ url, method, headers: opts.headers || {}, body: opts.body });
      const res = (status, obj) => ({ ok: status < 400, status, text: async () => JSON.stringify(obj) });
      if (url.startsWith("https://cdn.shopify.com/")) {
        return { ok: imageStatus < 400, status: imageStatus, headers: { get: () => imageType }, arrayBuffer: async () => new Uint8Array([0xff, 0xd8, 0xff, 0xe0, 1, 2, 3]).buffer };
      }
      if (url.includes("/message_templates?name=")) {
        const name = decodeURIComponent(url.split("name=")[1].split("&")[0]);
        return res(200, { data: existing.includes(name) ? [{ name, language: "nl", status: "APPROVED" }] : [] });
      }
      if (method === "POST" && /\/1882528539746162\/uploads\?/.test(url)) return sessionFail ? res(400, { error: { code: 100, message: "token tok-geheim-9 ongeldig" } }) : res(200, { id: "upload:MTphdHRh?sig=ARZ" });
      if (method === "POST" && url.endsWith("/upload:MTphdHRh?sig=ARZ")) return res(200, { h: "4::aWdvZWQ=" });
      if (method === "POST" && url.endsWith("/message_templates")) return res(200, { id: "77", status: "PENDING" });
      return res(404, { error: { code: 1 } });
    };
    return { fn, calls };
  }
  const OLD = ["drivemax_winkelwagen_korting", "drivemax_winkelwagen", "drivemax_winkelwagen_korting_v2", "drivemax_winkelwagen_v2"];

  test("setup-meta: v3 ontbreekt → voorbeeldfoto geüpload (sessie op de app, OAuth-upload) en ingediend met header_handle", async () => {
    const { fn, calls } = uploadFetch({ existing: OLD });
    const lines = [];
    const r = await ensureTemplates({ META_TOKEN: "tok-geheim-9", META_WABA_ID: "w" }, fn, (l) => lines.push(l));
    assert.deepEqual(r.existing, OLD);
    assert.deepEqual(r.created, [V3_KORTING, V3_ZONDER, V5_KORTING, V5_ZONDER]);
    assert.deepEqual(r.failed, []);
    const img = calls.filter((c) => c.url === V3_EXAMPLE_IMAGE);
    assert.equal(img.length, 4); // per template één keer
    const session = calls.find((c) => c.url.includes("/uploads?"));
    const q = new URL(session.url).searchParams;
    assert.equal(q.get("file_type"), "image/jpeg");
    assert.equal(q.get("file_length"), "7");
    assert.ok(!session.url.includes("tok-geheim-9"), "token niet in de URL");
    assert.equal(session.headers.Authorization, "Bearer tok-geheim-9");
    const up = calls.find((c) => c.url.endsWith("/upload:MTphdHRh?sig=ARZ"));
    assert.equal(up.headers.Authorization, "OAuth tok-geheim-9");
    assert.equal(up.headers.file_offset, "0");
    assert.equal(up.body.length, 7);
    const posts = calls.filter((c) => c.method === "POST" && c.url.endsWith("/message_templates")).map((c) => JSON.parse(c.body));
    assert.deepEqual(posts.map((p) => p.name), [V3_KORTING, V3_ZONDER, V5_KORTING, V5_ZONDER]);
    for (const p of posts) {
      assert.deepEqual(p.components[0], { type: "HEADER", format: "IMAGE", example: { header_handle: ["4::aWdvZWQ="] } });
      assert.ok(!("exampleImageUrl" in p));
      assert.equal(p.components.find((c) => c.type === "FOOTER").text, p.name.endsWith("_v5") ? FOOTER5 : FOOTER);
    }
    assert.ok(!lines.join("\n").includes("tok-geheim-9"));
  });

  test("setup-meta: META_APP_ID overschrijft de app; foto of upload mislukt → v3 niet ingediend (volgende start opnieuw), geen token in de log", async () => {
    // Andere app-id: de sessie gaat naar die app.
    {
      const { fn, calls } = uploadFetch({ existing: OLD });
      await ensureTemplates({ META_TOKEN: "t", META_WABA_ID: "w", META_APP_ID: "555" }, fn, () => {});
      assert.ok(calls.some((c) => c.url.includes("/555/uploads?")));
    }
    for (const [label, opts] of [["foto 404", { imageStatus: 404 }], ["foto is webp", { imageType: "image/webp" }], ["uploadsessie geweigerd", { sessionFail: true }]]) {
      const { fn, calls } = uploadFetch({ existing: OLD, ...opts });
      const lines = [];
      const r = await ensureTemplates({ META_TOKEN: "tok-geheim-9", META_WABA_ID: "w" }, fn, (l) => lines.push(l));
      assert.deepEqual(r.failed, [V3_KORTING, V3_ZONDER, V5_KORTING, V5_ZONDER], label);
      assert.deepEqual(r.created, [], label);
      assert.ok(!calls.some((c) => c.method === "POST" && c.url.endsWith("/message_templates")), label);
      assert.match(lines.join("\n"), /voorbeeldfoto uploaden mislukt/, label);
      assert.ok(!lines.join("\n").includes("tok-geheim-9"), label);
    }
  });

  test("fotokeuze: product met het hoogste regelbedrag; verzekerde verzending, gratis cadeau en product zonder foto overgeslagen", () => {
    const lines = [
      line("Verzekerde verzending", 2.95, { featured: cdn("Verzekerde_verzending.png") }),
      line("Gratis 32GB SD-kaart", 0, { orig: 0 }),
      line("Cadeautje", 0, { orig: 9.95, kort: "Cadeau" }), // door korting op € 0
      line("Ebook", 4.95, { tags: ["dm-cadeau", "hide-product"] }),
      line("Navion One – Draadloze Apple CarPlay & Android Auto voor elke auto", 149.95, { noImage: true, kort: "Navion One" }),
      line(PLUGWAVE, 39.95, { kort: "PlugWave" }),
      line("Holdify™ – 360° Verstelbare Auto Telefoonhouder", 79.9, { orig: 99.9, kort: "Holdify" }),
    ];
    // Navion One is het duurst maar heeft geen foto → Holdify (79,90 voor 2 stuks) vóór PlugWave (39,95).
    assert.deepEqual(R.pickPhoto(lines), { url: cdn("holdify-hoofdfoto.jpg") + "&width=800&format=pjpg", name: "Holdify" });
    assert.equal(R.pickPhoto(lines.slice(0, 5)), null, "alleen verzekering, cadeaus en een product zonder foto → geen v3");
    assert.equal(R.pickPhoto([]), null);
    // Alleen de hoofdfoto van het product telt: zonder productgegevens (of alleen een regel-/variantfoto) geen v3.
    const bare = lines.map(({ product, ...rest }) => rest);
    assert.equal(R.pickPhoto(bare), null);
    const videoFirst = line(PLUGWAVE, 39.95, { kort: "PlugWave" });
    videoFirst.product.featuredMedia = {}; // hoofdmedia is een video: geen MediaImage
    assert.equal(R.pickPhoto([videoFirst]), null);
  });

  test("foto-URL: alleen de Shopify-CDN, 800 px breed en altijd jpg (format=pjpg)", () => {
    const u = new URL(R.photoUrl(cdn("plugwave-galerij-01-hoofdfoto.jpg")));
    assert.equal(u.hostname, "cdn.shopify.com");
    assert.equal(u.searchParams.get("v"), "1794320861");
    assert.equal(u.searchParams.get("width"), "800");
    assert.equal(u.searchParams.get("format"), "pjpg");
    assert.ok(R.photoUrl(cdn("x.png")).endsWith("x.png?v=1794320861&width=800&format=pjpg"));
    assert.equal(new URL(R.photoUrl("https://cdn.shopify.com/s/files/1/x.jpg?v=1&width=2048")).searchParams.getAll("width").join(), "800");
    for (const bad of ["http://cdn.shopify.com/x.jpg", "https://drivemax.nl/cdn/shop/files/x.jpg", "https://evil.test/cdn.shopify.com/x.jpg", "", null, "geen url"]) {
      assert.equal(R.photoUrl(bad), null, String(bad));
    }
  });

  test("korte naam: dmx.korte_naam, dan dmx.titel, anders titel tot ' – ', ' | ' of '('; hooguit ±30 tekens; geen sterretjes", () => {
    const name = (title, o) => R.shortProductName(line(title, 10, o));
    assert.equal(name(PLUGWAVE, { kort: "PlugWave" }), "PlugWave");
    assert.equal(name(PLUGWAVE, { titel: "PlugWave CarPlay-adapter" }), "PlugWave CarPlay-adapter");
    assert.equal(name(PLUGWAVE, { kort: "  ", titel: "PlugWave CarPlay-adapter" }), "PlugWave CarPlay-adapter");
    assert.equal(name(PLUGWAVE), "PlugWave 2.0");
    assert.equal(name("VoiceGuard Pro 1080P Dashcam | HD, Nachtzicht & Parkeerstand"), "VoiceGuard Pro 1080P Dashcam");
    assert.equal(name("Hardwire Kit (24/7 parkeermodus)"), "Hardwire Kit");
    assert.equal(name("Navion One - Draadloze CarPlay"), "Navion One");
    assert.equal(name("ActionView 4K Action Camera met 170° Groothoek"), "ActionView 4K Action Camera"); // 47 → afgekapt op een woord
    assert.equal(name("Superlangeproductnaamzonderspatiesdienietpast"), "Superlangeproductnaamzonderspa"); // geen spatie: hard op 30
    // Accessoires zonder korte naam (1 dec): vóór " voor ", " met " of " für " afkappen, zodat het in 3 regels past.
    assert.equal(name("Hardwire Kit voor Dashcam – 24/7 Parkeermodus met Spanningsbeveiliging"), "Hardwire Kit");
    assert.equal(name("128GB MicroSD voor Dashcams"), "128GB MicroSD");
    assert.equal(name("32GB MicroSD voor Action Camera"), "32GB MicroSD");
    assert.equal(name("32GB MicroSD für Dashcams"), "32GB MicroSD");
    assert.equal(name("Cadeaukaart €100 – Het Perfecte Geschenk voor Elke Gelegenheid"), "Cadeaukaart €100");
    assert.equal(name("Voor Elkaar Set"), "Voor Elkaar Set"); // "voor" vooraan is geen scheiding
    // De korte naam uit Shopify wordt nooit ingekort op " met "/" voor ".
    assert.equal(name("x", { kort: "Set met Tas" }), "Set met Tas");
    assert.equal(name("x", { kort: "Fixly Precisie Schroevendraaierset" }), "Fixly Precisie"); // 34 tekens → woordgrens
    assert.equal(name("x", { kort: "*Plug_Wave*\n2.0" }), "PlugWave 2.0");
    for (const t of ["ActionView 4K Action Camera met 170° Groothoek", "Superlangeproductnaamzonderspatiesdienietpast"]) assert.ok(name(t).length <= 30);
    // Zonder productgegevens: de titel van de regel.
    const { product, ...bare } = line(PLUGWAVE, 10, { kort: "PlugWave" });
    assert.equal(R.shortProductName(bare), "PlugWave 2.0");
  });

  test("v3 goedgekeurd + foto → payload naar Meta: foto bovenaan, voornaam + korte naam + korting, knop + afmeldknop", async () => {
    await withWaba(async () => {
      const db = resetWorld();
      world.templateStatus = ALL_APPROVED;
      const c = checkout({ firstName: "jan", lines: [line("Verzekerde verzending", 2.95), line(PLUGWAVE, 39.95, { kort: "PlugWave" })] });
      const r = await R.runRecovery();
      assert.equal(r.sent, 1);
      assert.equal(world.sends.length, 1);
      const s = world.sends[0];
      const tok = "tok" + c.id.split("/").pop();
      assert.deepEqual(s, {
        messaging_product: "whatsapp",
        recipient_type: "individual",
        to: "31612345678",
        type: "template",
        template: {
          name: V3_KORTING,
          language: { code: "nl" },
          components: [
            { type: "header", parameters: [{ type: "image", image: { link: cdn("plugwave-hoofdfoto.jpg") + "&width=800&format=pjpg" } }] },
            { type: "body", parameters: [{ type: "text", text: "Jan" }, { type: "text", text: "PlugWave" }, { type: "text", text: "20" }] },
            { type: "button", sub_type: "url", index: "0", parameters: [{ type: "text", text: `88/checkouts/ac/${tok}/recover?key=abc&locale=nl&discount=20&utm_source=whatsapp&utm_medium=recovery&utm_campaign=herinnering1` }] },
            { type: "button", sub_type: "quick_reply", index: "1", parameters: [{ type: "payload", payload: R.OPT_OUT_PAYLOAD }] },
          ],
        },
      });
      // Knop = www.drivemax.nl + pad, met code en UTM; de voettekst staat vast in de template (niet in het bericht).
      const u = new URL("https://www.drivemax.nl/" + urlButton(s).parameters[0].text);
      assert.equal(u.pathname, `/88/checkouts/ac/${tok}/recover`);
      assert.equal(u.searchParams.get("key"), "abc");
      assert.equal(u.searchParams.get("discount"), "20");
      assert.ok(!JSON.stringify(s).includes("WebwinkelKeur"));
      assert.equal(db.st.rows[0].template, V3_KORTING);
      assert.equal(db.st.rows[0].status, "sent");
      assert.deepEqual(world.photoQueries, ["met product"]);
    });
  });

  test("v3 zonder korting → drivemax_winkelwagen_v3 met voornaam en korte naam; lange voornaam → 'daar'", async () => {
    await withWaba(async () => {
      resetWorld();
      world.templateStatus = ALL_APPROVED;
      world.discount = null;
      checkout({ firstName: "Wilhelminatoren", lines: [line(PLUGWAVE, 39.95)] });
      await R.runRecovery();
      const s = world.sends[0];
      assert.equal(s.template.name, V3_ZONDER);
      assert.deepEqual(bodyParams(s), ["daar", "PlugWave 2.0"]);
      assert.ok(header(s).parameters[0].image.link.startsWith("https://cdn.shopify.com/"));
      assert.ok(!new URL("https://www.drivemax.nl/" + urlButton(s).parameters[0].text).pathname.includes("/discount/"));
    });
  });

  for (const [label, lines, status, expected] of [
    ["geen geschikte foto (alleen verzekerde verzending en cadeau)", [line("Verzekerde verzending", 2.95), line("Gratis 32GB SD-kaart", 0)], ALL_APPROVED, "drivemax_winkelwagen_korting_v2"],
    ["product zonder foto", [line(PLUGWAVE, 39.95, { noImage: true })], ALL_APPROVED, "drivemax_winkelwagen_korting_v2"],
    ["v3 nog in beoordeling", [line(PLUGWAVE, 39.95)], { ...ALL_APPROVED, drivemax_winkelwagen_korting_v3: "PENDING" }, "drivemax_winkelwagen_korting_v2"],
    ["v3 en v2 niet goedgekeurd", [line(PLUGWAVE, 39.95)], { drivemax_winkelwagen_korting_v3: "REJECTED" }, "drivemax_winkelwagen_korting"],
  ]) {
    test(`v3: ${label} → ${expected} zonder foto`, async () => {
      await withWaba(async () => {
        resetWorld();
        world.templateStatus = status;
        checkout({ firstName: "jan", lines });
        await R.runRecovery();
        const s = world.sends[0];
        assert.equal(s.template.name, expected);
        assert.equal(header(s), undefined);
        assert.deepEqual(bodyParams(s), ["Jan", "20"]);
        // Alleen als v3 is goedgekeurd wordt de foto opgezocht.
        assert.equal(world.photoQueries.length, status.drivemax_winkelwagen_korting_v3 === "APPROVED" ? 1 : 0);
      });
    });
  }

  for (const [label, setup] of [
    ["productgegevens niet leesbaar (read_products ontbreekt)", () => { world.productDenied = true; }],
    ["Shopify geeft een fout bij de fotoquery", () => { world.photoError = true; }],
  ]) {
    test(`v3: ${label} → geen v3 maar v2, run gaat door, één melding per uur in de log`, async () => {
      await withWaba(async () => {
        resetWorld();
        world.templateStatus = ALL_APPROVED;
        setup();
        checkout({ firstName: "jan", lines: [line(PLUGWAVE, 39.95, { kort: "PlugWave" })], phone: "06 11111111", customerId: "gid://shopify/Customer/1" });
        checkout({ firstName: "piet", lines: [line(PLUGWAVE, 39.95, { kort: "PlugWave" })], phone: "06 22222222", customerId: "gid://shopify/Customer/2" });
        const logs = await captureLogs(() => R.runRecovery());
        assert.deepEqual(world.sends.map((x) => x.template.name), ["drivemax_winkelwagen_korting_v2", "drivemax_winkelwagen_korting_v2"]);
        assert.ok(world.sends.every((x) => header(x) === undefined));
        assert.deepEqual(world.photoQueries, ["met product", "met product"]);
        assert.equal((logs.match(/productfoto niet op te halen/g) || []).length, 1);
      });
    });
  }

  for (const [code, message] of [[131053, "Media upload error"], [132012, "Parameter format does not match format in the created template"], [100, "Invalid parameter"]]) {
    test(`v3: Meta weigert meteen (${code}) → zelfde bericht direct zonder foto (v2), één aflevering, fout zonder link/naam/nummer in de log`, async () => {
      await withWaba(async () => {
        const db = resetWorld();
        world.templateStatus = ALL_APPROVED;
        world.metaErrorFor = { [V3_KORTING]: { code, message: `${message} for https://cdn.shopify.com/s/files/x.jpg (Jan, 31612345678)` } };
        const c = checkout({ firstName: "jan", lines: [line(PLUGWAVE, 39.95, { kort: "PlugWave" })] });
        const logs = await captureLogs(() => R.runRecovery());
        assert.deepEqual(world.attempts, [V3_KORTING, "drivemax_winkelwagen_korting_v2"]);
        assert.equal(world.sends.length, 1);
        const s = world.sends[0];
        assert.equal(s.template.name, "drivemax_winkelwagen_korting_v2");
        assert.equal(header(s), undefined);
        assert.deepEqual(bodyParams(s), ["Jan", "20"]);
        const row = db.st.rows.find((x) => x.checkoutId === c.id);
        assert.equal(row.template, "drivemax_winkelwagen_korting_v2");
        assert.equal(row.status, "sent");
        assert.match(logs, new RegExp(`${code}.*zelfde bericht zonder foto`));
        assert.ok(!/cdn\.shopify|31612345678|test-meta-token|\bJan\b/.test(logs), logs);
      });
    });
  }

  for (const [label, setup, skipped] of [
    ["hoofdschakelaar uit", (db) => { world.onAttempt = (b) => { if (b.template?.name === V3_KORTING) db.st.settings = mergeSettings({ ...db.st.settings, enabled: false }); }; }],
    ["klant net afgemeld", (db) => { world.onAttempt = (b) => { if (b.template?.name === V3_KORTING) db.st.optOuts.set("31612345678", "tekst"); }; }],
  ]) {
    test(`v3 geweigerd en vlak daarna ${label} → geen tweede poging zonder foto`, async () => {
      await withWaba(async () => {
        const db = resetWorld();
        world.templateStatus = ALL_APPROVED;
        world.metaErrorFor = { [V3_KORTING]: { code: 131053, message: "Media upload error" } };
        setup(db);
        const c = checkout({ firstName: "jan" });
        const r = await captureLogs(() => R.runRecovery());
        assert.deepEqual(world.attempts, [V3_KORTING]);
        assert.equal(world.sends.length, 0);
        const row = db.st.rows.find((x) => x.checkoutId === c.id);
        assert.equal(row.status, "failed");
        assert.equal(row.template, V3_KORTING);
        assert.match(r, /geen tweede poging/);
      });
    });
  }

  test("webhook: van een mislukt bericht alleen de foutcode met een vaste omschrijving opslaan (geen naam, e-mail, link, nummer of token)", async () => {
    const db = resetWorld();
    checkout({ firstName: "jan" });
    await R.runRecovery();
    await R.handleWebhook({ entry: [{ changes: [{ value: { statuses: [{ id: "wamid.TEST1", status: "failed", recipient_id: "31612345678",
      errors: [{ code: 131053, title: "Media upload error: https://cdn.shopify.com/s/files/x.jpg?v=1 for Testpersoon Voorbeeld testpersoon@example.invalid 31612345678 test-meta-token" }] }] } }] }] });
    const err = db.st.rows[0].error;
    assert.equal(err, "131053: foto/media niet te laden");
    // Onbekende code of geen code: vaste tekst, nooit de tekst van Meta.
    for (const [code, expected] of [[999999, "999999: mislukt volgens Meta"], [undefined, "?: mislukt volgens Meta"], ["13105x", "?: mislukt volgens Meta"]]) {
      const db2 = resetWorld();
      checkout({ firstName: "jan" });
      await R.runRecovery();
      await R.handleWebhook({ entry: [{ changes: [{ value: { statuses: [{ id: "wamid.TEST1", status: "failed", errors: [{ code, title: "Testpersoon Voorbeeld", message: "testpersoon@example.invalid" }] }] } }] }] });
      assert.equal(db2.st.rows[0].error, expected);
    }
  });

  test("v3: template gepauzeerd (132015) → terugval, en v3 even niet meer geprobeerd", async () => {
    await withWaba(async () => {
      resetWorld();
      world.templateStatus = ALL_APPROVED;
      world.metaErrorFor = { [V3_KORTING]: { code: 132015, message: "Template is paused" } };
      checkout({ firstName: "jan", phone: "06 11111111", customerId: "gid://shopify/Customer/1" });
      checkout({ firstName: "piet", phone: "06 22222222", customerId: "gid://shopify/Customer/2" });
      await captureLogs(() => R.runRecovery());
      assert.deepEqual(world.attempts, [V3_KORTING, "drivemax_winkelwagen_korting_v2", "drivemax_winkelwagen_korting_v2"]);
      assert.equal(world.sends.length, 2);
    });
  });

  for (const [label, setup] of [
    ["afgemeld bij Meta (131050)", () => { world.metaErrorFor = { [V3_KORTING]: { code: 131050, message: "stopped marketing" } }; }],
    ["limiet per klant (131049)", () => { world.metaErrorFor = { [V3_KORTING]: { code: 131049, message: "healthy ecosystem" } }; }],
    ["onduidelijk antwoord", () => { world.metaUnclearFor = V3_KORTING; }],
  ]) {
    test(`v3: ${label} → geen tweede poging zonder foto`, async () => {
      await withWaba(async () => {
        const db = resetWorld();
        world.templateStatus = ALL_APPROVED;
        setup();
        const c = checkout({ firstName: "jan" });
        await captureLogs(() => R.runRecovery());
        assert.deepEqual(world.attempts, [V3_KORTING]);
        assert.equal(world.sends.length, 0);
        const row = db.st.rows.find((x) => x.checkoutId === c.id);
        assert.equal(row.template, V3_KORTING);
        assert.ok(["failed", "unknown"].includes(row.status));
        // Volgende run: niets opnieuw.
        await captureLogs(() => R.runRecovery());
        assert.deepEqual(world.attempts, [V3_KORTING]);
      });
    });
  }

  test("v3: foto kwam later niet aan (webhook 131053) → volgende run één herkansing zonder foto; daarna nooit meer", async () => {
    await withWaba(async () => {
      const db = resetWorld();
      world.templateStatus = ALL_APPROVED;
      const c = checkout({ firstName: "jan", lines: [line(PLUGWAVE, 39.95, { kort: "PlugWave" })] });
      await R.runRecovery();
      assert.equal(world.sends[0].template.name, V3_KORTING);
      const status = (id, code, title) => ({ entry: [{ changes: [{ value: { statuses: [{ id, status: "failed", recipient_id: "31612345678", errors: [{ code, title }] }] } }] }] });
      await R.handleWebhook(status("wamid.TEST1", 131053, "Media upload error"));
      assert.equal(db.st.rows[0].status, "failed");

      const logs = await captureLogs(() => R.runRecovery());
      assert.equal(world.sends.length, 2);
      const s = world.sends[1];
      assert.equal(s.template.name, "drivemax_winkelwagen_korting_v2");
      assert.equal(header(s), undefined);
      assert.deepEqual(world.photoQueries, ["met product"], "herkansing zoekt geen foto meer");
      assert.equal(db.st.rows.length, 1);
      assert.equal(db.st.rows[0].status, "sent");
      assert.equal(db.st.rows[0].template, "drivemax_winkelwagen_korting_v2");
      assert.equal(db.st.rows[0].error, "eerder met foto: 131053: foto/media niet te laden");
      assert.match(logs, /herkansing zonder foto/);

      // Ook als de herkansing mislukt: geen derde bericht.
      await R.handleWebhook(status("wamid.TEST2", 131053, "Media upload error"));
      await R.runRecovery();
      await R.runRecovery();
      assert.equal(world.sends.length, 2);
      assert.equal(db.st.rows.length, 1);
    });
  });

  // v5 volgt dezelfde terugvalpaden als v3.
  const V5_ALL = { ...ALL_APPROVED, [V5_KORTING]: "APPROVED", [V5_ZONDER]: "APPROVED" };
  test("v5: Meta weigert de foto meteen (131053) → zelfde bericht direct zonder foto (v2)", async () => {
    await withWaba(async () => {
      const db = resetWorld();
      world.templateStatus = V5_ALL;
      world.metaErrorFor = { [V5_KORTING]: { code: 131053, message: "Media upload error" } };
      const c = checkout({ firstName: "jan", lines: [line(PLUGWAVE, 39.95, { kort: "PlugWave" })] });
      await captureLogs(() => R.runRecovery());
      assert.deepEqual(world.attempts, [V5_KORTING, "drivemax_winkelwagen_korting_v2"]);
      assert.equal(world.sends.length, 1);
      assert.equal(header(world.sends[0]), undefined);
      const row = db.st.rows.find((x) => x.checkoutId === c.id);
      assert.equal(row.template, "drivemax_winkelwagen_korting_v2");
      assert.equal(row.status, "sent");
    });
  });

  test("v5: template gepauzeerd (132015) → terugval v2, daarna v5 even niet meer en v3 met foto", async () => {
    await withWaba(async () => {
      resetWorld();
      world.templateStatus = V5_ALL;
      world.metaErrorFor = { [V5_KORTING]: { code: 132015, message: "Template is paused" } };
      checkout({ firstName: "jan", phone: "06 11111111", customerId: "gid://shopify/Customer/1", lines: [line(PLUGWAVE, 39.95, { kort: "PlugWave" })] });
      checkout({ firstName: "piet", phone: "06 22222222", customerId: "gid://shopify/Customer/2", lines: [line(PLUGWAVE, 39.95, { kort: "PlugWave" })] });
      await captureLogs(() => R.runRecovery());
      assert.deepEqual(world.attempts, [V5_KORTING, "drivemax_winkelwagen_korting_v2", V3_KORTING]);
      assert.equal(world.sends.length, 2);
      assert.ok(header(world.sends[1]).parameters[0].image.link.startsWith("https://cdn.shopify.com/"));
    });
  });

  test("v5: foto kwam later niet aan (webhook 131053) → volgende run één herkansing zonder foto (geen v3/v5); daarna nooit meer", async () => {
    await withWaba(async () => {
      const db = resetWorld();
      world.templateStatus = V5_ALL;
      checkout({ firstName: "jan", lines: [line(PLUGWAVE, 39.95, { kort: "PlugWave" })] });
      await R.runRecovery();
      assert.equal(world.sends[0].template.name, V5_KORTING);
      const status = (id, code, title) => ({ entry: [{ changes: [{ value: { statuses: [{ id, status: "failed", recipient_id: "31612345678", errors: [{ code, title }] }] } }] }] });
      await R.handleWebhook(status("wamid.TEST1", 131053, "Media upload error"));
      assert.equal(db.st.rows[0].status, "failed");
      await captureLogs(() => R.runRecovery());
      assert.equal(world.sends.length, 2);
      assert.equal(world.sends[1].template.name, "drivemax_winkelwagen_korting_v2");
      assert.equal(header(world.sends[1]), undefined);
      assert.equal(db.st.rows.length, 1);
      assert.equal(db.st.rows[0].status, "sent");
      await R.handleWebhook(status("wamid.TEST2", 131053, "Media upload error"));
      await R.runRecovery();
      assert.equal(world.sends.length, 2);
    });
  });

  test("v5: alleen v5 + v1 goedgekeurd (geen v2/v3), foto geweigerd → terugval naar v1", async () => {
    await withWaba(async () => {
      resetWorld();
      world.templateStatus = { [V5_KORTING]: "APPROVED" };
      world.metaErrorFor = { [V5_KORTING]: { code: 131053, message: "Media upload error" } };
      checkout({ firstName: "jan", lines: [line(PLUGWAVE, 39.95, { kort: "PlugWave" })] });
      await captureLogs(() => R.runRecovery());
      assert.deepEqual(world.attempts, [V5_KORTING, "drivemax_winkelwagen_korting"]);
      assert.equal(world.sends.length, 1);
    });
  });

  test("v5: langste korte naam in de winkel (GuardianView Pro, 1 dec) + lange voornaam blijft binnen ±3 regels met korting", () => {
    const t = TEMPLATES.find((x) => x.name === V5_KORTING);
    const shown = t.components.find((c) => c.type === "BODY").text.replace(/\*/g, "").replace("{{1}}", "Alexandertje").replace("{{2}}", "GuardianView Pro").replace("{{3}}", "20");
    // Telling, geen weergavebewijs: de echte controle is een testbericht op de telefoon. Producten zonder korte
    // naam krijgen de (langere) titel; die kunnen een vierde regel geven.
    assert.ok(shown.length <= 3 * 38, `${shown.length} tekens`);
  });

  test("v3: andere fout via de webhook (131049) of een v2-bericht met mediafout → geen herkansing", async () => {
    await withWaba(async () => {
      resetWorld();
      world.templateStatus = ALL_APPROVED;
      checkout({ firstName: "jan" });
      await R.runRecovery();
      await R.handleWebhook({ entry: [{ changes: [{ value: { statuses: [{ id: "wamid.TEST1", status: "failed", recipient_id: "31612345678", errors: [{ code: 131049, title: "ecosystem" }] }] } }] }] });
      await R.runRecovery();
      assert.equal(world.sends.length, 1);

      resetWorld();
      R._resetTemplateCache();
      world.templateStatus = { drivemax_winkelwagen_korting_v2: "APPROVED" };
      checkout({ firstName: "jan" });
      await R.runRecovery();
      assert.equal(world.sends[0].template.name, "drivemax_winkelwagen_korting_v2");
      await R.handleWebhook({ entry: [{ changes: [{ value: { statuses: [{ id: "wamid.TEST1", status: "failed", recipient_id: "31612345678", errors: [{ code: 131053, title: "Media upload error" }] }] } }] }] });
      await R.runRecovery();
      assert.equal(world.sends.length, 1);
    });
  });

  test("v3: proefrun toont v3 en verstuurt niets", async () => {
    await withWaba(async () => {
      const db = resetWorld({ enabled: false });
      world.templateStatus = ALL_APPROVED;
      checkout({ firstName: "jan" });
      const r = await R.runRecovery({ dryRun: true });
      assert.equal(r.planned[0].template, V3_KORTING);
      assert.equal(world.sends.length, 0);
      assert.equal(db.st.rows.length, 0);
    });
  });

  test("v3: alleen nagebootste adressen (Shopify, Meta-berichten en templatestatus), geen andere call", () => {
    for (const u of world.calls) {
      assert.ok(
        ["https://test-shop.myshopify.com/admin/oauth/access_token", "https://test-shop.myshopify.com/admin/api/2026-10/graphql.json", "https://graph.facebook.com/v26.0/1234567890/messages"].includes(u)
          || u.startsWith("https://graph.facebook.com/v26.0/waba-test/message_templates?name="),
        u
      );
    }
  });
}

// ---------- "Stuur test": een herinnering naar een testnummer vanuit het dashboard (1 dec) ----------
{
  const TEST_PHONE = "31612345678";
  const PLUGWAVE = "PlugWave 2.0 – Draadloze Apple CarPlay & Android Auto USB Adapter voor Auto";
  const PW = "gid://shopify/Product/2";
  const product = (n, title, o = {}) => {
    const slug = title.split(/\s/)[0].toLowerCase().replace(/[^a-z0-9]/g, "");
    return {
      id: `gid://shopify/Product/${n}`, title, handle: o.handle || slug, status: o.status || "ACTIVE", tags: o.tags || [],
      korteNaam: o.kort ? { value: o.kort } : null, dmxTitel: null,
      featuredMedia: o.noImage ? null : { image: { url: cdn(`${slug}-hoofdfoto.jpg`) } },
      priceRangeV2: { minVariantPrice: { amount: String(o.price ?? "39.95") } },
    };
  };
  const PRODUCTS = () => [
    product(1, "DiagMax – OBD2 scanner voor auto diagnose", { kort: "DiagMax" }),
    product(2, PLUGWAVE, { kort: "PlugWave", handle: "plugwave-2-0" }),
    product(3, "Gratis Telefoonhouder", { price: "0", tags: ["dm-cadeau"] }),
    product(4, "Navion One - Draadloze CarPlay", { noImage: true }),
    product(5, "Verzekerde verzending", { price: "2.95" }),
    product(6, "Fixly Precisie Schroevendraaierset", { status: "DRAFT" }),
  ];
  const ALL = {
    drivemax_winkelwagen_korting_v5: "APPROVED", drivemax_winkelwagen_v5: "APPROVED",
    drivemax_winkelwagen_korting_v3: "APPROVED", drivemax_winkelwagen_v3: "APPROVED",
    drivemax_winkelwagen_korting_v2: "APPROVED", drivemax_winkelwagen_v2: "APPROVED",
    drivemax_winkelwagen_korting: "APPROVED", drivemax_winkelwagen: "APPROVED",
  };
  const V5_PENDING = { ...ALL, drivemax_winkelwagen_korting_v5: "PENDING", drivemax_winkelwagen_v5: "PENDING" };
  const withWaba = async (fn) => {
    process.env.META_WABA_ID = "waba-test";
    R._resetTemplateCache();
    try { await fn(); } finally { delete process.env.META_WABA_ID; R._resetTemplateCache(); }
  };
  // Standaard zoals nu: versturen uit, testmodus aan, Stijns nummer als testnummer.
  function setup(status, settings = {}) {
    const db = resetWorld({ enabled: false, testMode: true, testPhones: [TEST_PHONE], ...settings });
    world.templateStatus = status;
    world.products = PRODUCTS();
    return db;
  }
  const send = (o = {}) => R.sendTestReminder({ phone: TEST_PHONE, template: "auto", productId: PW, withDiscount: true, sentBy: "stijn", ...o });
  const metaSends = () => world.calls.filter((u) => u.endsWith("/messages")).length;
  const header = (s) => s.template.components.find((c) => c.type === "header");
  const button = (s) => new URL("https://www.drivemax.nl/" + urlButton(s).parameters[0].text);

  test("test (keuze): automatisch = wat een klant nu krijgt (v5), met precies dezelfde foto, tekst en knoppen als een echte herinnering", async () => {
    await withWaba(async () => {
      // Echte herinnering: klant "stijn" met PlugWave in de winkelwagen.
      setup(ALL, { enabled: true, testMode: false });
      checkout({ firstName: "stijn", lines: [line(PLUGWAVE, 39.95, { kort: "PlugWave" })] });
      await R.runRecovery();
      const real = world.sends[0];
      assert.equal(real.template.name, "drivemax_winkelwagen_korting_v5");

      const db = setup(ALL);
      const r = await send();
      assert.equal(r.status, 200);
      assert.equal(r.ok, true);
      assert.equal(r.version, "v5");
      assert.equal(r.template, "drivemax_winkelwagen_korting_v5");
      assert.match(r.id, /^wamid\./);
      const t = world.sends[0];
      assert.equal(t.to, TEST_PHONE);
      // Alles gelijk (template, foto, voornaam, korte naam, korting, afmeldknop) behalve de linkknop.
      const strip = (s) => ({ ...s, to: null, template: { ...s.template, components: s.template.components.filter((c) => c.sub_type !== "url") } });
      assert.deepEqual(strip(t), strip(real));
      assert.deepEqual(bodyParams(t), ["Stijn", "PlugWave", "20"]);
      assert.equal(header(t).parameters[0].image.link, cdn("plugwave-hoofdfoto.jpg") + "&width=800&format=pjpg");
      // Linkknop: geen checkout, wel de productpagina met de code erop en utm_medium=test.
      assert.equal(urlButton(t).index, urlButton(real).index);
      const u = button(t);
      assert.equal(u.pathname, "/discount/20");
      assert.equal(u.searchParams.get("redirect"), "/products/plugwave-2-0");
      assert.equal(u.searchParams.get("utm_source"), "whatsapp");
      assert.equal(u.searchParams.get("utm_medium"), "test");
      assert.equal(db.st.tests.length, 1);
      assert.equal(db.st.tests[0].status, "sent");
      assert.equal(db.st.tests[0].waMessageId, r.id);
      assert.equal(db.st.tests[0].phoneMasked, "3161•••678");
    });
  });

  test("test (niet goedgekeurd): v5 in beoordeling → automatisch stuurt v3; v5 of een afgekeurde template zelf kiezen wordt netjes geweigerd", async () => {
    await withWaba(async () => {
      const db = setup({ ...V5_PENDING, drivemax_winkelwagen_v2: "REJECTED" });
      const r1 = await send({ template: "v5" });
      assert.equal(r1.status, 409);
      assert.equal(r1.notApproved, true);
      assert.equal(r1.templateStatus, "PENDING");
      assert.equal(r1.error, "v5 (drivemax_winkelwagen_korting_v5) is in beoordeling bij Meta. Versturen kan pas als Meta hem goedkeurt.");
      const r2 = await send({ template: "v2", withDiscount: false });
      assert.equal(r2.status, 409);
      assert.match(r2.error, /afgekeurd bij Meta/);
      // Niets naar Meta en niets vastgelegd: telt ook niet mee voor de limiet.
      assert.equal(metaSends(), 0);
      assert.equal(db.st.tests.length, 0);
      const r3 = await send();
      assert.equal(r3.ok, true);
      assert.equal(r3.version, "v3");
      assert.equal(world.sends[0].template.name, "drivemax_winkelwagen_korting_v3");
    });
  });

  test("test (niet goedgekeurd): automatisch valt terug op v1 en die is ook niet goedgekeurd → niets verstuurd", async () => {
    await withWaba(async () => {
      const db = setup({ drivemax_winkelwagen_korting: "PENDING" });
      const r = await send();
      assert.equal(r.status, 409);
      assert.equal(r.notApproved, true);
      assert.match(r.error, /^v1 \(drivemax_winkelwagen_korting\) is in beoordeling/);
      assert.equal(metaSends(), 0);
      assert.equal(db.st.tests.length, 0);
    });
  });

  test("test (keuze): v3, v2 en v1 zelf kiezen; v2/v1 zonder foto; v1-knop is een eigen testlink naar de productpagina", async () => {
    await withWaba(async () => {
      const db = setup(ALL);
      assert.equal((await send({ template: "v3", withDiscount: false })).version, "v3");
      let s = world.sends.at(-1);
      assert.equal(s.template.name, "drivemax_winkelwagen_v3");
      assert.deepEqual(bodyParams(s), ["Stijn", "PlugWave"]);
      assert.ok(header(s));
      assert.equal(button(s).pathname, "/products/plugwave-2-0");

      assert.equal((await send({ template: "v2" })).version, "v2");
      s = world.sends.at(-1);
      assert.equal(s.template.name, "drivemax_winkelwagen_korting_v2");
      assert.deepEqual(bodyParams(s), ["Stijn", "20"]);
      assert.ok(!header(s));

      assert.equal((await send({ template: "v1", withDiscount: false })).version, "v1");
      s = world.sends.at(-1);
      assert.equal(s.template.name, "drivemax_winkelwagen");
      assert.deepEqual(bodyParams(s), ["Stijn"]);
      assert.ok(!header(s));
      const row = db.st.tests.at(-1);
      assert.equal(urlButton(s).parameters[0].text, row.linkCode);
      const u = new URL(row.linkUrl);
      assert.equal(u.origin + u.pathname, "https://www.drivemax.nl/products/plugwave-2-0");
      assert.equal(u.searchParams.get("utm_medium"), "test");
      // Afmeldknop zit er net als bij een klant bij.
      assert.deepEqual(s.template.components.at(-1), { type: "button", sub_type: "quick_reply", index: "1", parameters: [{ type: "payload", payload: R.OPT_OUT_PAYLOAD }] });
      assert.equal(db.st.links.length, 0); // geen echte doorstuurlink
      assert.equal(db.st.tests.length, 3);
    });
  });

  test("test (keuze): automatisch en Meta weigert de foto meteen (131053) → zelfde bericht zonder foto, net als bij een klant; zelf gekozen = geen terugval", async () => {
    await withWaba(async () => {
      const db = setup(ALL);
      world.metaErrorFor = { drivemax_winkelwagen_korting_v5: { code: 131053, message: "Media upload error" } };
      const r = await send();
      assert.equal(r.ok, true);
      assert.equal(r.version, "v2");
      assert.match(r.note, /drivemax_winkelwagen_korting_v5 werd geweigerd \(131053: foto\/media niet te laden\); daarom zonder foto/);
      assert.deepEqual(world.attempts, ["drivemax_winkelwagen_korting_v5", "drivemax_winkelwagen_korting_v2"]);
      // Elke poging bij Meta is een eigen test (limiet): v5 mislukt, v2 verstuurd.
      assert.deepEqual(db.st.tests.map((t) => [t.template, t.status]), [["drivemax_winkelwagen_korting_v5", "failed"], ["drivemax_winkelwagen_korting_v2", "sent"]]);
      assert.equal(db.st.tests[0].error, "131053: Media upload error");
      assert.equal(r.used, 2);

      world.attempts = [];
      const r2 = await send({ template: "v5" });
      assert.equal(r2.status, 502);
      assert.equal(r2.error, "Meta weigerde het bericht: 131053: foto/media niet te laden");
      assert.deepEqual(world.attempts, ["drivemax_winkelwagen_korting_v5"]);
      assert.equal(db.st.tests.at(-1).status, "failed");
    });
  });

  test("test (niet goedgekeurd): foto geweigerd en de terugval is v1 die niet is goedgekeurd → geen tweede bericht", async () => {
    await withWaba(async () => {
      const db = setup({ drivemax_winkelwagen_korting_v5: "APPROVED", drivemax_winkelwagen_korting: "PENDING" });
      world.metaErrorFor = { drivemax_winkelwagen_korting_v5: { code: 131053, message: "Media upload error" } };
      const r = await send();
      assert.equal(r.status, 502);
      assert.equal(r.ok, false);
      assert.equal(r.templateStatus, "PENDING");
      assert.match(r.error, /^Meta weigerde drivemax_winkelwagen_korting_v5 \(131053: foto\/media niet te laden\)\. Een klant krijgt dan v1 zonder foto, maar die is in beoordeling bij Meta: er ging niets uit\.$/);
      assert.deepEqual(world.attempts, ["drivemax_winkelwagen_korting_v5"]);
      assert.deepEqual(db.st.tests.map((t) => t.status), ["failed"]);
    });
  });

  test("test (limiet): foto geweigerd bij de 10e test → geen poging zonder foto meer (limiet)", async () => {
    await withWaba(async () => {
      const db = setup(ALL);
      for (let i = 0; i < 9; i++) assert.equal((await send({ template: "v3" })).status, 200);
      world.metaErrorFor = { drivemax_winkelwagen_korting_v5: { code: 131053, message: "Media upload error" } };
      world.attempts = [];
      const r = await send();
      assert.equal(r.status, 429);
      assert.equal(r.limited, true);
      assert.match(r.error, /^Meta weigerde drivemax_winkelwagen_korting_v5 \(131053: foto\/media niet te laden\)\. De poging zonder foto is niet gedaan: Limiet bereikt/);
      assert.deepEqual(world.attempts, ["drivemax_winkelwagen_korting_v5"]);
      assert.equal(db.st.tests.length, 10);
    });
  });

  test("test (geen willekeurig nummer): alleen naar een nummer uit Testnummers; anders geweigerd zonder call naar Meta", async () => {
    await withWaba(async () => {
      let db = setup(ALL);
      for (const phone of ["31687654321", "0687654321", "32470123456", "", undefined, null, { x: 1 }]) {
        const r = await send({ phone });
        assert.equal(r.status, 403, String(phone));
        assert.match(r.error, /alleen naar een nummer dat bij Testnummers staat/);
      }
      // Geen testnummers ingesteld: ook niet naar "het eigen nummer" of iets anders.
      db = setup(ALL, { testPhones: [] });
      const r = await send();
      assert.equal(r.status, 400);
      assert.match(r.error, /nog geen testnummer/);
      assert.equal(metaSends(), 0);
      assert.equal(db.st.tests.length, 0);
      // Een tweede testnummer mag wel (staat in de instellingen).
      setup(ALL, { testPhones: [TEST_PHONE, "32470123456"] });
      assert.equal((await send({ phone: "32470123456" })).status, 200);
      assert.equal(world.sends[0].to, "32470123456");
    });
  });

  test("test (limiet): hooguit 10 per uur; de 11e wordt geweigerd zonder call naar Meta; mislukte pogingen tellen mee", async () => {
    await withWaba(async () => {
      const db = setup(ALL);
      world.metaErrorFor = { drivemax_winkelwagen_korting_v2: { code: 132000, message: "Number of parameters does not match" } };
      for (let i = 0; i < 9; i++) assert.equal((await send()).status, 200, `test ${i + 1}`);
      assert.equal((await send({ template: "v2" })).status, 502); // geweigerd door Meta, telt wel
      const before = metaSends();
      const r = await send();
      assert.equal(r.status, 429);
      assert.equal(r.limited, true);
      assert.match(r.error, /^Limiet bereikt: hooguit 10 tests per uur\. Weer mogelijk vanaf \d\d:\d\d\.$/);
      assert.equal(metaSends(), before);
      assert.equal(db.st.tests.length, 10);
      assert.equal(R.TEST_LIMIT_PER_HOUR, 10);
      const o = await R.testOptions();
      assert.deepEqual([o.limit.used, o.limit.max], [10, 10]);
      // Na een uur is er weer ruimte.
      for (const t of db.st.tests) t.at -= 3600001;
      assert.equal((await send()).status, 200);
    });
  });

  test("test (geen statistiek): eigen lijst, geen afkoelperiode voor echte herinneringen, 131050 zet niemand op de afmeldlijst", async () => {
    await withWaba(async () => {
      const db = setup(ALL, { enabled: true, testMode: true, phoneCooldownHours: 24 });
      const r = await send();
      assert.equal(r.ok, true);
      assert.equal(db.st.rows.length, 0); // niets in sent_messages → niet in de cijfers
      assert.equal(db.st.links.length, 0);
      // Een echte herinnering (testmodus) naar hetzelfde nummer gaat gewoon: de test telt niet voor de afkoelperiode.
      checkout({ phone: "06 12345678", lines: [line(PLUGWAVE, 39.95, { kort: "PlugWave" })] });
      const run = await R.runRecovery();
      assert.equal(run.sent, 1);
      assert.equal(run.skipped.cooldown, 0);
      assert.equal(db.st.rows.length, 1);
      // Meta: "wil geen marketing" (131050) bij een test → gewone taal, maar geen afmelding.
      world.metaError = { code: 131050, message: "This recipient has chosen to stop receiving marketing messages" };
      const r2 = await send();
      assert.equal(r2.status, 502);
      assert.equal(r2.error, "Meta weigerde het bericht: 131050: dit nummer heeft marketing van Drivemax uitgezet in WhatsApp");
      assert.equal(db.st.optOuts.size, 0);
      assert.equal(db.st.tests.at(-1).status, "failed");
      // Webhook: een test die later mislukt, krijgt alleen bij de test die status; de echte regel blijft.
      world.metaError = null;
      const r3 = await send();
      await R.handleWebhook({ entry: [{ changes: [{ value: { statuses: [{ id: r3.id, status: "failed", recipient_id: TEST_PHONE, errors: [{ code: 131053 }] }] } }] }] });
      assert.equal(db.st.tests.at(-1).status, "failed");
      assert.equal(db.st.tests.at(-1).error, "131053: foto/media niet te laden");
      assert.equal(db.st.rows[0].status, "sent");
      assert.equal(db.st.rows.length, 1);
      assert.equal(db.st.optOuts.size, 0);
      // Meta meldt later 131050 bij een testbericht: ook dan geen afmelding (wel bij een echte herinnering).
      const r4 = await send();
      await R.handleWebhook({ entry: [{ changes: [{ value: { statuses: [{ id: r4.id, status: "failed", recipient_id: TEST_PHONE, errors: [{ code: 131050 }] }] } }] }] });
      assert.equal(db.st.tests.at(-1).status, "failed");
      assert.equal(db.st.optOuts.size, 0);
      await R.handleWebhook({ entry: [{ changes: [{ value: { statuses: [{ id: db.st.rows[0].wa, status: "failed", recipient_id: TEST_PHONE, errors: [{ code: 131050 }] }] } }] }] });
      assert.equal(db.st.optOuts.get(TEST_PHONE), "whatsapp-instelling");
    });
  });

  test("test (geen statistiek): antwoord op een testbericht wordt als TEST gekoppeld, niet aan een echte winkelwagen", async () => {
    await withWaba(async () => {
      const db = setup(ALL, { enabled: true, testMode: true });
      checkout({ phone: "06 12345678", lines: [line(PLUGWAVE, 39.95, { kort: "PlugWave" })] });
      await R.runRecovery(); // echte herinnering naar hetzelfde nummer
      assert.equal(db.st.rows.length, 1);
      const r = await send({ productId: "gid://shopify/Product/1" });
      const msg = (id, text, context) => ({ entry: [{ changes: [{ value: { messages: [{ from: TEST_PHONE, id, timestamp: String(Math.floor(Date.now() / 1000)), type: "text", text: { body: text }, ...(context ? { context: { id: context } } : {}) }] } }] }] });
      await R.handleWebhook(msg("wamid.IN1", "Ziet er goed uit", r.id));
      assert.equal(db.st.inbound[0].checkout_name, "TEST");
      assert.equal(db.st.inbound[0].product, "DiagMax");
      // Antwoord op de echte herinnering blijft gewoon aan die winkelwagen gekoppeld.
      await R.handleWebhook(msg("wamid.IN2", "Vraagje", db.st.rows[0].wa));
      assert.equal(db.st.inbound[1].checkout_name, db.st.rows[0].checkoutName);
    });
  });

  test("test: korting werkt niet → 'met korting' geweigerd met de reden; 'zonder korting' gaat naar de gewone productpagina", async () => {
    await withWaba(async () => {
      setup(ALL);
      world.discount = discountNode({ status: "EXPIRED" });
      const o = await R.testOptions();
      assert.equal(o.discount.ok, false);
      assert.match(o.discount.reason, /EXPIRED/);
      const r = await send();
      assert.equal(r.status, 409);
      assert.equal(r.discountProblem, true);
      assert.match(r.error, /Kortingscode 20 werkt nu niet \(Status in Shopify: EXPIRED\)/);
      assert.equal(metaSends(), 0);
      const r2 = await send({ withDiscount: false });
      assert.equal(r2.ok, true);
      const s = world.sends[0];
      assert.equal(s.template.name, "drivemax_winkelwagen_v5");
      assert.deepEqual(bodyParams(s), ["Stijn", "PlugWave"]);
      assert.equal(button(s).pathname, "/products/plugwave-2-0");
      assert.equal(button(s).searchParams.get("utm_medium"), "test");
      // Geen code ingesteld: met korting kan niet.
      setup(ALL, { discount: { code: "" } });
      assert.equal((await send()).status, 409);
    });
  });

  test("test: opties voor het dashboard: status per template in gewone taal, alleen actieve producten met foto, PlugWave standaard", async () => {
    await withWaba(async () => {
      setup({ ...V5_PENDING, drivemax_winkelwagen_v2: "REJECTED", drivemax_winkelwagen: undefined, drivemax_winkelwagen_v3: "PAUSED" });
      const o = await R.testOptions();
      assert.deepEqual(o.phones, [{ phone: TEST_PHONE, masked: "3161•••678" }]);
      assert.deepEqual(["v5", "v3", "v2", "v1"].map((k) => o.templates.with[k].label), ["in beoordeling", "goedgekeurd", "goedgekeurd", "goedgekeurd"]);
      assert.deepEqual(["v5", "v3", "v2", "v1"].map((k) => o.templates.without[k].label), ["in beoordeling", "gepauzeerd", "afgekeurd", "nog niet ingediend"]);
      assert.equal(o.templates.with.auto, "v3");
      assert.equal(o.templates.without.auto, "v1");
      assert.equal(o.templates.with.v5.name, "drivemax_winkelwagen_korting_v5");
      assert.deepEqual(o.products.map((p) => p.name), ["DiagMax", "PlugWave"]); // geen cadeau, verzending, zonder foto of concept
      assert.equal(o.defaultProductId, PW);
      assert.ok(o.products.every((p) => p.thumb.startsWith("https://cdn.shopify.com/") && p.thumb.includes("width=120")));
      assert.deepEqual(o.discount, { code: "20", ok: true, percentText: "20", reason: null });
      assert.deepEqual(o.limit, { max: 10, used: 0, resetAt: null });
      assert.deepEqual(o.missing, []);
    });
  });

  test("test: ongeldige keuze, inactief product, product zonder foto of dubbelklik → netjes geweigerd, niets verstuurd", async () => {
    await withWaba(async () => {
      const db = setup(ALL);
      assert.equal((await send({ template: "v4" })).status, 400); // v4 wordt nooit gebruikt
      assert.equal((await send({ template: "v6" })).status, 400);
      assert.equal((await send({ template: undefined })).status, 400);
      assert.equal((await send({ withDiscount: "ja" })).status, 400);
      assert.equal((await send({ productId: "../../admin" })).status, 400);
      assert.equal((await send({ productId: "gid://shopify/Product/6" })).status, 400); // concept
      assert.equal((await send({ productId: "gid://shopify/Product/4" })).status, 400); // geen foto
      assert.equal((await send({ productId: "gid://shopify/Product/3" })).status, 400); // gratis cadeau
      assert.equal((await send({ productId: "gid://shopify/Product/999" })).status, 400); // bestaat niet
      assert.equal(metaSends(), 0);
      const [a, b] = await Promise.all([send(), send()]);
      assert.deepEqual([a.status, b.status], [200, 409]);
      assert.match(b.error, /al een test/);
      assert.equal(metaSends(), 1);
      assert.equal(db.st.tests.length, 1);
    });
  });

  test("test: geen token, telefoonnummer of geheim in de log of in het antwoord", async () => {
    await withWaba(async () => {
      setup(ALL);
      const logs = [];
      const orig = [console.log, console.error];
      console.log = (...a) => logs.push(a.join(" "));
      console.error = (...a) => logs.push(a.join(" "));
      const out = [];
      try {
        world.metaError = { code: 999999, message: "Invalid parameter for +31 6 12345678 with token test-meta-token see https://www.drivemax.nl/discount/20?redirect=x" };
        out.push(await send());
        out.push(await send({ template: "v1", withDiscount: false }));
        world.metaError = null;
        world.metaErrorFor = { drivemax_winkelwagen_korting_v5: { code: 131053, message: "Media 31612345678 test-meta-token" } };
        out.push(await send());
        world.metaUnclear = "netwerk";
        out.push(await send());
      } finally {
        [console.log, console.error] = orig;
      }
      assert.equal(out[0].status, 502);
      assert.match(out[0].error, /^Meta weigerde het bericht: 999999: Invalid parameter for \[nummer\] with token \[geheim\] see \[link\]$/);
      assert.equal(out[3].unclear, true);
      const all = logs.join("\n") + JSON.stringify(out);
      for (const bad of ["31612345678", "612345678", "12345678", "test-meta-token", "test-client-secret", "test-app-secret", "nep-token"]) {
        assert.ok(!all.includes(bad), `${bad} staat in log/antwoord`);
      }
      assert.ok(logs.some((l) => l.includes("TEST drivemax_winkelwagen_korting_v2 verstuurd naar een testnummer")));
    });
  });

  test("test: alleen vanaf het dashboard zelf (Sec-Fetch-Site of Origin = zelfde site), anders geweigerd", () => {
    const { isSameOrigin } = require("./guard");
    const host = "go.drivemax.nl";
    assert.equal(isSameOrigin({ secFetchSite: "same-origin", origin: "https://go.drivemax.nl", host }), true);
    assert.equal(isSameOrigin({ secFetchSite: "cross-site", origin: "https://go.drivemax.nl", host }), false);
    assert.equal(isSameOrigin({ secFetchSite: "same-site", origin: "https://www.drivemax.nl", host }), false);
    assert.equal(isSameOrigin({ secFetchSite: "none", host }), false);
    // Zonder Sec-Fetch-Site (oudere browser): Origin moet dezelfde host zijn.
    assert.equal(isSameOrigin({ origin: "https://go.drivemax.nl", host }), true);
    assert.equal(isSameOrigin({ origin: "https://example.test", host, forwardedHost: "go.drivemax.nl" }), false);
    assert.equal(isSameOrigin({ origin: "https://x.up.railway.app", host: "internal:8080", forwardedHost: "x.up.railway.app" }), true);
    assert.equal(isSameOrigin({ origin: "https://go.drivemax.nl.evil.test", host }), false);
    assert.equal(isSameOrigin({ origin: "null", host }), false);
    assert.equal(isSameOrigin({ origin: "file:///x", host }), false);
    assert.equal(isSameOrigin({ host }), false); // geen Origin en geen Sec-Fetch-Site: weigeren
  });

  test("test: alleen nagebootste adressen (Shopify, Meta-berichten en templatestatus), geen andere call", () => {
    for (const u of world.calls) {
      assert.ok(
        ["https://test-shop.myshopify.com/admin/oauth/access_token", "https://test-shop.myshopify.com/admin/api/2026-10/graphql.json", "https://graph.facebook.com/v26.0/1234567890/messages"].includes(u)
          || u.startsWith("https://graph.facebook.com/v26.0/waba-test/message_templates?name="),
        u
      );
    }
  });
}
