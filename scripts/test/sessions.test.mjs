// Shared sessions (/api/shared-sessions) against a real PostgreSQL: start, invite only friends,
// join, tasks and booked time, who may do what, end and delete. Own throwaway database and server
// like api.test.mjs; skipped without DB_USER.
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
const DB = `quidey_sessions_${process.pid}`;
const PW = "Sup3r-secret-pass!";
const conn = (database) => ({
    user: process.env.DB_USER, password: process.env.DB_PASSWORD,
    host: process.env.DB_HOST, port: Number(process.env.DB_PORT) || 5432, database,
});
let server, API, db, ann, ben, cleo;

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
    ann = await member("annses");
    ben = await member("benses");
    cleo = await member("cleoses");
    const asked = await call("POST", "/api/friends/requests", { username: "benses" }, ann.token);
    await call("POST", `/api/friends/requests/${asked.data.request.id}/accept`, null, ben.token);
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

const base = "/api/shared-sessions";
const sessionOf = async (who, id) => (await call("GET", `${base}/${id}`, null, who.token));

test("the routes need a signed-in member", { skip: NO_DB }, async () => {
    assert.equal((await call("GET", base)).status, 401);
    assert.equal((await call("POST", base, { name: "x" })).status, 401);
});

test("a session is started with a name; only friends are invited and see it after joining", { skip: NO_DB }, async () => {
    assert.equal((await call("POST", base, { name: "  " }, ann.token)).data.code, "NAME_REQUIRED");
    const r = await call("POST", base, { name: "Lerngruppe", friendIds: [ben.id, cleo.id] }, ann.token);
    assert.equal(r.status, 201, JSON.stringify(r.data));
    const id = r.data.id;
    assert.equal(r.data.isOwner, true);
    assert.deepEqual(r.data.people.map((p) => [p.user.id, p.status]).sort(), [[ann.id, "joined"], [ben.id, "invited"]].sort(), "cleo is no friend");

    assert.deepEqual((await call("GET", base, null, ben.token)).data.invites.map((s) => s.id), [id]);
    assert.equal((await sessionOf(ben, id)).status, 404, "an invite isn't a seat yet");
    assert.equal((await sessionOf(cleo, id)).status, 404);
    assert.equal((await call("POST", `${base}/${id}/join`, null, cleo.token)).data.code, "INVITE_NOT_FOUND");
    assert.equal((await call("POST", `${base}/${id}/join`, null, ben.token)).status, 200);
    assert.deepEqual((await call("GET", base, null, ben.token)).data.sessions.map((s) => s.id), [id]);
    assert.equal((await sessionOf(ben, id)).data.isOwner, false);
});

test("members add tasks and book their time; only the owner renames, ends and deletes", { skip: NO_DB }, async () => {
    const id = (await call("POST", base, { name: "Projekt", friendIds: [ben.id] }, ann.token)).data.id;
    await call("POST", `${base}/${id}/join`, null, ben.token);

    assert.equal((await call("POST", `${base}/${id}/tasks`, { name: "" }, ben.token)).data.code, "NAME_REQUIRED");
    let r = await call("POST", `${base}/${id}/tasks`, { name: "Folien" }, ben.token);
    assert.equal(r.status, 201, JSON.stringify(r.data));
    const task = r.data.tasks.find((t) => t.name === "Folien");
    assert.equal(task.addedBy.id, ben.id);
    assert.equal((await call("POST", `${base}/${id}/tasks`, { name: "x" }, cleo.token)).status, 404, "not a member");

    r = await call("POST", `${base}/${id}/activity`, { currentTaskId: task.id, time: { taskId: task.id, ms: 2000 } }, ben.token);
    assert.equal(r.status, 200, JSON.stringify(r.data));
    assert.equal(r.data.tasks.find((t) => t.id === task.id).totalMs, 2000);
    // more than has passed since the last report is not believed
    r = await call("POST", `${base}/${id}/activity`, { currentTaskId: task.id, time: { taskId: task.id, ms: 240000 } }, ben.token);
    assert.ok(r.data.tasks.find((t) => t.id === task.id).totalMs < 20000);
    assert.equal((await call("POST", `${base}/${id}/activity`, { time: { taskId: task.id, ms: -1 } }, ben.token)).data.code, "INVALID_TIME");

    assert.equal((await call("PATCH", `${base}/${id}`, { name: "Meins" }, ben.token)).data.code, "NOT_OWNER");
    assert.equal((await call("PATCH", `${base}/${id}`, { name: "Projekt B" }, ann.token)).data.name, "Projekt B");
    assert.equal((await call("DELETE", `${base}/${id}/members/me`, null, ann.token)).data.code, "OWNER_CANNOT_LEAVE");
    assert.equal((await call("POST", `${base}/${id}/end`, null, ben.token)).data.code, "NOT_OWNER");
    r = await call("POST", `${base}/${id}/end`, null, ann.token);
    assert.ok(r.data.endedAt);
    assert.equal((await call("POST", `${base}/${id}/tasks`, { name: "Spät" }, ben.token)).data.code, "SESSION_ENDED");
    assert.equal((await sessionOf(ben, id)).data.tasks.length, 1, "an ended session stays visible");

    assert.equal((await call("DELETE", `${base}/${id}`, null, ben.token)).status, 404);
    assert.equal((await call("DELETE", `${base}/${id}`, null, ann.token)).status, 200);
    assert.equal((await sessionOf(ann, id)).status, 404);
});

test("a member can leave; then the session is gone for them", { skip: NO_DB }, async () => {
    const id = (await call("POST", base, { name: "Kurz", friendIds: [ben.id] }, ann.token)).data.id;
    await call("POST", `${base}/${id}/join`, null, ben.token);
    assert.equal((await call("DELETE", `${base}/${id}/members/me`, null, ben.token)).status, 200);
    assert.equal((await sessionOf(ben, id)).status, 404);
    assert.ok(!(await call("GET", base, null, ben.token)).data.sessions.some((s) => s.id === id));
});
