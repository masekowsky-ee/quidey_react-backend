// One paid plan (Pro and Max merged): hasPro / hasMax / hasAssistant and the assistant's allowance on a
// users row, and refreshProUntil keeping pro_until from the subscriptions (max_until cleared).
import { test } from "node:test";
import assert from "node:assert/strict";
import { createRequire } from "node:module";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";
import pg from "pg";
import dotenv from "dotenv";

const require = createRequire(import.meta.url);
const { hasMax, hasPro, hasAssistant, PRO_SQL } = require("../../utils/access.js");
const { assistantMax } = require("../../utils/quota.js");
const { refreshProUntil } = require("../../utils/billing.js");

const DAY = 24 * 60 * 60 * 1000;
const future = new Date(Date.now() + 30 * DAY);
const past = new Date(Date.now() - DAY);

test("hasPro: a gift, a running subscription, an old Max gift or subscription, or an admin", () => {
    for (const account of [{ is_pro: true }, { pro_until: future }, { is_max: true }, { max_until: future }, { is_admin: true }]) {
        assert.equal(hasPro(account), true, JSON.stringify(account));
    }
});

test("hasPro: not for an expired, tester-only or empty account", () => {
    for (const account of [{ pro_until: past }, { max_until: past }, { is_tester: true }, {}, null]) {
        assert.equal(hasPro(account), false, JSON.stringify(account));
    }
});

test("hasMax is hasPro: there is one plan", () => {
    assert.equal(hasMax, hasPro);
    assert.equal(hasMax({ is_pro: true, pro_until: future }), true);
});

test("the assistant: Pro and testers; Pro gets 20 messages a day, a tester without Pro 3", () => {
    assert.equal(hasAssistant({ is_pro: true }), true);
    assert.equal(hasAssistant({ is_tester: true }), true);
    assert.equal(hasAssistant({}), false);
    assert.equal(assistantMax({ is_pro: true }), 20);
    assert.equal(assistantMax({ pro_until: future, is_tester: true }), 20);
    assert.equal(assistantMax({ is_tester: true }), 3);
});

test("PRO_SQL is a users-table condition that counts the old Max fields", () => {
    assert.match(PRO_SQL, /users\.is_pro/);
    assert.match(PRO_SQL, /users\.is_max/);
    assert.match(PRO_SQL, /users\.max_until > now\(\)/);
});

// refreshProUntil against a real database: a throwaway one built from schema.sql (connection from .env
// like migrations.test.mjs), skipped without DB_USER.
dotenv.config({ path: join(dirname(fileURLToPath(import.meta.url)), "..", "..", ".env"), quiet: true });
const NO_DB = !process.env.DB_USER && "no database configured (DB_* in .env)";

test("refreshProUntil: an old running max counts for pro_until, max_until stays empty", { skip: NO_DB }, async () => {
    const conn = (database) => new pg.Client({
        user: process.env.DB_USER, password: process.env.DB_PASSWORD,
        host: process.env.DB_HOST, port: Number(process.env.DB_PORT) || 5432, database,
    });
    const name = `quidey_max053_${process.pid}`;
    const admin = conn("postgres");
    await admin.connect();
    await admin.query(`CREATE DATABASE ${name}`);
    const db = conn(name);
    try {
        await db.connect();
        await db.query(readFileSync(join(dirname(fileURLToPath(import.meta.url)), "..", "..", "schema.sql"), "utf8"));
        await db.query("SET search_path = public");
        const uid = (await db.query("INSERT INTO users (username, password_hash, email) VALUES ('maxu', 'x', 'maxu@example.com') RETURNING id")).rows[0].id;
        const maxEnd = new Date(Date.now() + 20 * DAY);
        const proEnd = new Date(Date.now() - DAY);
        const add = (id, tier, end) => db.query(
            "INSERT INTO subscriptions (user_id, provider, provider_id, plan, tier, status, current_period_end) VALUES ($1, 'stripe', $2, 'monthly', $3, 'active', $4)",
            [uid, id, tier, end]);
        await add("s_max", "max", maxEnd);
        await add("s_pro", "pro", proEnd);
        await refreshProUntil(db, uid);
        let row = (await db.query("SELECT pro_until, max_until FROM users WHERE id = $1", [uid])).rows[0];
        assert.equal(row.max_until, null);
        assert.equal(row.pro_until.getTime(), maxEnd.getTime()); // the later of the two
        // a running pro only
        await db.query("DELETE FROM subscriptions WHERE provider_id = 's_max'");
        const proRunning = new Date(Date.now() + 10 * DAY);
        await add("s_pro2", "pro", proRunning);
        await refreshProUntil(db, uid);
        row = (await db.query("SELECT pro_until, max_until FROM users WHERE id = $1", [uid])).rows[0];
        assert.equal(row.max_until, null);
        assert.equal(row.pro_until.getTime(), proRunning.getTime());
    } finally {
        await db.end().catch(() => {});
        await admin.query(`DROP DATABASE IF EXISTS ${name}`).catch(() => {});
        await admin.end().catch(() => {});
    }
});
