// Exam periods (university mode): blocks of exam weeks a goal can belong to.
// Mounted at /api/tester/study/exam-periods, behind authenticateToken + requirePro; user-scoped.
//
//   GET /  POST /  PATCH /:id  DELETE /:id     { id, name, startsOn, endsOn }

const express = require('express');

const MAX_PERIODS = 20;
const NAME_MAX = 100;

const isoDate = (value) => {
    if (typeof value !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(value)) return null;
    const d = new Date(`${value}T00:00:00Z`);
    return Number.isNaN(d.getTime()) || d.toISOString().slice(0, 10) !== value ? null : value;
};

// Fields of a create (all needed) or patch (any) body, merged over `base` for a patch.
// Returns { name, startsOn, endsOn } or { field } naming the first bad one.
function cleanPeriod(body, base = {}) {
    const src = body && typeof body === 'object' ? body : {};
    const out = { ...base };
    if (src.name !== undefined || !base.name) {
        const name = typeof src.name === 'string' && !src.name.includes('\u0000') ? src.name.replace(/\s+/g, ' ').trim() : '';
        if (!name || name.length > NAME_MAX) return { field: 'name' };
        out.name = name;
    }
    for (const key of ['startsOn', 'endsOn']) {
        if (src[key] !== undefined || !base[key]) {
            const date = isoDate(src[key]);
            if (!date) return { field: key };
            out[key] = date;
        }
    }
    if (out.endsOn < out.startsOn) return { field: 'endsOn' };
    return out;
}

const view = (r) => ({ id: r.id, name: r.name, startsOn: r.starts_on, endsOn: r.ends_on });
const COLUMNS = `id, name, to_char(starts_on, 'YYYY-MM-DD') AS starts_on, to_char(ends_on, 'YYYY-MM-DD') AS ends_on`;

function examPeriods({ pool }) {
    const router = express.Router();
    const fail = (res, status, code, error) => res.status(status).json({ error, code });
    const invalid = (res, field) => fail(res, 400, 'invalid_input', `Invalid ${field}`);
    const idOf = (value) => {
        const id = Number(value);
        return Number.isInteger(id) && id > 0 && id <= 2147483647 ? id : null;
    };

    router.get('/', async (req, res) => {
        const rows = (await pool.query(`SELECT ${COLUMNS} FROM exam_periods WHERE user_id = $1 ORDER BY starts_on, id`, [req.user.userId])).rows;
        res.json(rows.map(view));
    });

    router.post('/', async (req, res) => {
        const userId = req.user.userId;
        const p = cleanPeriod(req.body);
        if (p.field) return invalid(res, p.field);
        // the count and insert race only for one account's own parallel requests; the cap is a courtesy
        const { n } = (await pool.query('SELECT count(*)::int AS n FROM exam_periods WHERE user_id = $1', [userId])).rows[0];
        if (n >= MAX_PERIODS) return fail(res, 403, 'too_many_periods', 'Too many exam periods');
        const row = (await pool.query(
            `INSERT INTO exam_periods (user_id, name, starts_on, ends_on) VALUES ($1, $2, $3, $4) RETURNING ${COLUMNS}`,
            [userId, p.name, p.startsOn, p.endsOn]
        )).rows[0];
        res.status(201).json(view(row));
    });

    router.patch('/:id', async (req, res) => {
        const userId = req.user.userId;
        const id = idOf(req.params.id);
        const current = id && (await pool.query(`SELECT ${COLUMNS} FROM exam_periods WHERE id = $1 AND user_id = $2`, [id, userId])).rows[0];
        if (!current) return fail(res, 404, 'not_found', 'Not found');
        const p = cleanPeriod(req.body, view(current));
        if (p.field) return invalid(res, p.field);
        const row = (await pool.query(
            `UPDATE exam_periods SET name = $3, starts_on = $4, ends_on = $5 WHERE id = $1 AND user_id = $2 RETURNING ${COLUMNS}`,
            [id, userId, p.name, p.startsOn, p.endsOn]
        )).rows[0];
        res.json(view(row));
    });

    router.delete('/:id', async (req, res) => {
        const id = idOf(req.params.id);
        const done = id && (await pool.query('DELETE FROM exam_periods WHERE id = $1 AND user_id = $2', [id, req.user.userId])).rowCount;
        if (!done) return fail(res, 404, 'not_found', 'Not found');
        res.status(204).end();
    });

    return router;
}

module.exports = examPeriods;
module.exports.cleanPeriod = cleanPeriod;
module.exports.MAX_PERIODS = MAX_PERIODS;
