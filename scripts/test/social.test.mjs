// Friends and rankings (progress.js) against a real PostgreSQL: the friend requests, and who shows up
// in the ranking among friends (show_in_rankings, not show_stats). Own throwaway database and server like api.test.mjs; skipped without DB_USER.
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";
import net from "node:net";
import pg from "pg";
import dotenv from "dotenv";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..", "..");
dotenv.config({ path: join(ROOT, ".env"), quiet: true });

const NO_DB = !process.env.DB_USER && "no database configured (DB_* in .env)";
const DB = `quidey_social_${process.pid}`;
const PW = "Sup3r-secret-pass!";
const conn = (database) => ({
    user: process.env.DB_USER, password: process.env.DB_PASSWORD,
    host: process.env.DB_HOST, port: Number(process.env.DB_PORT) || 5432, database,
});
let server, API, db, ann, ben, cat;

const freePort = () => new Promise((resolve) => {
    const s = net.createServer().listen(0, () => { const { port } = s.address(); s.close(() => resolve(port)); });
});
async function call(method, path, body, token) {
    const res = await fetch(API + path, {
        method,
        headers: { "Content-Type": "application/json", ...(token ? { Authorization: `Bearer ${token}` } : {}) },
        body: body ? JSON.stringify(body) : undefined,
    });
    let data = null;
    try { data = await res.json(); } catch { /* empty body */ }
    return { status: res.status, data };
}
async function member(username) {
    const r = await call("POST", "/api/register", {
        username, display_name: username, email: `${username}@example.com`, password: PW,
        birth_date: "1995-05-05", accept_terms: true, accept_privacy: true, confirm_age: true,
    });
    assert.equal(r.status, 201, JSON.stringify(r.data));
    await db.query("UPDATE users SET email_verified = true, is_pro = true WHERE username = $1", [username]);
    const login = await call("POST", "/api/login", { username, password: PW });
    return { id: r.data.id, token: login.data.token };
}

before(async () => {
    if (NO_DB) return;
    const admin = new pg.Client(conn("postgres"));
    await admin.connect();
    await admin.query(`CREATE DATABASE ${DB}`);
    await admin.end();
    db = new pg.Client(conn(DB));
    await db.connect();
    await db.query(readFileSync(join(ROOT, "schema.sql"), "utf8"));
    await db.query("SET search_path = public");
    const port = await freePort();
    API = `http://localhost:${port}`;
    let log = "";
    server = spawn(process.execPath, ["index.js"], {
        cwd: ROOT,
        env: {
            ...process.env, DB_NAME: DB, PORT: String(port), SMTP_HOST: "", CONTACT_TO: "owner@example.com",
            RATE_LIMIT_REGISTER: "1000", RATE_LIMIT_AUTH: "1000", RATE_LIMIT_API: "10000",
            VAPID_PUBLIC_KEY: "", VAPID_PRIVATE_KEY: "", FIREBASE_SERVICE_ACCOUNT_FILE: "", STRIPE_SECRET_KEY: "",
            PLAY_SERVICE_ACCOUNT_FILE: "", ACCESS_MODE: "beta", ANTHROPIC_API_KEY: "",
        },
    });
    server.stdout.on("data", (c) => { log += c; });
    server.stderr.on("data", (c) => { log += c; });
    for (let i = 0; i < 100 && !log.includes("Server running"); i++) await new Promise((r) => setTimeout(r, 100));
    assert.ok(log.includes("Server running"), `server did not start:\n${log}`);
    ann = await member("annsoc");
    ben = await member("bensoc");
    cat = await member("catsoc");
});

after(async () => {
    server?.kill();
    await db?.end();
    if (NO_DB) return;
    const admin = new pg.Client(conn("postgres"));
    await admin.connect();
    await admin.query(`DROP DATABASE IF EXISTS ${DB} WITH (FORCE)`);
    await admin.end();
});

const befriend = async (a, b) => {
    const req = await call("POST", "/api/friends/requests", { username: b.name }, a.token);
    assert.equal(req.status, 201, JSON.stringify(req.data));
    const ok = await call("POST", `/api/friends/requests/${req.data.request.id}/accept`, null, b.token);
    assert.equal(ok.status, 200, JSON.stringify(ok.data));
};
const names = async (who) => (await call("GET", "/api/progress/friends", null, who.token)).data.ranking.map((r) => r.user.username);

test("friend requests need a login and a real, other user", { skip: NO_DB }, async () => {
    assert.equal((await call("GET", "/api/friends")).status, 401);
    assert.equal((await call("POST", "/api/friends/requests", { username: "nobody-here" }, ann.token)).status, 404);
    assert.equal((await call("POST", "/api/friends/requests", { username: "annsoc" }, ann.token)).status >= 400, true);
});

test("the ranking has me and my friends; hiding from rankings is separate from hiding statistics", { skip: NO_DB }, async () => {
    ann.name = "annsoc"; ben.name = "bensoc"; cat.name = "catsoc";
    await befriend(ann, ben);
    await befriend(ann, cat);
    assert.deepEqual((await names(ann)).sort(), ["annsoc", "bensoc", "catsoc"], "on by default");

    // hiding the statistics on the profile no longer hides from the ranking
    assert.equal((await call("PUT", "/api/profile", { showStats: false }, ben.token)).status, 200);
    assert.ok((await names(ann)).includes("bensoc"));

    assert.equal((await call("PUT", "/api/profile", { showInRankings: false }, ben.token)).status, 200);
    assert.deepEqual((await names(ann)).sort(), ["annsoc", "catsoc"]);
    const own = await call("GET", "/api/progress/friends", null, ben.token);
    assert.ok(own.data.ranking.some((r) => r.me), "I always see myself");
    assert.equal((await call("GET", "/api/profile", null, ben.token)).data.showInRankings, false);

    assert.equal((await call("PUT", "/api/profile", { showInRankings: "no" }, ben.token)).status, 400);
    assert.equal((await call("PUT", "/api/profile", { showInRankings: true }, ben.token)).status, 200);
    assert.ok((await names(ann)).includes("bensoc"));
});

test("whoever hid their statistics before stays hidden from rankings (migration 062)", { skip: NO_DB }, async () => {
    await db.query("ALTER TABLE users DROP COLUMN show_in_rankings");
    await db.query("UPDATE users SET show_stats = (username <> 'catsoc')");
    await db.query(readFileSync(join(ROOT, "migrations", "062_show_in_rankings.sql"), "utf8"));
    await db.query(readFileSync(join(ROOT, "migrations", "062_show_in_rankings.sql"), "utf8")); // again: nothing changes
    const rows = (await db.query("SELECT username, show_in_rankings FROM users WHERE username LIKE '%soc' ORDER BY username")).rows;
    assert.deepEqual(rows.map((r) => [r.username, r.show_in_rankings]), [["annsoc", true], ["bensoc", true], ["catsoc", false]]);
});
