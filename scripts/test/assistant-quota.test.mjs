// The assistant's daily allowance (20 a day, quota kind `assistant`) and its token totals
// (utils/quota.js, migration 054). The database is a throwaway one built from schema.sql
// (connection from .env like max-billing.test.mjs), skipped without DB_USER.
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
const require = createRequire(import.meta.url);
const quota = require("../../utils/quota.js");

const NO_DB = !process.env.DB_USER && "no database configured (DB_* in .env)";
let admin, db, uid;
const dbName = `quidey_asstquota_${process.pid}`;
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

beforeEach(async () => {
    if (NO_DB) return;
    await db.query("DELETE FROM users");
    uid = (await db.query("INSERT INTO users (username, password_hash, email) VALUES ('aq', 'x', 'aq@example.com') RETURNING id")).rows[0].id;
});

test("twenty assistant messages a day, the twenty-first is refused", { skip: NO_DB }, async () => {
    assert.equal(quota.DAILY.assistant, 20);
    for (let i = 1; i <= 20; i++) {
        const r = await quota.take(db, uid, "assistant");
        assert.equal(r.ok, true);
        assert.equal(r.used, i);
    }
    const over = await quota.take(db, uid, "assistant");
    assert.equal(over.ok, false);
    assert.equal(over.max, 20);
    assert.equal(over.used, 20);
});

test("giveBack restores one", { skip: NO_DB }, async () => {
    let last;
    for (let i = 0; i < 20; i++) last = await quota.take(db, uid, "assistant");
    assert.equal((await quota.take(db, uid, "assistant")).ok, false);
    await quota.giveBack(db, uid, "assistant", last.day);
    const again = await quota.take(db, uid, "assistant");
    assert.equal(again.ok, true);
    assert.equal(again.used, 20);
});

test("the assistant allowance is separate from scan", { skip: NO_DB }, async () => {
    await quota.take(db, uid, "assistant");
    assert.equal((await quota.take(db, uid, "scan")).used, 1);
});

test("recordUsage adds up tokens and calls", { skip: NO_DB }, async () => {
    const { day } = await quota.take(db, uid, "assistant");
    await quota.recordUsage(db, uid, day, { inputTokens: 100, outputTokens: 40 });
    await quota.recordUsage(db, uid, day, { inputTokens: 50, outputTokens: 10 });
    const { rows } = await db.query("SELECT calls, input_tokens::int AS i, output_tokens::int AS o FROM assistant_usage WHERE user_id = $1", [uid]);
    assert.deepEqual(rows, [{ calls: 2, i: 150, o: 50 }]);
});

test("status includes assistant", { skip: NO_DB }, async () => {
    assert.deepEqual((await quota.status(db, uid)).assistant, { used: 0, max: 20 });
    await quota.take(db, uid, "assistant");
    assert.deepEqual((await quota.status(db, uid)).assistant, { used: 1, max: 20 });
});

test("forgetOldDays removes old assistant_usage rows and keeps recent ones", { skip: NO_DB }, async () => {
    await db.query("INSERT INTO assistant_usage (user_id, day, calls, input_tokens, output_tokens) VALUES ($1, current_date - 30, 1, 1, 1), ($1, current_date, 1, 1, 1)", [uid]);
    await quota.forgetOldDays(db);
    assert.equal((await db.query("SELECT 1 FROM assistant_usage WHERE user_id = $1", [uid])).rowCount, 1);
});

// "Plan an exam" (kind exam_plan): free accounts 3 a calendar month, Pro 10 a day
test("free: three exam plans a month, counted over the month's days", { skip: NO_DB }, async () => {
    const free = { is_pro: false };
    const first = await quota.takeExamPlan(db, free, uid);
    assert.deepEqual([first.ok, first.used, first.max, first.period], [true, 1, 3, "month"]);
    assert.ok(new Date(first.resetsAt) > new Date());
    // an earlier day of this month (when today isn't the 1st) counts too
    const { rows: [{ earlier }] } = await db.query("SELECT CASE WHEN extract(day FROM $1::date) > 1 THEN $1::date - 1 ELSE $1::date END AS earlier", [first.day]);
    if (earlier.getTime() !== first.day.getTime()) {
        await db.query("INSERT INTO daily_quota (user_id, day, kind, used) VALUES ($1, $2, 'exam_plan', 1)", [uid, earlier]);
    } else {
        await quota.takeExamPlan(db, free, uid);
    }
    assert.equal((await quota.takeExamPlan(db, free, uid)).used, 3);
    const over = await quota.takeExamPlan(db, free, uid);
    assert.deepEqual([over.ok, over.used], [false, 3]);
    assert.deepEqual(await quota.examPlanStatus(db, free, uid), { used: 3, max: 3, period: "month", resetsAt: over.resetsAt });
    await quota.giveBack(db, uid, "exam_plan", over.day);
    assert.equal((await quota.takeExamPlan(db, free, uid)).ok, true);
});

test("a day of last month doesn't count; two at once can't both get the last one", { skip: NO_DB }, async () => {
    await db.query("INSERT INTO daily_quota (user_id, day, kind, used) VALUES ($1, (now() - interval '40 days')::date, 'exam_plan', 3)", [uid]);
    const free = { is_pro: false };
    await quota.takeExamPlan(db, free, uid);
    await quota.takeExamPlan(db, free, uid);
    const pool = new pg.Pool({ user: process.env.DB_USER, password: process.env.DB_PASSWORD, host: process.env.DB_HOST, port: Number(process.env.DB_PORT) || 5432, database: dbName, max: 5 });
    try {
        const results = await Promise.all(Array.from({ length: 5 }, () => quota.takeExamPlan(pool, free, uid)));
        assert.equal(results.filter((r) => r.ok).length, 1);
    } finally {
        await pool.end();
    }
});

test("a row of a later day this month (time zone changed) counts too", { skip: NO_DB }, async () => {
    const free = { is_pro: false };
    const first = await quota.takeExamPlan(db, free, uid);
    // another day of this month than today, after it when there is one
    const { rows: [{ other }] } = await db.query(`SELECT CASE WHEN $1::date + 1 < (date_trunc('month', $1::date) + interval '1 month')::date
        THEN $1::date + 1 ELSE date_trunc('month', $1::date)::date END AS other`, [first.day]);
    await db.query("INSERT INTO daily_quota (user_id, day, kind, used) VALUES ($1, $2, 'exam_plan', 2)", [uid, other]);
    const over = await quota.takeExamPlan(db, free, uid);
    assert.deepEqual([over.ok, over.used], [false, 3]);
    assert.equal((await quota.examPlanStatus(db, free, uid)).used, 3);
});

test("Pro: ten exam plans a day", { skip: NO_DB }, async () => {
    const pro = { is_pro: true };
    for (let i = 1; i <= 10; i++) assert.equal((await quota.takeExamPlan(db, pro, uid)).ok, true);
    const over = await quota.takeExamPlan(db, pro, uid);
    assert.deepEqual([over.ok, over.max, over.period], [false, 10, "day"]);
    assert.deepEqual(await quota.examPlanStatus(db, pro, uid), { used: 10, max: 10, period: "day", resetsAt: over.resetsAt });
});

test("forgetOldDays keeps a month of exam plans", { skip: NO_DB }, async () => {
    await db.query(`INSERT INTO daily_quota (user_id, day, kind, used) VALUES
        ($1, (now() - interval '20 days')::date, 'exam_plan', 1), ($1, (now() - interval '20 days')::date, 'scan', 1),
        ($1, (now() - interval '40 days')::date, 'exam_plan', 1)`, [uid]);
    await quota.forgetOldDays(db);
    const { rows } = await db.query("SELECT kind, (now()::date - day) AS age FROM daily_quota WHERE user_id = $1", [uid]);
    assert.deepEqual(rows.map((r) => r.kind), ["exam_plan"]);
});
