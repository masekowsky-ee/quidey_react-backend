// The tasks routes (/api/tasks) against a real PostgreSQL: create, validate, list, update, delete,
// who may see what, and the study info on a planned session. Own throwaway database and server like
// api.test.mjs; skipped without DB_USER.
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
const DB = `quidey_tasks_${process.pid}`;
const PW = "Sup3r-secret-pass!";
const conn = (database) => ({
    user: process.env.DB_USER, password: process.env.DB_PASSWORD,
    host: process.env.DB_HOST, port: Number(process.env.DB_PORT) || 5432, database,
});
let server, API, db, ann, ben;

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
    ann = await member("annt");
    ben = await member("bent");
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

test("the routes need a signed-in member", { skip: NO_DB }, async () => {
    assert.equal((await call("GET", "/api/tasks")).status, 401);
    assert.equal((await call("POST", "/api/tasks", { name: "x" })).status, 401);
});

test("create validates the input and returns the task", { skip: NO_DB }, async () => {
    for (const bad of [{ name: "" }, { name: "x", due: "31.02.2026" }, { name: "x", prio: 5000 }, { name: "x", due_time: "09:00" }]) {
        const r = await call("POST", "/api/tasks", bad, ann.token);
        assert.equal(r.status, 400, JSON.stringify(bad));
    }
    const ok = await call("POST", "/api/tasks", { name: " Lesen ", due: "2030-05-01", prio: 70, duration_minutes: 25 }, ann.token);
    assert.equal(ok.status, 201, JSON.stringify(ok.data));
    assert.equal(ok.data.name, "Lesen");
    assert.equal(ok.data.prio, 70);
    assert.equal(ok.data.done, false);
    assert.equal(ok.data.goal_part_id, null);
    assert.equal(ok.data.study, null);
});

test("update and delete work for the owner; the list holds only my tasks", { skip: NO_DB }, async () => {
    const task = (await call("POST", "/api/tasks", { name: "Putzen", due: "2030-05-02", prio: 50 }, ann.token)).data;
    const put = await call("PUT", `/api/tasks/${task.id}`, { ...task, name: "Aufräumen", done: true }, ann.token);
    assert.equal(put.status, 200, JSON.stringify(put.data));
    assert.equal(put.data.name, "Aufräumen");
    assert.equal(put.data.done, true);
    assert.ok(put.data.completed_at);

    assert.equal((await call("PUT", `/api/tasks/${task.id}`, { ...task, name: "Mine" }, ben.token)).status, 404);
    assert.equal((await call("DELETE", `/api/tasks/${task.id}`, null, ben.token)).status, 404);
    assert.ok((await call("GET", "/api/tasks", null, ann.token)).data.some((t) => t.id === task.id));
    assert.ok(!(await call("GET", "/api/tasks", null, ben.token)).data.some((t) => t.id === task.id));

    assert.equal((await call("DELETE", `/api/tasks/${task.id}`, null, ann.token)).status, 200);
    assert.ok(!(await call("GET", "/api/tasks", null, ann.token)).data.some((t) => t.id === task.id));
    assert.equal((await call("DELETE", "/api/tasks/abc", null, ann.token)).status, 404);
});

test("a planned study session carries its subject, goal and exam date", { skip: NO_DB }, async () => {
    const subject = (await db.query("INSERT INTO subjects (user_id, name, emoji, color) VALUES ($1, 'Statistik', '📊', 'blue') RETURNING id", [ann.id])).rows[0];
    const goal = (await db.query("INSERT INTO goals (user_id, subject_id, kind, name, due) VALUES ($1, $2, 'exam', 'Klausur', '2030-07-01') RETURNING id", [ann.id, subject.id])).rows[0];
    const part = (await db.query("INSERT INTO goal_parts (goal_id, name, estimate_minutes) VALUES ($1, 'Thema 1', 90) RETURNING id", [goal.id])).rows[0];
    const task = (await call("POST", "/api/tasks", { name: "Thema 1", due: "2030-06-01", duration_minutes: 45 }, ann.token)).data;
    await db.query("UPDATE tasks SET goal_part_id = $1 WHERE id = $2", [part.id, task.id]);

    const mine = (await call("GET", "/api/tasks", null, ann.token)).data.find((t) => t.id === task.id);
    assert.equal(mine.goal_part_id, part.id);
    assert.deepEqual(
        { ...mine.study, goalShape: undefined },
        { goalId: goal.id, goalName: "Klausur", partName: "Thema 1", subjectName: "Statistik", subjectEmoji: "📊", subjectColor: "blue", goalShape: undefined, goalDue: "2030-07-01", goalActive: true },
    );
});
