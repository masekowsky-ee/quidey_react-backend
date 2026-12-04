// Semesters (university mode): subjects are grouped by semester (subjects.semester_id); archiving a
// semester archives its subjects, unarchiving brings them back. Mounted at /api/tester/study/semesters,
// behind authenticateToken + requirePro; user-scoped.
//
//   GET /  → { semesters: [{ id, name, startsOn, endsOn, archived }], average: { grade, credits } }
//            average: credits-weighted over all subjects, in the account's grade scale (null without one)
//   POST /  PATCH /:id  DELETE /:id

const express = require('express');
const { fromPoints, weightedAverage, loadGradePoints, subjectGrade } = require('./utils/grades');

const MAX_SEMESTERS = 40;
const NAME_MAX = 60;

const isoDate = (value) => {
    if (typeof value !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(value)) return null;
    const d = new Date(`${value}T00:00:00Z`);
    return Number.isNaN(d.getTime()) || d.toISOString().slice(0, 10) !== value ? null : value;
};

// Fields of a create (name needed) or patch (any) body, merged over `base` for a patch. The days are
// optional (null). Returns { name, startsOn, endsOn, archived } or { field } naming the first bad one.
function cleanSemester(body, base = { startsOn: null, endsOn: null, archived: false }) {
    const src = body && typeof body === 'object' ? body : {};
    const out = { ...base };
    if (src.name !== undefined || !base.name) {
        const name = typeof src.name === 'string' && !src.name.includes('\u0000') ? src.name.replace(/\s+/g, ' ').trim() : '';
        if (!name || name.length > NAME_MAX) return { field: 'name' };
        out.name = name;
    }
    for (const key of ['startsOn', 'endsOn']) {
        if (src[key] === undefined) continue;
        const date = src[key] === null || src[key] === '' ? null : isoDate(src[key]);
        if (date === null && src[key] !== null && src[key] !== '') return { field: key };
        out[key] = date;
    }
    if (out.startsOn && out.endsOn && out.endsOn < out.startsOn) return { field: 'endsOn' };
    if (src.archived !== undefined) {
        if (typeof src.archived !== 'boolean') return { field: 'archived' };
        out.archived = src.archived;
    }
    return out;
}

const view = (r) => ({ id: r.id, name: r.name, startsOn: r.starts_on, endsOn: r.ends_on, archived: r.archived });
const COLUMNS = `id, name, to_char(starts_on, 'YYYY-MM-DD') AS starts_on, to_char(ends_on, 'YYYY-MM-DD') AS ends_on, archived`;

function semesters({ pool }) {
    const router = express.Router();
    const fail = (res, status, code, error) => res.status(status).json({ error, code });
    const invalid = (res, field) => fail(res, 400, 'invalid_input', `Invalid ${field}`);
    const idOf = (value) => {
        const id = Number(value);
        return Number.isInteger(id) && id > 0 && id <= 2147483647 ? id : null;
    };

    router.get('/', async (req, res) => {
        const userId = req.user.userId;
        const rows = (await pool.query(
            `SELECT ${COLUMNS} FROM semesters WHERE user_id = $1 ORDER BY archived, starts_on DESC NULLS LAST, id DESC`, [userId]
        )).rows;
        // a subject's grade: its written and oral means by its written share (utils/grades.js)
        const subjects = (await pool.query(
            'SELECT id, credits::float8 AS credits, written_weight FROM subjects WHERE user_id = $1 AND credits IS NOT NULL', [userId]
        )).rows;
        const user = (await pool.query('SELECT grade_scale, grade_written_weight FROM users WHERE id = $1', [userId])).rows[0];
        const scale = user?.grade_scale ?? 'points';
        const graded = await loadGradePoints(pool, userId);
        const { points, credits } = weightedAverage(subjects.map((s) => ({
            credits: s.credits, points: subjectGrade(graded.get(s.id), s.written_weight ?? user?.grade_written_weight ?? 50).final,
        })));
        res.json({ semesters: rows.map(view), average: { grade: points == null ? null : fromPoints(points, scale), credits } });
    });

    router.post('/', async (req, res) => {
        const userId = req.user.userId;
        const s = cleanSemester(req.body);
        if (s.field) return invalid(res, s.field);
        // the count and insert race only for one account's own parallel requests; the cap is a courtesy
        const { n } = (await pool.query('SELECT count(*)::int AS n FROM semesters WHERE user_id = $1', [userId])).rows[0];
        if (n >= MAX_SEMESTERS) return fail(res, 403, 'too_many_semesters', 'Too many semesters');
        const row = (await pool.query(
            `INSERT INTO semesters (user_id, name, starts_on, ends_on, archived) VALUES ($1, $2, $3, $4, $5) RETURNING ${COLUMNS}`,
            [userId, s.name, s.startsOn, s.endsOn, s.archived]
        )).rows[0];
        res.status(201).json(view(row));
    });

    router.patch('/:id', async (req, res) => {
        const userId = req.user.userId;
        const id = idOf(req.params.id);
        const current = id && (await pool.query(`SELECT ${COLUMNS} FROM semesters WHERE id = $1 AND user_id = $2`, [id, userId])).rows[0];
        if (!current) return fail(res, 404, 'not_found', 'Not found');
        const s = cleanSemester(req.body, view(current));
        if (s.field) return invalid(res, s.field);
        const client = await pool.connect();
        let row;
        try {
            await client.query('BEGIN');
            row = (await client.query(
                `UPDATE semesters SET name = $3, starts_on = $4, ends_on = $5, archived = $6 WHERE id = $1 AND user_id = $2 RETURNING ${COLUMNS}`,
                [id, userId, s.name, s.startsOn, s.endsOn, s.archived]
            )).rows[0];
            // its subjects follow: archived with it, back with it
            if (s.archived !== current.archived) {
                await client.query('UPDATE subjects SET archived = $3 WHERE semester_id = $1 AND user_id = $2', [id, userId, s.archived]);
            }
            await client.query('COMMIT');
        } catch (err) {
            await client.query('ROLLBACK').catch(() => {});
            throw err;
        } finally {
            client.release();
        }
        res.json(view(row));
    });

    router.delete('/:id', async (req, res) => {
        const id = idOf(req.params.id);
        const done = id && (await pool.query('DELETE FROM semesters WHERE id = $1 AND user_id = $2', [id, req.user.userId])).rowCount;
        if (!done) return fail(res, 404, 'not_found', 'Not found');
        res.status(204).end();
    });

    return router;
}

module.exports = semesters;
module.exports.cleanSemester = cleanSemester;
module.exports.MAX_SEMESTERS = MAX_SEMESTERS;
