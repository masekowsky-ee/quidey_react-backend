// Collections as the workspace, one per subject (collections.js, utils/subjects.js) against a real
// PostgreSQL: a subject brings its collection, keeps it in step, and the collection shows the
// subject's goals and planned tasks. Own throwaway database and server like api.test.mjs; skipped without DB_USER.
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
const DB = `quidey_collections_${process.pid}`;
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
    ann = await member("anncol");
    ben = await member("bencol");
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

const subjectCollection = async (who, subjectId) =>
    (await call("GET", "/api/tester/collections", null, who.token)).data.find((c) => c.subjectId === subjectId);

test("a new subject brings its collection, which follows its name, emoji and colour", { skip: NO_DB }, async () => {
    const subject = (await call("POST", "/api/tester/study/subjects", { name: "Chemie", emoji: "🧪", color: "green" }, ann.token)).data;
    let col = await subjectCollection(ann, subject.id);
    assert.ok(col, "made with the subject");
    assert.deepEqual([col.name, col.emoji, col.color, col.items, col.goals, col.plannedTaskIds], ["Chemie", "🧪", "green", [], [], []]);
    assert.equal(await subjectCollection(ben, subject.id), undefined, "nobody else's");

    // a name taken already: neither subject nor collection
    const before = (await call("GET", "/api/tester/collections", null, ann.token)).data.length;
    assert.equal((await call("POST", "/api/tester/study/subjects", { name: "chemie" }, ann.token)).data.code, "subject_exists");
    assert.equal((await call("GET", "/api/tester/collections", null, ann.token)).data.length, before);

    await call("PATCH", `/api/tester/study/subjects/${subject.id}`, { name: "Organische Chemie", color: "teal" }, ann.token);
    col = await subjectCollection(ann, subject.id);
    assert.deepEqual([col.name, col.emoji, col.color], ["Organische Chemie", "🧪", "teal"]);
    await call("PATCH", `/api/tester/study/subjects/${subject.id}`, { archived: true }, ann.token);
    assert.equal((await subjectCollection(ann, subject.id)).name, "Organische Chemie", "archiving changes nothing");
});

test("a subject's collection shows its goals and planned tasks without copying them", { skip: NO_DB }, async () => {
    const subject = (await call("POST", "/api/tester/study/subjects", { name: "Physik" }, ann.token)).data;
    const goal = (await db.query("INSERT INTO goals (user_id, subject_id, kind, name, due) VALUES ($1, $2, 'exam', 'Klausur', '2030-07-01') RETURNING id", [ann.id, subject.id])).rows[0];
    const part = (await db.query("INSERT INTO goal_parts (goal_id, name, estimate_minutes) VALUES ($1, 'Optik', 90) RETURNING id", [goal.id])).rows[0];
    const session = (await call("POST", "/api/tasks", { name: "Optik", due: "2030-06-01" }, ann.token)).data;
    await db.query("UPDATE tasks SET goal_part_id = $1 WHERE id = $2", [part.id, session.id]);
    const loose = (await call("POST", "/api/tasks", { name: "Formelblatt", due: "2030-06-02" }, ann.token)).data;

    let col = await subjectCollection(ann, subject.id);
    assert.deepEqual(col.goals, [{ id: goal.id, name: "Klausur", kind: "exam", due: "2030-07-01", status: "active" }]);
    assert.deepEqual(col.plannedTaskIds, [session.id]);
    assert.deepEqual(col.items, []);
    // other things go in by hand, as in any collection
    const r = await call("POST", `/api/tester/collections/${col.id}/items`, { kind: "task", id: loose.id }, ann.token);
    assert.equal(r.status, 201);
    assert.deepEqual(r.data.items.map((i) => i.id), [loose.id]);
    assert.deepEqual(r.data.plannedTaskIds, [session.id]);
    assert.equal((await db.query("SELECT count(*)::int AS n FROM collection_items WHERE collection_id = $1", [col.id])).rows[0].n, 1);

    // deleting the subject keeps the collection as a plain one
    assert.equal((await call("DELETE", `/api/tester/study/subjects/${subject.id}`, null, ann.token)).status, 200);
    col = (await call("GET", "/api/tester/collections", null, ann.token)).data.find((c) => c.id === col.id);
    assert.deepEqual([col.subjectId, col.goals, col.plannedTaskIds, col.items.length], [null, [], [], 1]);
});

test("insertSubject (also the Untis sync's) makes subject and collection together", { skip: NO_DB }, async () => {
    const { insertSubject } = await import("../../utils/subjects.js");
    const subject = await insertSubject(db, { userId: ben.id, name: "Deutsch", color: "red", untisName: "Deutsch" });
    assert.equal(subject.untis_name, "Deutsch");
    const col = await subjectCollection(ben, subject.id);
    assert.deepEqual([col.name, col.emoji, col.color], ["Deutsch", null, "red"]);
    await assert.rejects(insertSubject(db, { userId: ben.id, name: "deutsch" }), { code: "23505" });
    assert.equal((await db.query("SELECT count(*)::int AS n FROM collections WHERE user_id = $1", [ben.id])).rows[0].n, 1, "no collection without its subject");
});

test("a new subject takes over my plain collection of its name instead of making a second", { skip: NO_DB }, async () => {
    const { insertSubject } = await import("../../utils/subjects.js");
    const plain = (await db.query(
        "INSERT INTO collections (user_id, name, emoji, description) VALUES ($1, 'physik', '🧪', 'Versuche') RETURNING id", [ben.id])).rows[0];
    const subject = await insertSubject(db, { userId: ben.id, name: "Physik", color: "blue" });
    const rows = (await db.query("SELECT id, name, emoji, color, description, subject_id FROM collections WHERE user_id = $1 AND lower(name) = 'physik'", [ben.id])).rows;
    assert.deepEqual(rows, [{ id: plain.id, name: "Physik", emoji: "🧪", color: "blue", description: "Versuche", subject_id: subject.id }]);
});
