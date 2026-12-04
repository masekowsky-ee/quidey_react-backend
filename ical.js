// The course timetable from an iCal link (university mode; the university counterpart to untis.js).
// Mounted at /api/ical, behind authenticateToken + requirePro. utils/ical.js fetches and parses.
//
//   GET    /api/ical              → { available, connected, host?, lastSyncedAt?, lastError? } (available: UNTIS_SECRET set)
//   PUT    /api/ical { url }      → fetched once now (a failure is said at once, nothing stored), then stored
//   DELETE /api/ical              → the link and every lesson gone (204)
//   POST   /api/ical/sync         → fetch again now (at most once a minute)
//   GET    /api/ical/lessons?from=&to= (≤ 62 days) → { lessons: [{ id, day, start, end, subject, room }], lastSyncedAt }
//          in the account's time zone; fetched again in the background once the last fetch is a day old.
// What is kept: the lessons from 30 days back to 180 days ahead (the semester); a fetch replaces them all.

const express = require("express");
const { rateLimit } = require("express-rate-limit");
const ical = require("./utils/ical");
// the link is sealed like the Untis iCal link (AES-256-GCM, key UNTIS_SECRET): university links carry a private token
const { canStorePasswords, seal, open } = require("./utils/untis");

const FRESH_MS = 24 * 3600 * 1000;
const RETRY_MS = 3600 * 1000;
const MANUAL_GAP_MS = 60 * 1000;
const RANGE_MAX_DAYS = 62;
const DAY_MS = 86400000;
const DAYS_BACK = 30;
const DAYS_AHEAD = 180;

const fail = (res, status, code, field) => res.status(status).json({ error: code, code, ...(field ? { field } : {}) });
// a real day 'YYYY-MM-DD', else null
const day = (value) => (typeof value === "string" && /^\d{4}-\d{2}-\d{2}$/.test(value)
    && new Date(`${value}T00:00:00Z`).toJSON()?.slice(0, 10) === value ? value : null);
const hhmm = (min) => `${String(Math.floor(min / 60)).padStart(2, "0")}:${String(min % 60).padStart(2, "0")}`;

// the sealed link, or null when it can't be opened (no key, or the key was changed)
function linkOf(row) {
    try {
        return open(row.url);
    } catch {
        return null;
    }
}

// like Untis: only the link's host, never the link
function status(row) {
    const available = canStorePasswords();
    if (!row) return { available, connected: false };
    const link = linkOf(row);
    return {
        available, connected: true, host: link ? new URL(link).hostname : null, lastSyncedAt: row.last_synced_at,
        lastError: link ? row.last_error : "ICAL_UNAVAILABLE",
    };
}

module.exports = function icalRouter({ pool }) {
    const router = express.Router();
    const syncing = new Map();
    const tried = new Map();

    // every fetch reaches out to a URL somebody typed: few per account
    const fetchLimit = rateLimit({
        windowMs: 60 * 1000, limit: 10, keyGenerator: (req) => String(req.user.userId),
        standardHeaders: false, legacyHeaders: false,
        message: { error: "Too many requests", code: "RATE_LIMITED" },
    });

    const feed = async (userId) => (await pool.query("SELECT * FROM ical_feeds WHERE user_id = $1", [userId])).rows[0] ?? null;

    async function load(userId, url) {
        const { rows: [user] } = await pool.query("SELECT COALESCE(timezone, 'Europe/Berlin') AS tz FROM users WHERE id = $1", [userId]);
        const now = Date.now();
        return ical.parseIcs(await ical.fetchFeed(url), { from: now - DAYS_BACK * DAY_MS, to: now + DAYS_AHEAD * DAY_MS, timeZone: user.tz });
    }

    // the link (new with `url`, else the stored one, unless it was removed meanwhile) and its lessons, in one go
    async function store(userId, lessons, url) {
        const client = await pool.connect();
        try {
            await client.query("BEGIN");
            const saved = url
                ? await client.query(
                    `INSERT INTO ical_feeds (user_id, url, last_synced_at) VALUES ($1, $2, now())
                     ON CONFLICT (user_id) DO UPDATE SET url = EXCLUDED.url, last_synced_at = now(), last_error = NULL`, [userId, url])
                : await client.query("UPDATE ical_feeds SET last_synced_at = now(), last_error = NULL WHERE user_id = $1", [userId]);
            if (saved.rowCount === 0) { await client.query("ROLLBACK"); return; }
            await client.query("DELETE FROM ical_lessons WHERE user_id = $1", [userId]);
            await client.query(
                `INSERT INTO ical_lessons (user_id, uid, starts_at, ends_at, title, location)
                 SELECT $1, * FROM unnest($2::text[], $3::timestamptz[], $4::timestamptz[], $5::text[], $6::text[])
                 ON CONFLICT DO NOTHING`,
                [userId, lessons.map(l => l.uid), lessons.map(l => l.startsAt), lessons.map(l => l.endsAt), lessons.map(l => l.title), lessons.map(l => l.location)]);
            await client.query("COMMIT");
        } catch (err) {
            await client.query("ROLLBACK").catch(() => {});
            throw err;
        } finally {
            client.release();
        }
    }

    // one fetch per account at a time; a failure is noted, the lessons there stay
    function sync(userId) {
        if (syncing.has(userId)) return syncing.get(userId);
        const job = (async () => {
            tried.set(userId, Date.now());
            const row = await feed(userId);
            if (!row) return;
            const link = linkOf(row);
            if (!link) {
                await pool.query("UPDATE ical_feeds SET last_error = 'ICAL_UNAVAILABLE' WHERE user_id = $1", [userId]);
                return;
            }
            try {
                await store(userId, await load(userId, link));
            } catch (err) {
                if (!(err instanceof ical.IcalError)) throw err;
                await pool.query("UPDATE ical_feeds SET last_error = $2 WHERE user_id = $1", [userId, err.code]);
            }
        })().finally(() => syncing.delete(userId));
        syncing.set(userId, job);
        return job;
    }

    router.get("/", async (req, res) => {
        res.json(status(await feed(req.user.userId)));
    });

    router.put("/", fetchLimit, async (req, res) => {
        const userId = req.user.userId;
        if (!canStorePasswords()) return fail(res, 503, "ICAL_UNAVAILABLE");
        const url = ical.validUrl(req.body?.url);
        if (!url) return fail(res, 400, "INVALID_INPUT", "url");
        let lessons;
        try {
            lessons = await load(userId, url);
        } catch (err) {
            if (!(err instanceof ical.IcalError)) throw err;
            return fail(res, err.code === "ICAL_UNREACHABLE" ? 502 : 400, err.code);
        }
        // a sync of the old link still running would otherwise overwrite these lessons
        await syncing.get(userId)?.catch(() => {});
        await store(userId, lessons, seal(url));
        res.json(status(await feed(userId)));
    });

    router.delete("/", async (req, res) => {
        // the link first: a sync finishing in between then finds no feed and stores nothing
        await pool.query("DELETE FROM ical_feeds WHERE user_id = $1", [req.user.userId]);
        await pool.query("DELETE FROM ical_lessons WHERE user_id = $1", [req.user.userId]);
        res.status(204).end();
    });

    router.post("/sync", fetchLimit, async (req, res) => {
        const row = await feed(req.user.userId);
        if (!row) return fail(res, 404, "NOT_CONNECTED");
        if (row.last_synced_at && Date.now() - new Date(row.last_synced_at).getTime() < MANUAL_GAP_MS) return res.json(status(row));
        await sync(req.user.userId);
        res.json(status(await feed(req.user.userId)));
    });

    router.get("/lessons", async (req, res) => {
        const userId = req.user.userId;
        const from = day(req.query.from);
        const to = day(req.query.to);
        if (!from || !to || to < from || (Date.parse(to) - Date.parse(from)) / DAY_MS > RANGE_MAX_DAYS) return fail(res, 400, "INVALID_INPUT", "range");
        const row = await feed(userId);
        // stale: fetched again in the background (the next look shows it), at most once an hour while it fails
        if (row && (!row.last_synced_at || Date.now() - new Date(row.last_synced_at).getTime() > FRESH_MS)
            && Date.now() - (tried.get(userId) ?? 0) > RETRY_MS) {
            sync(userId).catch((err) => console.error("[ical] sync", err.message));
        }
        const { rows } = await pool.query(
            `SELECT l.id, to_char(l.starts_at AT TIME ZONE u.tz, 'YYYY-MM-DD') AS day,
                    extract(hour FROM l.starts_at AT TIME ZONE u.tz)::int * 60 + extract(minute FROM l.starts_at AT TIME ZONE u.tz)::int AS start_min,
                    round(extract(epoch FROM l.ends_at - l.starts_at) / 60)::int AS minutes, l.title, l.location
             FROM ical_lessons l, (SELECT COALESCE(timezone, 'Europe/Berlin') AS tz FROM users WHERE id = $1) AS u
             WHERE l.user_id = $1 AND (l.starts_at AT TIME ZONE u.tz)::date BETWEEN $2 AND $3
             ORDER BY l.starts_at`, [userId, from, to]);
        res.json({
            lessons: rows.map(r => ({
                id: r.id, day: r.day, start: hhmm(r.start_min),
                // a lesson past midnight ends at midnight on the calendar
                end: hhmm(Math.min(1440, r.start_min + Math.max(1, r.minutes))),
                subject: r.title, room: r.location,
            })),
            lastSyncedAt: row?.last_synced_at ?? null,
        });
    });

    return router;
};
