// Selling the one paid plan, Pro (utils/billing.js): the two Stripe prices, the Play product, the tier
// every saved subscription carries, and a purchase of the old Max product counting as Pro. Stripe and
// Google are mocks (billing._deps), so no real payment can happen. The database is a throwaway one built
// from schema.sql (connection from .env like pro-access.test.mjs), skipped without DB_USER.
import { test, before, after, beforeEach } from "node:test";
import assert from "node:assert/strict";
import { createRequire } from "node:module";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";
import pg from "pg";
import dotenv from "dotenv";

const here = dirname(fileURLToPath(import.meta.url));
dotenv.config({ path: join(here, "..", "..", ".env"), quiet: true });
Object.assign(process.env, {
    STRIPE_SECRET_KEY: "sk_test_dummy", STRIPE_WEBHOOK_SECRET: "whsec_dummy",
    STRIPE_PRICE_MONTHLY: "price_pro_m", STRIPE_PRICE_YEARLY: "price_pro_y",
    // an old Max price id in the environment is no price of ours any more
    STRIPE_PRICE_MAX_MONTHLY: "price_max_m",
    PLAY_PRODUCT_ID: "quidey_pro", PLAY_PACKAGE_NAME: "com.quidey.app",
    JWT_SECRET: process.env.JWT_SECRET || "test-secret",
});
const require = createRequire(import.meta.url);
const billing = require("../../utils/billing.js");

const DAY = 24 * 60 * 60 * 1000;
const NO_DB = !process.env.DB_USER && "no database configured (DB_* in .env)";
const secs = (ms) => Math.floor(ms / 1000);

test("planOfPrice maps the two Pro prices and nothing else", () => {
    assert.deepEqual(billing.planOfPrice("price_pro_m"), { tier: "pro", plan: "monthly" });
    assert.deepEqual(billing.planOfPrice("price_pro_y"), { tier: "pro", plan: "yearly" });
    assert.equal(billing.planOfPrice("price_max_m"), null);
    assert.equal(billing.planOfPrice("price_other"), null);
    assert.equal(billing.planOfPrice(undefined), null);
    assert.equal(billing.planOfPrice(""), null);
});

test("saveSubscription refuses a call without a valid tier (it would overwrite the row's tier)", async () => {
    const db = { query: async () => { throw new Error("must not reach the database"); } };
    const base = { userId: 1, provider: "stripe", providerId: "sub_x", plan: "monthly", status: "active", periodEnd: new Date(), cancelAtPeriodEnd: false };
    await assert.rejects(billing.saveSubscription(db, base), /tier/);
    await assert.rejects(billing.saveSubscription(db, { ...base, tier: "gold" }), /tier/);
});

let admin, db, uid, calls;
const dbName = `quidey_probill_${process.pid}`;
const conn = (database) => new pg.Client({
    user: process.env.DB_USER, password: process.env.DB_PASSWORD,
    host: process.env.DB_HOST, port: Number(process.env.DB_PORT) || 5432, database,
});

before(async () => {
    if (NO_DB) return;
    admin = conn("postgres");
    await admin.connect();
    await admin.query(`CREATE DATABASE ${dbName}`);
    db = conn(dbName);
    await db.connect();
    await db.query(readFileSync(join(here, "..", "..", "schema.sql"), "utf8"));
    await db.query("SET search_path = public");
});

after(async () => {
    await db?.end().catch(() => {});
    if (admin) {
        await admin.query(`DROP DATABASE IF EXISTS ${dbName}`).catch(() => {});
        await admin.end().catch(() => {});
    }
});

// a stripe subscription object as Stripe sends / returns it
const stripeSub = (id, priceId, extra = {}) => ({
    id, status: "active", customer: "cus_1", metadata: { userId: String(uid) }, cancel_at_period_end: false,
    items: { data: [{ id: `si_${id}`, price: { id: priceId }, current_period_end: secs(Date.now() + 30 * DAY) }] }, ...extra,
});

beforeEach(async () => {
    if (NO_DB) return;
    await db.query("DELETE FROM subscriptions");
    await db.query("DELETE FROM users");
    uid = (await db.query("INSERT INTO users (username, password_hash, email, stripe_customer_id) VALUES ('maxb', 'x', 'maxb@example.com', 'cus_1') RETURNING id")).rows[0].id;
    calls = { stripeUpdate: [], stripeCheckout: [], stripeCustomer: [], play: [] };
    let current = {};
    billing._deps.stripe = {
        webhooks: { constructEvent: (body) => JSON.parse(body) },
        subscriptions: {
            retrieve: async (id) => current[id],
            update: async (id, params) => {
                calls.stripeUpdate.push([id, params]);
                const sub = structuredClone(current[id]);
                if (params.items) sub.items.data[0].price = { id: params.items[0].price };
                if ("cancel_at_period_end" in params) sub.cancel_at_period_end = params.cancel_at_period_end;
                current[id] = sub;
                return sub;
            },
        },
        checkout: { sessions: { create: async (p) => { calls.stripeCheckout.push(p); return { url: "https://checkout.test/x" }; } } },
        customers: { create: async (p) => { calls.stripeCustomer.push(p); return { id: "cus_1" }; } },
    };
    billing._deps.stripe.__serve = (sub) => { current[sub.id] = sub; };
    billing._deps.stripe.__has = (id) => id in current;
    billing._deps.playRequest = async (method, url) => {
        calls.play.push([method, url]);
        return billing._deps.playAnswers.get(url.replace(/.*tokens\//, "").replace(/:.*/, "")) ?? {};
    };
    billing._deps.playAnswers = new Map();
});

const row = async (provider, providerId) => (await db.query("SELECT * FROM subscriptions WHERE provider = $1 AND provider_id = $2", [provider, providerId])).rows[0];
const user = async () => (await db.query("SELECT pro_until, max_until FROM users WHERE id = $1", [uid])).rows[0];
// Stripe knows the subscription: unless a test served its state already, the event carries it
const webhook = (type, object) => {
    if (!billing._deps.stripe.__has(object.id)) billing._deps.stripe.__serve(object);
    return billing.stripeWebhook(db, JSON.stringify({ type, data: { object } }), "sig");
};

test("a Stripe webhook saves tier pro and sets pro_until", { skip: NO_DB }, async () => {
    assert.equal(await webhook("customer.subscription.created", stripeSub("sub_p", "price_pro_m")), uid);
    const saved = await row("stripe", "sub_p");
    assert.equal(saved.tier, "pro");
    assert.equal(saved.plan, "monthly");
    const u = await user();
    assert.ok(u.pro_until);
    assert.equal(u.max_until, null);
});

const playPurchase = (productId, extra = {}) => ({
    subscriptionState: "SUBSCRIPTION_STATE_ACTIVE",
    acknowledgementState: "ACKNOWLEDGEMENT_STATE_ACKNOWLEDGED",
    lineItems: [{ productId, expiryTime: new Date(Date.now() + 30 * DAY).toISOString(), offerDetails: { basePlanId: "yearly" }, autoRenewingPlan: { autoRenewEnabled: true } }],
    ...extra,
});

test("a Play purchase of quidey_pro saves tier pro; an unknown product is refused", { skip: NO_DB }, async () => {
    billing._deps.playAnswers.set("tok_pro_000001", playPurchase("quidey_pro"));
    assert.equal(await billing.savePlayPurchase(db, "tok_pro_000001", uid), uid);
    assert.equal((await row("play", "tok_pro_000001")).tier, "pro");
    assert.ok((await user()).pro_until);
    billing._deps.playAnswers.set("tok_bad_000001", playPurchase("something_else"));
    await assert.rejects(billing.savePlayPurchase(db, "tok_bad_000001", uid), { status: 400 });
});

test("a purchase of the old quidey_max still gives Pro and is acknowledged with its own product", { skip: NO_DB }, async () => {
    billing._deps.playAnswers.set("tok_max_000001", playPurchase("quidey_max", { acknowledgementState: "ACKNOWLEDGEMENT_STATE_PENDING" }));
    await billing.savePlayPurchase(db, "tok_max_000001", uid);
    assert.ok(calls.play.some(([m, url]) => m === "POST" && url.includes("/subscriptions/quidey_max/tokens/tok_max_000001:acknowledge")));
    // a notification for the same token keeps it
    const data = Buffer.from(JSON.stringify({ packageName: "com.quidey.app", subscriptionNotification: { purchaseToken: "tok_max_000001" } })).toString("base64");
    await billing.playNotification(db, { message: { data } });
    const status = await billing.proStatus(db, uid);
    assert.equal(status.active, true);
    assert.equal(status.subscription.plan, "yearly");
    assert.equal((await user()).max_until, null);
});

test("a Play plan change or resubscribe (linkedPurchaseToken) marks the old purchase replaced; Pro runs on the new one", { skip: NO_DB }, async () => {
    billing._deps.playAnswers.set("tok_pro_000002", playPurchase("quidey_pro", { lineItems: [{ productId: "quidey_pro", expiryTime: new Date(Date.now() + 5 * DAY).toISOString(), offerDetails: { basePlanId: "monthly" }, autoRenewingPlan: { autoRenewEnabled: true } }] }));
    await billing.savePlayPurchase(db, "tok_pro_000002", uid);
    billing._deps.playAnswers.set("tok_pro_000003", playPurchase("quidey_pro", { linkedPurchaseToken: "tok_pro_000002" }));
    await billing.savePlayPurchase(db, "tok_pro_000003", uid);
    assert.equal((await row("play", "tok_pro_000002")).status, "replaced");
    const fresh = await row("play", "tok_pro_000003");
    assert.equal(fresh.status, "active");
    assert.equal(fresh.plan, "yearly");
    assert.equal((await user()).pro_until.getTime(), fresh.current_period_end.getTime());
    const status = await billing.proStatus(db, uid);
    assert.equal(status.active, true);
    assert.equal(status.subscription.plan, "yearly");
});

test("a Stripe webhook saves what Stripe says now, not the event's stale payload", { skip: NO_DB }, async () => {
    billing._deps.stripe.__serve(stripeSub("sub_now", "price_pro_y", { cancel_at_period_end: true }));
    // a late, retried event still describes the subscription before it was cancelled, on the monthly price
    await webhook("customer.subscription.updated", stripeSub("sub_now", "price_pro_m", { cancel_at_period_end: false }));
    const saved = await row("stripe", "sub_now");
    assert.equal(saved.cancel_at_period_end, true);
    assert.equal(saved.plan, "yearly");
    // a subscription Stripe no longer knows keeps the payload
    billing._deps.stripe.subscriptions.retrieve = async () => { throw Object.assign(new Error("gone"), { code: "resource_missing" }); };
    await webhook("customer.subscription.deleted", stripeSub("sub_gone", "price_pro_m", { status: "canceled" }));
    assert.equal((await row("stripe", "sub_gone")).status, "canceled");
});

test("a Stripe checkout sells Pro at the chosen plan's price; a tier in the call changes nothing", { skip: NO_DB }, async () => {
    assert.deepEqual(await billing.stripeCheckout(db, { userId: uid, plan: "monthly", language: "de", frontendUrl: "https://app.test" }), { url: "https://checkout.test/x" });
    await billing.stripeCheckout(db, { userId: uid, tier: "max", plan: "yearly", language: "en", frontendUrl: "https://app.test" });
    assert.deepEqual(calls.stripeCheckout.map((c) => c.line_items[0].price), ["price_pro_m", "price_pro_y"]);
    assert.equal(calls.stripeCheckout[0].subscription_data.metadata.userId, String(uid));
    assert.match(calls.stripeCheckout[1].custom_text.submit.message, /^Quidey Pro /);
    assert.equal(calls.stripeUpdate.length, 0);
    await assert.rejects(billing.stripeCheckout(db, { userId: uid, plan: "weekly", language: "de", frontendUrl: "https://app.test" }), /No Stripe price/);
});

test("proStatus: no tier, no Max fields; the current subscription's plan", { skip: NO_DB }, async () => {
    let status = await billing.proStatus(db, uid);
    assert.equal(status.active, false);
    assert.equal(status.subscription, null);
    await webhook("customer.subscription.created", stripeSub("sub_s1", "price_pro_y"));
    status = await billing.proStatus(db, uid);
    assert.equal(status.active, true);
    assert.equal(status.subscription.plan, "yearly");
    for (const gone of ["tier", "maxUntil", "stripeMax", "paymentPastDue"]) assert.equal(gone in status, false, gone);
});

test("a gifted old Max counts as Pro in proStatus", { skip: NO_DB }, async () => {
    await db.query("UPDATE users SET is_max = true WHERE id = $1", [uid]);
    const status = await billing.proStatus(db, uid);
    assert.equal(status.active, true);
    assert.equal(status.gift, true);
});
