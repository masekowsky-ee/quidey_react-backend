// Study goals: subjects, goals with their parts, study settings.
// Mounted at /api/tester/study (the address from its test), behind authenticateToken + requirePro. Every id is checked
// against the caller (user_id); somebody else's id answers 404.

const express = require('express');
const { rateLimit } = require('express-rate-limit');
const { sessionCredit, isPending, isReplaceable, goalStatus } = require('./utils/studyStatus');
const {
    reviewMinutes, makeAiClient, estimateParts, askAi, aiModel, pageCount, wantsAi, paceFactor, pacedEstimates, MAX_EXAMPLES,
} = require('./utils/studyEstimate');
const { plan } = require('./utils/studyPlanner');
const { hasAiAccess } = require('./utils/access');
const { STUDY_MODES } = require('./utils/studyMode');
const { insertSubject } = require('./utils/subjects');
const { SCALES, toPoints, fromPoints, loadGradePoints, subjectGrade } = require('./utils/grades');
const { refuseOverLimit, limitReached } = require('./utils/limits');
const {
    getClock, loadSessions, loadGoals, goalView, goalProgress, loadPlanInput, statusOf, inputHash, ACTIVE_GOAL_SQL, isEnded,
} = require('./utils/studyLoad');

const COLORS = ['red', 'orange', 'yellow', 'green', 'teal', 'blue', 'violet', 'pink'];
// a colour of one's own from the app's colour wheel, stored lower case
const HEX_COLOR = /^#[0-9a-f]{6}$/;
const cleanColor = (value) => (typeof value !== 'string' ? undefined
    : COLORS.includes(value) ? value : HEX_COLOR.test(value.toLowerCase()) ? value.toLowerCase() : undefined);
// a goal's shape (drawn in its subject's colour); null: the default dot
const SHAPES = ['circle', 'square', 'triangle', 'diamond', 'star', 'hexagon', 'heart'];
const cleanShape = (value) => (value === null ? null : SHAPES.includes(value) ? value : undefined);
const KINDS = ['exam', 'assignment', 'presentation', 'other'];
// 'none': only a date (no parts, nothing planned, a calendar event)
const MODES = ['slots', 'days', 'none'];
const EVENT_MINUTES = 60;
const STATUSES = ['active', 'done', 'archived'];
const GRADE_KINDS = ['written', 'oral'];
// the written share of a subject's grade in percent
const cleanWeight = (value) => (Number.isInteger(value) && value >= 0 && value <= 100 ? value : null);
const MAX_PARTS = 40;
const ESTIMATE_SOURCES = ['history', 'pages', 'ai', 'default', 'manual'];

const fail = (res, status, code, error) => res.status(status).json({ error, code });
const invalid = (res, field) => fail(res, 400, 'invalid_input', `Invalid ${field}`);
const notFound = (res) => fail(res, 404, 'not_found', 'Not found');

const idParam = (value) => {
    const id = Number(value);
    return Number.isInteger(id) && id > 0 && id <= 2147483647 ? id : null;
};

// Name: single line, 1..max characters; null when invalid.
function cleanName(value, max) {
    if (typeof value !== 'string' || value.includes('\u0000')) return null;
    const name = value.replace(/\s+/g, ' ').trim();
    return name.length >= 1 && name.length <= max ? name : null;
}

const cleanEstimate = (value) => (Number.isInteger(value) && value >= 15 && value <= 1200 ? value : null);

function cleanDate(value) {
    if (typeof value !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(value)) return null;
    const d = new Date(`${value}T00:00:00Z`);
    return Number.isNaN(d.getTime()) || d.toISOString().slice(0, 10) !== value ? null : value;
}

const TIME = /^([01]\d|2[0-3]):[0-5]\d$/;

// A study window: { from, to } (each a day or null, from not after to), or null when malformed
function cleanWindow(from, to) {
    const parse = (value) => (value === null || value === undefined ? null : cleanDate(value) ?? false);
    const a = parse(from);
    const b = parse(to);
    if (a === false || b === false) return null;
    if (a && b && a > b) return null;
    return { from: a, to: b };
}

// Emoji: a short string or null; undefined when invalid.
function cleanEmoji(value) {
    if (value === null || value === '') return null;
    if (typeof value !== 'string' || value.includes('\u0000') || value.length > 16) return undefined;
    return value;
}

// Something of the user's hangs on the task (a note, a group, a collection, a share): a replan never
// deletes such a session, it is kept (rulings 19, 28). For queries on `tasks`.
const ATTACHED = `(EXISTS (SELECT 1 FROM notebook_notes WHERE notebook_notes.task_id = tasks.id AND notebook_notes.trashed_at IS NULL)
    OR EXISTS (SELECT 1 FROM task_groups WHERE task_groups.task_id = tasks.id)
    OR EXISTS (SELECT 1 FROM collection_items WHERE collection_items.task_id = tasks.id)
    OR EXISTS (SELECT 1 FROM task_shares WHERE task_shares.task_id = tasks.id))`;

// POST /replan's `moves`: sessions of the preview put somewhere else, [{ key, date, time }] (time
// 'HH:MM' or null). Missing: none. null when invalid (a key twice, a bad day or time, too many).
function cleanMoves(value) {
    if (value === undefined || value === null) return [];
    if (!Array.isArray(value) || value.length > 500) return null;
    const seen = new Set();
    const moves = [];
    for (const m of value) {
        if (!m || typeof m !== 'object') return null;
        const key = m.key;
        const date = cleanDate(m.date);
        const time = m.time === null || m.time === undefined || m.time === '' ? null : TIME.test(m.time) ? m.time : undefined;
        if (!Number.isInteger(key) || key < 0 || seen.has(key) || !date || time === undefined) return null;
        seen.add(key);
        moves.push({ key, date, time });
    }
    return moves;
}

// Thrown inside inTransaction to roll back and hand `value` to the caller instead of an error.
class Rollback {
    constructor(value) { this.value = value; }
}

// The planner refused its input (malformed date or minutes): answered with 400.
class PlanInputError extends Error {}

// Sessions in date order, untimed ones first on a day.
const bySlot = (a, b) => (a.date < b.date ? -1 : a.date > b.date ? 1 : 0)
    || (a.time != null) - (b.time != null)
    || (a.time < b.time ? -1 : a.time > b.time ? 1 : 0)
    || (a.taskId ?? 0) - (b.taskId ?? 0);
const slot = (s) => ({ date: s.date, time: s.time ?? null });
const toHHMM = (minutes) => `${String(Math.floor(minutes / 60)).padStart(2, '0')}:${String(minutes % 60).padStart(2, '0')}`;

// What applying would change, per goal (spec §3): each part's replaceable sessions are matched with
// its new ones in date order. Same day, time and length: unchanged; otherwise moved; new ones left over are
// new, old ones left over dropped. Missed sessions are dropped too.
// `sessions` is the whole plan per goal, unchanged ones included, in date order: `key` is the session's
// place in the planner's result (POST /replan's `moves` name it), `change` 'same' | 'moved' | 'new'.
function previewOf(goals, sessions, result, hash) {
    const keyed = result.sessions.map((s, key) => ({ ...s, key }));
    return {
        inputHash: hash,
        shortfall: result.shortfall,
        goals: goals.map(({ goal, parts }) => {
            const summary = { moved: 0, added: 0, dropped: 0, unchanged: 0 };
            const changes = [];
            const planned = [];
            for (const part of parts) {
                const old = sessions.filter((s) => s.partId === part.id && s.status === 'replaceable').sort(bySlot);
                const next = keyed.filter((s) => s.partId === part.id).sort(bySlot);
                const partName = part.name;
                const add = (to, change, from) => planned.push({
                    key: to.key, partId: part.id, partName, ...slot(to), minutes: to.minutes, change, ...(from ? { from: slot(from) } : {}),
                });
                for (let i = 0; i < Math.max(old.length, next.length); i++) {
                    const from = old[i];
                    const to = next[i];
                    if (from && to) {
                        if (from.date === to.date && (from.time ?? null) === (to.time ?? null) && from.minutes === to.minutes) {
                            summary.unchanged++;
                            add(to, 'same');
                        } else {
                            summary.moved++;
                            changes.push({ type: 'moved', partName, from: slot(from), to: slot(to), minutes: to.minutes });
                            add(to, 'moved', from);
                        }
                    } else if (to) {
                        summary.added++;
                        changes.push({ type: 'new', partName, to: slot(to), minutes: to.minutes });
                        add(to, 'new');
                    } else {
                        summary.dropped++;
                        changes.push({ type: 'dropped', partName, from: slot(from), minutes: from.minutes });
                    }
                }
                for (const s of sessions.filter((x) => x.partId === part.id && x.status === 'missed')) {
                    summary.dropped++;
                    changes.push({ type: 'dropped', partName, from: slot(s), minutes: s.minutes });
                }
            }
            // by the day they are about: where a session goes, or where it was
            changes.sort((a, b) => bySlot(a.to || a.from, b.to || b.from));
            planned.sort(bySlot);
            return { goalId: goal.id, name: goal.name, summary, changes, sessions: planned };
        }),
    };
}

module.exports = ({ pool, realtime, loadTask }) => {
    const router = express.Router();
    const changed = (userId) => realtime.toUser(userId, 'tasks:changed', {});

    // Future (pending) sessions of these parts, from the database: [taskId].
    async function pendingTaskIds(db, userId, partIds, clock) {
        const sessions = await loadSessions(db, userId, partIds);
        return sessions.filter((s) => isPending(s, clock)).map((s) => s.taskId);
    }

    // Sessions that are about to lose their goal (goal_part_id -> null) are plain tasks from then on:
    // nothing to give back to the planner, so not pinned any more.
    async function unpinParts(db, userId, partIds) {
        if (!partIds.length) return;
        await db.query('UPDATE tasks SET plan_pinned = false WHERE user_id = $1 AND goal_part_id = ANY($2::int[]) AND plan_pinned', [userId, partIds]);
    }

    async function ownedSubject(db, userId, id) {
        if (id == null) return null;
        return (await db.query('SELECT * FROM subjects WHERE id = $1 AND user_id = $2', [id, userId])).rows[0] || null;
    }

    const ownedSemester = async (db, userId, id) => (await db.query('SELECT 1 FROM semesters WHERE id = $1 AND user_id = $2', [id, userId])).rowCount > 0;

    // the user's exam period: its start day, or null when it is not theirs
    async function periodStart(db, userId, id) {
        if (id == null) return null;
        return (await db.query(
            `SELECT to_char(starts_on, 'YYYY-MM-DD') AS starts_on FROM exam_periods WHERE id = $1 AND user_id = $2`, [id, userId]
        )).rows[0]?.starts_on ?? null;
    }

    // the account's grade scale, and a goal as the app gets it: its grade in that scale
    const scaleOf = async (userId) => (await pool.query('SELECT grade_scale FROM users WHERE id = $1', [userId])).rows[0]?.grade_scale ?? 'points';
    const withGrade = (view, scale) => {
        const { gradePoints, ...rest } = view;
        return { ...rest, grade: gradePoints == null ? null : fromPoints(gradePoints, scale) };
    };

    async function goalDetail(userId, id) {
        const [found] = await loadGoals(pool, userId, { id });
        return found ? withGrade(goalView(found), await scaleOf(userId)) : null;
    }

    const subjectView = (row, nextGoal = null) => ({
        id: row.id, name: row.name, emoji: row.emoji, color: row.color, archived: row.archived, nextGoal,
        // made by the Untis sync: can be folded away (archived), not deleted
        fromUntis: Boolean(row.untis_name),
        untisName: row.untis_name ?? null,
        semesterId: row.semester_id ?? null,
        credits: row.credits == null ? null : Number(row.credits),
        // its own written share in percent, null = the account's
        writtenWeight: row.written_weight ?? null,
    });

    // Runs fn(client) in one transaction. fn may throw a Rollback to undo everything and return its value.
    async function inTransaction(fn) {
        const client = await pool.connect();
        try {
            await client.query('BEGIN');
            const result = await fn(client);
            await client.query('COMMIT');
            return result;
        } catch (err) {
            await client.query('ROLLBACK').catch(() => {});
            if (err instanceof Rollback) return err.value;
            throw err;
        } finally {
            client.release();
        }
    }

    // The subject of a goal / part was worked on just now (the study page lists the last one first).
    const touchGoal = (db, goalId) => db.query(
        'UPDATE subjects SET last_activity_at = now() WHERE id = (SELECT subject_id FROM goals WHERE id = $1)', [goalId]
    ).catch(() => {});
    const touchPart = (db, partId) => db.query(
        `UPDATE subjects SET last_activity_at = now()
        WHERE id = (SELECT goals.subject_id FROM goal_parts JOIN goals ON goals.id = goal_parts.goal_id WHERE goal_parts.id = $1)`, [partId]
    ).catch(() => {});

    // ---------- subjects ----------
    router.get('/subjects', async (req, res) => {
        const userId = req.user.userId;
        const subjects = (await pool.query(
            `SELECT subjects.*, GREATEST(
                subjects.last_activity_at,
                (SELECT max(sessions.date) FROM sessions
                    JOIN session_tasks ON session_tasks.session_id = sessions.id
                    JOIN tasks ON tasks.id = session_tasks.task_id
                    JOIN goal_parts ON goal_parts.id = tasks.goal_part_id
                    JOIN goals ON goals.id = goal_parts.goal_id
                    WHERE goals.subject_id = subjects.id),
                (SELECT max(goal_parts.done_at) FROM goal_parts JOIN goals ON goals.id = goal_parts.goal_id WHERE goals.subject_id = subjects.id),
                (SELECT max(tasks.completed_at) FROM tasks
                    JOIN goal_parts ON goal_parts.id = tasks.goal_part_id
                    JOIN goals ON goals.id = goal_parts.goal_id
                    WHERE goals.subject_id = subjects.id)
            ) AS activity_at
            FROM subjects WHERE user_id = $1 ORDER BY archived, lower(name), id`, [userId]
        )).rows;
        const clock = await getClock(pool, userId);
        // sorted by due; a goal whose day is over has ended (ruling 29)
        const goals = (await loadGoals(pool, userId)).filter((g) => g.goal.status === 'active' && !isEnded(g.goal, clock.today));
        // grades: the written mean (exams + written grades), the oral mean (all other work + oral grades) and
        // the subject's grade, those two by its written share; shown in the account's scale. (exam / other
        // keep their old names for older apps.)
        const { grade_scale: scale, grade_written_weight: accountWeight } = (await pool.query(
            'SELECT grade_scale, grade_written_weight FROM users WHERE id = $1', [userId]
        )).rows[0];
        const points = await loadGradePoints(pool, userId);
        const inScale = (value) => (value == null ? null : fromPoints(value, scale));
        res.json(subjects.map((s) => {
            const next = goals.find((g) => g.goal.subjectId === s.id);
            const share = s.written_weight ?? accountWeight;
            const grade = subjectGrade(points.get(s.id), share);
            return { ...subjectView(s, next ? {
                id: next.goal.id, name: next.goal.name, kind: next.goal.kind, due: next.goal.due, shape: next.goal.shape, planMode: next.goal.planMode,
                ...goalProgress(next, clock),
            } : null), lastActivityAt: s.activity_at ?? s.created_at,
            exam: { avg: inScale(grade.written), n: grade.writtenCount },
            other: { avg: inScale(grade.oral), n: grade.oralCount },
            final: { avg: inScale(grade.final) },
            writtenShare: share };
        }));
    });

    function cleanSubject(body, partial) {
        const out = {};
        if (!partial || body.name !== undefined) {
            const name = cleanName(body.name, 60);
            if (!name) return { field: 'name' };
            out.name = name;
        }
        if (body.emoji !== undefined) {
            const emoji = cleanEmoji(body.emoji);
            if (emoji === undefined) return { field: 'emoji' };
            out.emoji = emoji;
        }
        if (body.color !== undefined) {
            const color = body.color === null ? null : cleanColor(body.color);
            if (color === undefined) return { field: 'color' };
            out.color = color;
        }
        if (body.archived !== undefined) {
            if (typeof body.archived !== 'boolean') return { field: 'archived' };
            out.archived = body.archived;
        }
        if (body.semesterId !== undefined) {
            const semesterId = body.semesterId === null ? null : idParam(body.semesterId);
            if (semesterId === null && body.semesterId !== null) return { field: 'semesterId' };
            out.semester_id = semesterId;
        }
        if (body.credits !== undefined) {
            const ok = body.credits === null || (typeof body.credits === 'number' && body.credits >= 0 && body.credits <= 60);
            if (!ok) return { field: 'credits' };
            out.credits = body.credits === null ? null : Math.round(body.credits * 10) / 10;
        }
        if (body.writtenWeight !== undefined) {
            const weight = body.writtenWeight === null ? null : cleanWeight(body.writtenWeight);
            if (weight === null && body.writtenWeight !== null) return { field: 'writtenWeight' };
            out.written_weight = weight;
        }
        return { values: out };
    }

    router.post('/subjects', async (req, res) => {
        const { field, values } = cleanSubject(req.body || {}, false);
        if (field) return invalid(res, field);
        if (values.semester_id && !(await ownedSemester(pool, req.user.userId, values.semester_id))) return notFound(res);
        if (await refuseOverLimit(pool, res, req.account, 'subjects')) return;
        let color = values.color ?? null;
        if (values.color === undefined) {
            const used = new Set((await pool.query('SELECT color FROM subjects WHERE user_id = $1 AND NOT archived', [req.user.userId])).rows.map((r) => r.color));
            color = COLORS.find((c) => !used.has(c)) ?? COLORS[0];
        }
        try {
            const row = await insertSubject(pool, {
                userId: req.user.userId, name: values.name, emoji: values.emoji ?? null, color,
                semesterId: values.semester_id ?? null, credits: values.credits ?? null,
            });
            res.status(201).json(subjectView(row));
        } catch (err) {
            if (err.code === '23505') return fail(res, 400, 'subject_exists', 'A subject with this name exists');
            throw err;
        }
    });

    router.patch('/subjects/:id', async (req, res) => {
        const userId = req.user.userId;
        const id = idParam(req.params.id);
        if (!(await ownedSubject(pool, userId, id))) return notFound(res);
        const { field, values } = cleanSubject(req.body || {}, true);
        if (field) return invalid(res, field);
        const keys = Object.keys(values);
        if (keys.length === 0) return invalid(res, 'body');
        if (values.semester_id && !(await ownedSemester(pool, userId, values.semester_id))) return notFound(res);
        const recolour = values.color !== undefined;
        let row;
        try {
            row = await inTransaction(async (client) => {
                const saved = (await client.query(
                    `UPDATE subjects SET ${keys.map((k, i) => `${k} = $${i + 3}`).join(', ')} WHERE id = $1 AND user_id = $2 RETURNING *`,
                    [id, userId, ...keys.map((k) => values[k])]
                )).rows[0];
                // its collection keeps the subject's name, emoji and colour
                const shared = keys.filter((k) => ['name', 'emoji', 'color'].includes(k));
                if (shared.length) {
                    await client.query(
                        `UPDATE collections SET ${shared.map((k, i) => `${k} = $${i + 3}`).join(', ')}, updated_at = now() WHERE subject_id = $1 AND user_id = $2`,
                        [id, userId, ...shared.map((k) => values[k])]
                    );
                }
                if (recolour) {
                    // its planned sessions take the new colour (ruling 29); goals before tasks, like POST /replan
                    await client.query('SELECT id FROM goals WHERE subject_id = $1 AND user_id = $2 ORDER BY id FOR UPDATE', [id, userId]);
                    await client.query(
                        `UPDATE tasks SET color = $3 WHERE user_id = $2 AND goal_part_id IN (SELECT goal_parts.id FROM goal_parts
                            JOIN goals ON goals.id = goal_parts.goal_id WHERE goals.subject_id = $1 AND goals.user_id = $2)`,
                        [id, userId, values.color]
                    );
                }
                return saved;
            });
        } catch (err) {
            if (err.code === '23505') return fail(res, 400, 'subject_exists', 'A subject with this name exists');
            throw err;
        }
        if (recolour) changed(userId);
        res.json(subjectView(row));
    });

    router.delete('/subjects/:id', async (req, res) => {
        const userId = req.user.userId;
        const id = idParam(req.params.id);
        const owned = await ownedSubject(pool, userId, id);
        if (!owned) return notFound(res);
        // a subject the Untis timetable made stays (it would only come back): archive it instead
        if (owned.untis_name) return fail(res, 400, 'subject_from_untis', 'A subject from Untis can be archived, not deleted');
        const clock = await getClock(pool, userId);
        const client = await pool.connect();
        let removed = 0;
        try {
            await client.query('BEGIN');
            // goals before tasks, by id, like POST /replan (no deadlock between them)
            await client.query('SELECT id FROM goals WHERE subject_id = $1 AND user_id = $2 ORDER BY id FOR UPDATE', [id, userId]);
            const partIds = (await client.query(
                'SELECT goal_parts.id FROM goal_parts JOIN goals ON goals.id = goal_parts.goal_id WHERE goals.subject_id = $1 AND goals.user_id = $2',
                [id, userId]
            )).rows.map((r) => r.id);
            const taskIds = await pendingTaskIds(client, userId, partIds, clock);
            if (taskIds.length) removed = (await client.query('DELETE FROM tasks WHERE id = ANY($1::int[]) AND user_id = $2', [taskIds, userId])).rowCount;
            await unpinParts(client, userId, partIds); // what stays is a plain task now
            await client.query('DELETE FROM subjects WHERE id = $1 AND user_id = $2', [id, userId]);
            await client.query('COMMIT');
        } catch (err) {
            await client.query('ROLLBACK');
            throw err;
        } finally {
            client.release();
        }
        changed(userId);
        res.json({ ok: true, removedSessions: removed });
    });

    // ---------- goals ----------
    router.get('/goals', async (req, res) => {
        const userId = req.user.userId;
        let subjectId = null;
        if (req.query.subject !== undefined) {
            subjectId = idParam(req.query.subject);
            if (subjectId == null) return invalid(res, 'subject');
        }
        const scale = await scaleOf(userId);
        res.json((await loadGoals(pool, userId, { subjectId })).map((g) => withGrade(goalView(g), scale)));
    });

    router.get('/goals/:id', async (req, res) => {
        const goal = await goalDetail(req.user.userId, idParam(req.params.id));
        if (!goal) return notFound(res);
        res.json(goal);
    });

    // Parts as sent by the client: [{ name, estimateMinutes, estimateSource? }] or null when invalid.
    function cleanParts(list) {
        const out = [];
        for (const raw of list) {
            if (!raw || typeof raw !== 'object') return null;
            const name = cleanName(raw.name, 200);
            const estimate = cleanEstimate(raw.estimateMinutes);
            if (!name || estimate == null) return null;
            const source = raw.estimateSource === undefined ? 'manual' : raw.estimateSource;
            if (!ESTIMATE_SOURCES.includes(source)) return null;
            out.push({ name, estimate, source });
        }
        return out;
    }

    // A new goal from a request body, checked (the free plan's limits too): { goal } to hand to
    // insertGoal, or { status, body } to answer with. POST /goals and the AI's "Plan an exam" (ai.js).
    async function prepareGoal(userId, account, body) {
        const refuse = (status, code, error) => ({ status, body: { error, code } });
        const bad = (field) => refuse(400, 'invalid_input', `Invalid ${field}`);
        const name = cleanName(body.name, 200);
        if (!name) return bad('name');
        if (!KINDS.includes(body.kind)) return bad('kind');
        if (!MODES.includes(body.planMode)) return bad('planMode');
        // an exam period stands in for the date: the plan works back from its first day
        let periodId = null;
        let periodDue = null;
        if (body.examPeriodId !== undefined && body.examPeriodId !== null) {
            periodId = idParam(body.examPeriodId);
            periodDue = await periodStart(pool, userId, periodId);
            if (!periodDue) return refuse(404, 'not_found', 'Not found');
        }
        const due = body.due === undefined || body.due === null ? periodDue : cleanDate(body.due);
        if (!due) return bad('due');
        let dueTime = null;
        if (body.dueTime !== undefined && body.dueTime !== null) {
            if (typeof body.dueTime !== 'string' || !TIME.test(body.dueTime)) return bad('dueTime');
            dueTime = body.dueTime;
        }
        let shape = body.shape === undefined ? null : cleanShape(body.shape);
        if (shape === undefined) return bad('shape');
        const subjectId = idParam(body.subjectId);
        if (!(await ownedSubject(pool, userId, subjectId))) return refuse(404, 'not_found', 'Not found');
        const reached = await limitReached(pool, account, 'goals', { subjectId });
        if (reached) return { status: 403, body: { error: `The free plan has room for ${reached.max} goals`, code: 'LIMIT_REACHED', ...reached } };
        if (body.shape === undefined) {
            const used = new Set((await pool.query(
                "SELECT shape FROM goals WHERE subject_id = $1 AND user_id = $2 AND status = 'active'", [subjectId, userId]
            )).rows.map((r) => r.shape));
            shape = SHAPES.find((s) => !used.has(s)) ?? SHAPES[0];
        }
        const window = cleanWindow(body.studyFrom ?? null, body.studyTo ?? null);
        if (!window) return bad('studyFrom');
        if (!Array.isArray(body.parts)) return bad('parts');
        const dateOnly = body.planMode === 'none';
        if (dateOnly ? body.parts.length > 0 : body.parts.length === 0) {
            return dateOnly ? refuse(400, 'invalid_input', 'A goal that is only a date has no parts') : refuse(400, 'no_parts', 'A goal needs at least one part');
        }
        const parts = cleanParts(body.parts);
        if (!parts) return bad('parts');
        const exam = body.kind === 'exam';
        if (parts.length + (exam ? 1 : 0) > MAX_PARTS) return bad('parts');
        const clock = await getClock(pool, userId);
        if (due < clock.today) return refuse(400, 'due_in_past', 'The due date is in the past');
        if (window.to && window.to < clock.today) return bad('studyTo');

        if (exam && !dateOnly) {
            const lang = (await pool.query('SELECT language FROM users WHERE id = $1', [userId])).rows[0].language;
            parts.push({
                name: lang === 'en' ? 'Review' : 'Wiederholung', estimate: reviewMinutes(parts.map((p) => p.estimate)), source: 'default', role: 'review',
            });
        }
        return { goal: { subjectId, kind: body.kind, name, due, dueTime, planMode: body.planMode, shape, window, periodId, parts } };
    }

    // The user's pace (utils/studyEstimate.js paceFactor) from their finished AI-estimated parts.
    // shortcut: the last 30 parts only, so pace follows how the user works now; widen if it jumps around.
    async function paceFor(userId) {
        const { rows } = await pool.query(
            `SELECT goal_parts.estimate_minutes AS estimate, goals.estimate_pace AS pace, goal_parts.actual_minutes AS actual
            FROM goal_parts JOIN goals ON goals.id = goal_parts.goal_id
            WHERE goals.user_id = $1 AND goal_parts.role = 'part' AND goal_parts.estimate_source = 'ai'
                AND goal_parts.done_at IS NOT NULL AND goal_parts.actual_minutes > 0
            ORDER BY goal_parts.done_at DESC LIMIT 30`,
            [userId]
        );
        return paceFactor(rows);
    }

    // The user's last finished parts as examples for the AI: names and the minutes they really took,
    // the subject's own first. Nothing else about the user goes along.
    async function pastParts(userId, subjectId) {
        const { rows } = await pool.query(
            `SELECT goal_parts.name, goal_parts.actual_minutes AS minutes
            FROM goal_parts JOIN goals ON goals.id = goal_parts.goal_id
            WHERE goals.user_id = $1 AND goal_parts.role = 'part' AND goal_parts.done_at IS NOT NULL AND goal_parts.actual_minutes > 0
            ORDER BY (goals.subject_id IS NOT DISTINCT FROM $2) DESC, goal_parts.done_at DESC LIMIT $3`,
            [userId, subjectId, MAX_EXAMPLES]
        );
        return rows;
    }

    // Writes a goal from prepareGoal with its parts (and, for "only a date", its calendar event): its id.
    async function insertGoal(userId, goal) {
        const { subjectId, name, due, dueTime, window, parts } = goal;
        const pace = await paceFor(userId);
        const client = await pool.connect();
        let goalId;
        try {
            await client.query('BEGIN');
            goalId = (await client.query(
                `INSERT INTO goals (user_id, subject_id, kind, name, due, due_time, plan_mode, shape, study_from, study_to, exam_period_id, estimate_pace)
                VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12) RETURNING id`,
                [userId, subjectId, goal.kind, name, due, dueTime, goal.planMode, goal.shape, window.from, window.to, goal.periodId, pace]
            )).rows[0].id;
            if (goal.planMode === 'none') {
                // the date goes into the calendar as an event of its own, kept in step by PATCH
                const color = (await client.query('SELECT color FROM subjects WHERE id = $1', [subjectId])).rows[0]?.color ?? null;
                const eventId = (await client.query(
                    `INSERT INTO tasks (kind, user_id, name, color, due, due_time, duration_minutes, reminders)
                    VALUES ('event', $1, $2, $3, $4, $5, $6, '{}') RETURNING id`,
                    [userId, name, color, due, dueTime, EVENT_MINUTES]
                )).rows[0].id;
                await client.query('UPDATE goals SET event_task_id = $2 WHERE id = $1', [goalId, eventId]);
            }
            for (const [i, p] of parts.entries()) {
                await client.query(
                    `INSERT INTO goal_parts (goal_id, name, position, estimate_minutes, estimate_source, role)
                    VALUES ($1, $2, $3, $4, $5, $6)`,
                    [goalId, p.name, i, p.estimate, p.source, p.role || 'part']
                );
            }
            await client.query('COMMIT');
        } catch (err) {
            await client.query('ROLLBACK');
            throw err;
        } finally {
            client.release();
        }
        return goalId;
    }

    router.post('/goals', async (req, res) => {
        const userId = req.user.userId;
        const prepared = await prepareGoal(userId, req.account, req.body || {});
        if (!prepared.goal) return res.status(prepared.status).json(prepared.body);
        const goalId = await insertGoal(userId, prepared.goal);
        res.status(201).json(await goalDetail(userId, goalId));
    });

    router.patch('/goals/:id', async (req, res) => {
        const userId = req.user.userId;
        const id = idParam(req.params.id);
        const current = (await pool.query(
            `SELECT to_char(due, 'YYYY-MM-DD') AS due, status, subject_id, plan_mode,
                to_char(study_from, 'YYYY-MM-DD') AS study_from, to_char(study_to, 'YYYY-MM-DD') AS study_to,
                (SELECT count(*)::int FROM goal_parts WHERE goal_id = goals.id) AS part_count
            FROM goals WHERE id = $1 AND user_id = $2`, [id, userId]
        )).rows[0];
        if (!current) return notFound(res);
        let body = req.body || {};
        const sets = [];
        const params = [id, userId];
        const set = (column, value) => { params.push(value); sets.push(`${column} = $${params.length}`); };
        if (body.name !== undefined) {
            const name = cleanName(body.name, 200);
            if (!name) return invalid(res, 'name');
            set('name', name);
        }
        if (body.kind !== undefined) {
            if (!KINDS.includes(body.kind)) return invalid(res, 'kind');
            set('kind', body.kind);
        }
        if (body.planMode !== undefined) {
            if (!MODES.includes(body.planMode)) return invalid(res, 'planMode');
            // a plan needs topics; "only a date" is only for a goal that has none
            if (body.planMode !== 'none' && current.part_count === 0) return fail(res, 400, 'no_parts', 'A goal needs at least one part');
            if (body.planMode === 'none' && current.part_count > 0) return fail(res, 400, 'has_parts', 'A goal with parts is planned');
            set('plan_mode', body.planMode);
        }
        if (body.studyFrom !== undefined || body.studyTo !== undefined) {
            const window = cleanWindow(
                body.studyFrom !== undefined ? body.studyFrom : current.study_from,
                body.studyTo !== undefined ? body.studyTo : current.study_to
            );
            if (!window) return invalid(res, 'studyFrom');
            if (body.studyTo && window.to < (await getClock(pool, userId)).today) return invalid(res, 'studyTo');
            if (body.studyFrom !== undefined) set('study_from', window.from);
            if (body.studyTo !== undefined) set('study_to', window.to);
        }
        if (body.shape !== undefined) {
            const shape = cleanShape(body.shape);
            if (shape === undefined) return invalid(res, 'shape');
            set('shape', shape);
        }
        if (body.status !== undefined) {
            if (!STATUSES.includes(body.status)) return invalid(res, 'status');
            // active again counts toward the free plan's one active goal per subject
            if (body.status === 'active' && current.status !== 'active' && await refuseOverLimit(pool, res, req.account, 'goals', { subjectId: current.subject_id })) return;
            set('status', body.status);
        }
        let periodDue = null;
        if (body.examPeriodId !== undefined) {
            if (body.examPeriodId === null) set('exam_period_id', null);
            else {
                const periodId = idParam(body.examPeriodId);
                periodDue = await periodStart(pool, userId, periodId);
                if (!periodDue) return notFound(res);
                set('exam_period_id', periodId);
            }
        }
        // a new period moves the date to its start unless the request names a date
        if (body.due === undefined && periodDue) body = { ...body, due: periodDue };
        if (body.due !== undefined) {
            const due = cleanDate(body.due);
            if (!due) return invalid(res, 'due');
            if (due !== current.due && due < (await getClock(pool, userId)).today) return fail(res, 400, 'due_in_past', 'The due date is in the past');
            set('due', due);
        }
        if (body.dueTime !== undefined) {
            if (body.dueTime !== null && (typeof body.dueTime !== 'string' || !TIME.test(body.dueTime))) return invalid(res, 'dueTime');
            set('due_time', body.dueTime);
        }
        if (body.subjectId !== undefined) {
            const subjectId = idParam(body.subjectId);
            if (!(await ownedSubject(pool, userId, subjectId))) return notFound(res);
            set('subject_id', subjectId);
        }
        if (body.grade !== undefined) {
            // a grade, in the account's scale, only on finished work; null takes it back
            if (body.grade !== null) {
                const points = toPoints(body.grade, await scaleOf(userId));
                if (points == null) return invalid(res, 'grade');
                const status = body.status ?? (await pool.query('SELECT status FROM goals WHERE id = $1', [id])).rows[0].status;
                if (status !== 'done') return fail(res, 400, 'goal_not_done', 'Only finished work can get a grade');
                set('grade', points);
                sets.push('graded_at = now()');
            } else {
                set('grade', null);
                sets.push('graded_at = NULL');
            }
        }
        if (sets.length === 0) return invalid(res, 'body');
        await pool.query(`UPDATE goals SET ${sets.join(', ')} WHERE id = $1 AND user_id = $2`, params);
        await touchGoal(pool, id);
        if (body.name !== undefined || body.due !== undefined || body.dueTime !== undefined) {
            // the calendar event of a date-only goal follows its name, day and time
            await pool.query(
                `UPDATE tasks SET name = goals.name, due = goals.due, due_time = goals.due_time
                FROM goals WHERE goals.id = $1 AND goals.user_id = $2 AND tasks.id = goals.event_task_id AND tasks.user_id = $2`,
                [id, userId]
            );
            changed(userId);
        }
        res.json(await goalDetail(userId, id));
    });

    router.delete('/goals/:id', async (req, res) => {
        const userId = req.user.userId;
        const id = idParam(req.params.id);
        const mode = req.query.sessions === undefined ? 'keep' : req.query.sessions;
        if (mode !== 'keep' && mode !== 'delete') return invalid(res, 'sessions');
        if (!(await ownedGoal(pool, userId, id))) return notFound(res);
        let removed = 0;
        await inTransaction(async (client) => {
            // the goal before its tasks, in the same order as POST /replan (no deadlock between them)
            await client.query('SELECT id FROM goals WHERE id = $1 AND user_id = $2 FOR UPDATE', [id, userId]);
            const partIds = (await client.query('SELECT id FROM goal_parts WHERE goal_id = $1', [id])).rows.map((r) => r.id);
            if (mode === 'delete') {
                const doomed = await pendingTaskIds(client, userId, partIds, await getClock(client, userId));
                if (doomed.length) removed = (await client.query('DELETE FROM tasks WHERE id = ANY($1::int[]) AND user_id = $2', [doomed, userId])).rowCount;
            }
            await unpinParts(client, userId, partIds);
            // the calendar event of a date-only goal goes with it
            await client.query('DELETE FROM tasks WHERE user_id = $2 AND id = (SELECT event_task_id FROM goals WHERE id = $1 AND user_id = $2)', [id, userId]);
            await client.query('DELETE FROM goals WHERE id = $1 AND user_id = $2', [id, userId]); // parts go, tasks keep (goal_part_id -> null)
        });
        changed(userId);
        res.json({ ok: true, removedSessions: removed });
    });

    // ---------- parts ----------
    async function ownedGoal(db, userId, id) {
        if (id == null) return null;
        return (await db.query('SELECT id FROM goals WHERE id = $1 AND user_id = $2', [id, userId])).rows[0] || null;
    }

    async function ownedPart(db, userId, id) {
        if (id == null) return null;
        return (await db.query(
            `SELECT goal_parts.id, goal_parts.goal_id, goal_parts.done_at FROM goal_parts
            JOIN goals ON goals.id = goal_parts.goal_id WHERE goal_parts.id = $1 AND goals.user_id = $2`,
            [id, userId]
        )).rows[0] || null;
    }

    async function partDetail(userId, goalId, partId) {
        const goal = await goalDetail(userId, goalId);
        return goal.parts.find((p) => p.id === partId);
    }

    router.post('/goals/:id/parts', async (req, res) => {
        const userId = req.user.userId;
        const goalId = idParam(req.params.id);
        if (!(await ownedGoal(pool, userId, goalId))) return notFound(res);
        const [part] = cleanParts([req.body || {}]) || [];
        if (!part) return invalid(res, 'part');
        const client = await pool.connect();
        let partId;
        try {
            await client.query('BEGIN');
            await client.query('SELECT id FROM goals WHERE id = $1 FOR UPDATE', [goalId]);
            const count = (await client.query('SELECT count(*)::int AS n FROM goal_parts WHERE goal_id = $1', [goalId])).rows[0].n;
            if (count >= MAX_PARTS) {
                await client.query('ROLLBACK');
                return invalid(res, 'parts');
            }
            // a review part stays last
            const next = (await client.query(
                "SELECT COALESCE(max(position), -1) + 1 AS n FROM goal_parts WHERE goal_id = $1 AND role = 'part'", [goalId]
            )).rows[0].n;
            await client.query("UPDATE goal_parts SET position = position + 1 WHERE goal_id = $1 AND position >= $2", [goalId, next]);
            partId = (await client.query(
                `INSERT INTO goal_parts (goal_id, name, position, estimate_minutes, estimate_source)
                VALUES ($1, $2, $3, $4, $5) RETURNING id`,
                [goalId, part.name, next, part.estimate, part.source]
            )).rows[0].id;
            await client.query('COMMIT');
        } catch (err) {
            await client.query('ROLLBACK').catch(() => {});
            throw err;
        } finally {
            client.release();
        }
        await touchGoal(pool, goalId);
        res.status(201).json(await partDetail(userId, goalId, partId));
    });

    const sumMinutes = (rows) => rows.reduce((sum, r) => sum + (r.duration_minutes ?? 0), 0);

    // Deletes only the sessions that are still replaceable at delete time (the caller classified them
    // from an earlier read; the phone may have ticked, pinned or annotated one since, and PUT /api/tasks
    // takes no goal lock). Returns the rows really deleted: [{ id, duration_minutes }].
    async function deleteReplaceable(client, userId, ids) {
        if (!ids.length) return [];
        return (await client.query(
            `DELETE FROM tasks WHERE id = ANY($1::int[]) AND user_id = $2 AND goal_part_id IS NOT NULL
                AND NOT COALESCE(done, false) AND NOT COALESCE(plan_pinned, false)
                AND NOT EXISTS (SELECT 1 FROM session_tasks WHERE session_tasks.task_id = tasks.id AND session_tasks.time_ms > 0)
                AND NOT ${ATTACHED}
            RETURNING id, duration_minutes`,
            [ids, userId]
        )).rows;
    }

    // Locks the goal of one of my parts: goal before parts and tasks, the order POST /replan uses.
    async function lockGoalOfPart(client, userId, partId) {
        await client.query(
            `SELECT goals.id FROM goals JOIN goal_parts ON goal_parts.goal_id = goals.id
            WHERE goal_parts.id = $1 AND goals.user_id = $2 FOR UPDATE OF goals`,
            [partId, userId]
        );
    }

    // Finishing a part (inside the caller's transaction): its credit is kept, its replaceable sessions go,
    // their minutes count as freed. Returns how many tasks were deleted.
    async function finishPart(client, userId, part) {
        const clock = await getClock(client, userId);
        const sessions = await loadSessions(client, userId, [part.id]);
        const credit = Math.round(sessions.reduce((sum, s) => sum + sessionCredit(s), 0));
        const gone = sessions.filter((s) => isReplaceable(s, clock));
        await client.query('UPDATE goal_parts SET done_at = now(), actual_minutes = $2 WHERE id = $1', [part.id, credit]);
        if (!gone.length) return 0;
        const deleted = await deleteReplaceable(client, userId, gone.map((s) => s.taskId));
        if (deleted.length) await client.query('UPDATE goals SET freed_minutes = freed_minutes + $2 WHERE id = $1', [part.goal_id, sumMinutes(deleted)]);
        return deleted.length;
    }

    router.patch('/parts/:id', async (req, res) => {
        const userId = req.user.userId;
        const partId = idParam(req.params.id);
        if (!(await ownedPart(pool, userId, partId))) return notFound(res);
        const body = req.body || {};
        const sets = [];
        const params = [partId];
        const set = (column, value) => { params.push(value); sets.push(`${column} = $${params.length}`); };
        if (body.name !== undefined) {
            const name = cleanName(body.name, 200);
            if (!name) return invalid(res, 'name');
            set('name', name);
        }
        if (body.estimateMinutes !== undefined) {
            const estimate = cleanEstimate(body.estimateMinutes);
            if (estimate == null) return invalid(res, 'estimateMinutes');
            set('estimate_minutes', estimate);
            set('estimate_source', 'manual');
        }
        if (body.doneAt === undefined && sets.length === 0) return invalid(res, 'body');
        let removed = 0;
        let goalId;
        const found = await inTransaction(async (client) => {
            await lockGoalOfPart(client, userId, partId);
            const part = (await client.query(
                `SELECT goal_parts.id, goal_parts.goal_id, goal_parts.done_at FROM goal_parts
                JOIN goals ON goals.id = goal_parts.goal_id WHERE goal_parts.id = $1 AND goals.user_id = $2 FOR UPDATE OF goal_parts`,
                [partId, userId]
            )).rows[0];
            if (!part) return false;
            goalId = part.goal_id;
            if (sets.length) await client.query(`UPDATE goal_parts SET ${sets.join(', ')} WHERE id = $1`, params);
            if (body.doneAt !== undefined) {
                if (body.doneAt && !part.done_at) removed = await finishPart(client, userId, part);
                else if (!body.doneAt && part.done_at) await client.query('UPDATE goal_parts SET done_at = NULL, actual_minutes = NULL WHERE id = $1', [partId]);
            }
            return true;
        });
        if (!found) return notFound(res);
        await touchPart(pool, partId);
        if (removed) changed(userId);
        res.json(await partDetail(userId, goalId, partId));
    });

    router.delete('/parts/:id', async (req, res) => {
        const userId = req.user.userId;
        const partId = idParam(req.params.id);
        let removed = 0;
        const found = await inTransaction(async (client) => {
            await lockGoalOfPart(client, userId, partId);
            const part = (await client.query(
                `SELECT goal_parts.id FROM goal_parts JOIN goals ON goals.id = goal_parts.goal_id
                WHERE goal_parts.id = $1 AND goals.user_id = $2 FOR UPDATE OF goal_parts`,
                [partId, userId]
            )).rows[0];
            if (!part) return false;
            const doomed = await pendingTaskIds(client, userId, [partId], await getClock(client, userId)); // past ones stay as plain tasks
            if (doomed.length) removed = (await client.query('DELETE FROM tasks WHERE id = ANY($1::int[]) AND user_id = $2', [doomed, userId])).rowCount;
            await unpinParts(client, userId, [partId]);
            await client.query('DELETE FROM goal_parts WHERE id = $1', [partId]);
            return true;
        });
        if (!found) return notFound(res);
        if (removed) changed(userId);
        res.json({ ok: true, removedSessions: removed });
    });

    router.put('/goals/:id/parts/order', async (req, res) => {
        const userId = req.user.userId;
        const goalId = idParam(req.params.id);
        if (!(await ownedGoal(pool, userId, goalId))) return notFound(res);
        const ids = req.body && req.body.ids;
        if (!Array.isArray(ids) || !ids.every((x) => idParam(x))) return invalid(res, 'ids');
        const client = await pool.connect();
        try {
            await client.query('BEGIN');
            const have = (await client.query('SELECT id FROM goal_parts WHERE goal_id = $1 FOR UPDATE', [goalId])).rows.map((r) => r.id);
            if (ids.length !== have.length || new Set(ids).size !== ids.length || !ids.every((x) => have.includes(Number(x)))) {
                await client.query('ROLLBACK');
                return invalid(res, 'ids');
            }
            for (const [i, partId] of ids.entries()) await client.query('UPDATE goal_parts SET position = $2 WHERE id = $1', [partId, i]);
            await client.query('COMMIT');
        } catch (err) {
            await client.query('ROLLBACK').catch(() => {});
            throw err;
        } finally {
            client.release();
        }
        res.json((await goalDetail(userId, goalId)).parts);
    });

    // ---------- grades without a goal (oral grades, quizzes, homework checks) ----------
    // { id, subjectId, name, kind: written | oral, grade (account's scale), day }
    const gradeView = (row, scale) => ({
        id: row.id, subjectId: row.subject_id, name: row.name, kind: row.kind, grade: fromPoints(Number(row.grade), scale), day: row.day,
    });
    const GRADE_COLUMNS = `id, subject_id, name, kind, grade, to_char(day, 'YYYY-MM-DD') AS day`;

    // body -> { values } in points, or { field } that is wrong; partial: only the fields sent
    async function cleanGrade(userId, body, partial) {
        const out = {};
        if (!partial || body.subjectId !== undefined) {
            const subjectId = idParam(body.subjectId);
            if (!(await ownedSubject(pool, userId, subjectId))) return { missing: true };
            out.subject_id = subjectId;
        }
        if (!partial || body.name !== undefined) {
            const name = cleanName(body.name, 100);
            if (!name) return { field: 'name' };
            out.name = name;
        }
        if (!partial || body.kind !== undefined) {
            if (!GRADE_KINDS.includes(body.kind)) return { field: 'kind' };
            out.kind = body.kind;
        }
        if (!partial || body.grade !== undefined) {
            const points = toPoints(body.grade, await scaleOf(userId));
            if (points == null) return { field: 'grade' };
            out.grade = points;
        }
        if (!partial || body.day !== undefined) {
            const day = cleanDate(body.day);
            if (!day) return { field: 'day' };
            out.day = day;
        }
        return { values: out };
    }

    router.get('/grades', async (req, res) => {
        const userId = req.user.userId;
        let subjectId = null;
        if (req.query.subject !== undefined) {
            subjectId = idParam(req.query.subject);
            if (subjectId == null) return invalid(res, 'subject');
        }
        const rows = (await pool.query(
            `SELECT ${GRADE_COLUMNS} FROM grades WHERE user_id = $1 AND ($2::int IS NULL OR subject_id = $2) ORDER BY day DESC, id DESC`,
            [userId, subjectId]
        )).rows;
        const scale = await scaleOf(userId);
        res.json(rows.map((r) => gradeView(r, scale)));
    });

    router.post('/grades', async (req, res) => {
        const userId = req.user.userId;
        const { field, missing, values } = await cleanGrade(userId, req.body || {}, false);
        if (missing) return notFound(res);
        if (field) return invalid(res, field);
        const row = (await pool.query(
            `INSERT INTO grades (user_id, subject_id, name, kind, grade, day) VALUES ($1, $2, $3, $4, $5, $6) RETURNING ${GRADE_COLUMNS}`,
            [userId, values.subject_id, values.name, values.kind, values.grade, values.day]
        )).rows[0];
        res.status(201).json(gradeView(row, await scaleOf(userId)));
    });

    router.patch('/grades/:id', async (req, res) => {
        const userId = req.user.userId;
        const id = idParam(req.params.id);
        if (id == null) return notFound(res);
        const { field, missing, values } = await cleanGrade(userId, req.body || {}, true);
        if (missing) return notFound(res);
        if (field) return invalid(res, field);
        const keys = Object.keys(values);
        if (keys.length === 0) return invalid(res, 'body');
        const row = (await pool.query(
            `UPDATE grades SET ${keys.map((k, i) => `${k} = $${i + 3}`).join(', ')} WHERE id = $1 AND user_id = $2 RETURNING ${GRADE_COLUMNS}`,
            [id, userId, ...keys.map((k) => values[k])]
        )).rows[0];
        if (!row) return notFound(res);
        res.json(gradeView(row, await scaleOf(userId)));
    });

    router.delete('/grades/:id', async (req, res) => {
        const id = idParam(req.params.id);
        const { rowCount } = id == null ? { rowCount: 0 } : await pool.query('DELETE FROM grades WHERE id = $1 AND user_id = $2', [id, req.user.userId]);
        if (!rowCount) return notFound(res);
        res.json({ ok: true });
    });

    // ---------- settings ----------
    async function settingsView(userId, account) {
        const clock = await getClock(pool, userId);
        const windows = (await pool.query(
            `SELECT weekday, to_char(start_time, 'HH24:MI') AS start, to_char(end_time, 'HH24:MI') AS "end"
            FROM study_windows WHERE user_id = $1 ORDER BY weekday, start_time, id`,
            [userId]
        )).rows;
        const user = (await pool.query('SELECT grade_scale, grade_written_weight, study_mode FROM users WHERE id = $1', [userId])).rows[0];
        return {
            windows: windows.map((w) => ({ weekday: w.weekday, start: w.start, end: w.end })),
            sessionMinutes: clock.sessionMinutes,
            dailyMaxMinutes: clock.dailyMaxMinutes,
            aiAuto: clock.aiAuto,
            gradeScale: user.grade_scale,
            gradeWrittenWeight: user.grade_written_weight,
            studyMode: user.study_mode,
            aiAvailable: makeAiClient() !== null && hasAiAccess(account),
        };
    }

    router.get('/settings', async (req, res) => {
        res.json(await settingsView(req.user.userId, req.account));
    });

    router.put('/settings', async (req, res) => {
        const userId = req.user.userId;
        const body = req.body || {};
        let windows = null;
        if (body.windows !== undefined) {
            if (!Array.isArray(body.windows) || body.windows.length > 50) return fail(res, 400, 'invalid_window', 'windows must be a list');
            windows = [];
            for (const w of body.windows) {
                const ok = w && Number.isInteger(w.weekday) && w.weekday >= 1 && w.weekday <= 7
                    && typeof w.start === 'string' && typeof w.end === 'string' && TIME.test(w.start) && TIME.test(w.end) && w.start < w.end;
                if (!ok) return fail(res, 400, 'invalid_window', 'Invalid study window');
                windows.push(w);
            }
        }
        const sets = [];
        const params = [userId];
        const set = (column, value) => { params.push(value); sets.push(`${column} = $${params.length}`); };
        if (body.sessionMinutes !== undefined) {
            if (!Number.isInteger(body.sessionMinutes) || body.sessionMinutes < 15 || body.sessionMinutes > 180) return invalid(res, 'sessionMinutes');
            set('study_session_minutes', body.sessionMinutes);
        }
        if (body.dailyMaxMinutes !== undefined) {
            if (!Number.isInteger(body.dailyMaxMinutes) || body.dailyMaxMinutes < 15 || body.dailyMaxMinutes > 720) return invalid(res, 'dailyMaxMinutes');
            set('study_daily_max_minutes', body.dailyMaxMinutes);
        }
        if (body.aiAuto !== undefined) {
            if (typeof body.aiAuto !== 'boolean') return invalid(res, 'aiAuto');
            set('study_ai_auto', body.aiAuto);
        }
        if (body.gradeScale !== undefined) {
            if (!SCALES.includes(body.gradeScale)) return invalid(res, 'gradeScale');
            set('grade_scale', body.gradeScale);
        }
        if (body.gradeWrittenWeight !== undefined) {
            if (cleanWeight(body.gradeWrittenWeight) === null) return invalid(res, 'gradeWrittenWeight');
            set('grade_written_weight', body.gradeWrittenWeight);
        }
        if (body.studyMode !== undefined) {
            if (!STUDY_MODES.includes(body.studyMode)) return invalid(res, 'studyMode');
            set('study_mode', body.studyMode);
        }
        const client = await pool.connect();
        try {
            await client.query('BEGIN');
            if (windows) {
                await client.query('DELETE FROM study_windows WHERE user_id = $1', [userId]);
                for (const w of windows) {
                    await client.query(
                        'INSERT INTO study_windows (user_id, weekday, start_time, end_time) VALUES ($1, $2, $3, $4)',
                        [userId, w.weekday, w.start, w.end]
                    );
                }
            }
            if (sets.length) await client.query(`UPDATE users SET ${sets.join(', ')} WHERE id = $1`, params);
            await client.query('COMMIT');
        } catch (err) {
            await client.query('ROLLBACK');
            throw err;
        } finally {
            client.release();
        }
        res.json(await settingsView(userId, req.account));
    });

    // ---------- plan: preview, apply, "Jetzt lernen", unpin ----------
    // The plan as applying it now would write it: the loaded input, the planner's result, its
    // fingerprint and the preview.
    async function currentPlan(db, userId) {
        const loaded = await loadPlanInput(db, userId);
        let result;
        try {
            result = plan(loaded.input);
        } catch (err) {
            if (err instanceof TypeError) throw new PlanInputError(err.message);
            throw err;
        }
        const ids = (status) => loaded.sessions.filter((s) => s.status === status).map((s) => s.taskId).sort((a, b) => a - b);
        const hash = inputHash(loaded.input, { replaceable: ids('replaceable'), missed: ids('missed'), result });
        return { ...loaded, result, hash, preview: previewOf(loaded.goals, loaded.sessions, result, hash) };
    }

    const planInputFailed = (res, err) => {
        if (!(err instanceof PlanInputError)) throw err;
        return fail(res, 400, 'invalid_input', 'Invalid plan input');
    };

    // Only tasks that are sessions of my goals (spec §6: the planner writes nothing else).
    const MY_SESSION = `goal_part_id IN (SELECT goal_parts.id FROM goal_parts
        JOIN goals ON goals.id = goal_parts.goal_id WHERE goals.user_id = $2)`;

    router.get('/plan', async (req, res) => {
        try {
            res.json((await currentPlan(pool, req.user.userId)).preview);
        } catch (err) {
            planInputFailed(res, err);
        }
    });

    // Writes the plan, all or nothing: computed again inside the transaction. With a hash (POST /replan:
    // the preview's inputHash) nothing changes when the plan is not that one: { stale: fresh preview };
    // without one (a goal just made by the AI) the plan as it is now. → { ok } | { stale } | { badMoves }.
    // Throws PlanInputError when the planner refuses its input.
    async function applyPlan(userId, { hash = null, moves = [] } = {}) {
        const outcome = await inTransaction(async (client) => {
            // two applies (or an apply and a goal edit) take turns; the sessions can't change under us
            await client.query(`SELECT id FROM goals WHERE user_id = $1 AND ${ACTIVE_GOAL_SQL} ORDER BY id FOR UPDATE OF goals`, [userId]);
            await client.query(
                `SELECT tasks.id FROM tasks
                JOIN goal_parts ON goal_parts.id = tasks.goal_part_id
                JOIN goals ON goals.id = goal_parts.goal_id
                WHERE tasks.user_id = $1 AND goals.user_id = $1 AND ${ACTIVE_GOAL_SQL}
                ORDER BY tasks.id FOR UPDATE OF tasks`,
                [userId]
            );
            const current = await currentPlan(client, userId);
            if (hash !== null && current.hash !== hash) throw new Rollback({ stale: current.preview });

            const gone = current.sessions.filter((s) => s.status !== 'kept').map((s) => s.taskId);
            if (gone.length) {
                // a missed session with a note, group, collection or share is kept as a plain task, the
                // rest goes (ruling 28; a replaceable one with an attachment is already 'kept')
                await client.query(
                    `UPDATE tasks SET goal_part_id = NULL, plan_pinned = false
                    WHERE id = ANY($1::int[]) AND user_id = $2 AND ${MY_SESSION} AND ${ATTACHED}`,
                    [gone, userId]
                );
                await client.query(`DELETE FROM tasks WHERE id = ANY($1::int[]) AND user_id = $2 AND ${MY_SESSION} AND NOT ${ATTACHED}`, [gone, userId]);
            }
            const colors = new Map((await client.query(
                'SELECT id, color FROM subjects WHERE user_id = $1', [userId]
            )).rows.map((r) => [r.id, r.color]));
            const parts = new Map(current.goals.flatMap(({ goal, parts: list }) => list.map((p) => [p.id, { name: p.name, color: colors.get(goal.subjectId) ?? null }])));
            // a session moved in the preview goes where it was put, pinned: the next replan leaves it there
            if (moves.some((m) => m.key >= current.result.sessions.length)) throw new Rollback({ badMoves: true });
            const moved = new Map(moves.map((m) => [m.key, m]));
            const rows = current.result.sessions.map((s, key) => {
                const m = moved.get(key);
                return { ...s, ...parts.get(s.partId), ...(m ? { date: m.date, time: m.time, pinned: true } : { pinned: false }) };
            });
            if (rows.length) {
                await client.query(
                    `INSERT INTO tasks (kind, user_id, name, color, due, due_time, duration_minutes, goal_part_id, plan_pinned, reminders)
                    SELECT 'task', $1, name, color, due, due_time, minutes, part_id, pinned, '{}'
                    FROM unnest($2::text[], $3::text[], $4::date[], $5::time[], $6::int[], $7::int[], $8::boolean[])
                        AS s(name, color, due, due_time, minutes, part_id, pinned)`,
                    [userId, rows.map((r) => r.name), rows.map((r) => r.color), rows.map((r) => r.date),
                        rows.map((r) => r.time), rows.map((r) => r.minutes), rows.map((r) => r.partId), rows.map((r) => r.pinned)]
                );
            }
            // only the goals just planned (goals of an archived subject keep theirs)
            await client.query('UPDATE goals SET freed_minutes = 0, behind_notified_minutes = 0 WHERE user_id = $1 AND id = ANY($2::int[])', [userId, current.goals.map((g) => g.goal.id)]);
            return { ok: true };
        });
        if (outcome.ok) changed(userId);
        return outcome;
    }

    // All or nothing; when the plan is not the one the preview showed (inputHash), nothing changes
    // and the fresh preview comes back with 409.
    router.post('/replan', async (req, res) => {
        const userId = req.user.userId;
        const hash = req.body && req.body.inputHash;
        if (typeof hash !== 'string' || !/^[0-9a-f]{64}$/.test(hash)) return invalid(res, 'inputHash');
        const moves = cleanMoves(req.body.moves);
        if (!moves) return invalid(res, 'moves');
        let outcome;
        try {
            outcome = await applyPlan(userId, { hash, moves });
        } catch (err) {
            return planInputFailed(res, err);
        }
        if (outcome.badMoves) return invalid(res, 'moves');
        if (outcome.stale) return res.status(409).json({ error: 'The plan has changed', code: 'plan_changed', preview: outcome.stale });
        res.json({ ok: true });
    });

    // "Jetzt lernen": a pinned session of this part for now (slots: now rounded down to 5 minutes;
    // days: today without a time), as long as the session length. Only for a goal that is planned
    // (active, subject not archived) and whose day isn't over.
    router.post('/parts/:id/now', async (req, res) => {
        const userId = req.user.userId;
        const part = (await pool.query(
            `SELECT goal_parts.id, goal_parts.name, goals.plan_mode, to_char(goals.due, 'YYYY-MM-DD') AS due,
                subjects.color, (${ACTIVE_GOAL_SQL}) AS active
            FROM goal_parts
            JOIN goals ON goals.id = goal_parts.goal_id
            JOIN subjects ON subjects.id = goals.subject_id
            WHERE goal_parts.id = $2 AND goals.user_id = $1`,
            [userId, idParam(req.params.id)]
        )).rows[0];
        if (!part) return notFound(res);
        if (!part.active) return fail(res, 400, 'goal_not_active', 'The goal is not active');
        const clock = await getClock(pool, userId);
        if (part.due < clock.today) return fail(res, 400, 'due_in_past', 'The due date is in the past');
        const time = part.plan_mode === 'slots' ? toHHMM(Math.floor(clock.nowMinutes / 5) * 5) : null;
        const id = (await pool.query(
            `INSERT INTO tasks (kind, user_id, name, color, due, due_time, duration_minutes, goal_part_id, plan_pinned, reminders)
            VALUES ('task', $1, $2, $3, $4, $5, $6, $7, true, '{}') RETURNING id`,
            [userId, part.name, part.color, clock.today, time, clock.sessionMinutes, part.id]
        )).rows[0].id;
        await touchPart(pool, part.id);
        changed(userId);
        res.status(201).json({ task: await loadTask(id, userId) });
    });

    // A planned session moved or made shorter by hand: { date?, time?, minutes? }. Done ones are not
    // changed. The session is pinned from then on (the planner leaves it where it was put).
    router.patch('/sessions/:taskId', async (req, res) => {
        const userId = req.user.userId;
        const taskId = idParam(req.params.taskId);
        const body = req.body || {};
        const sets = [];
        const params = [taskId, userId];
        const set = (column, value) => { params.push(value); sets.push(`${column} = $${params.length}`); };
        if (body.date !== undefined) {
            const date = cleanDate(body.date);
            if (!date) return invalid(res, 'date');
            set('due', date);
        }
        if (body.time !== undefined) {
            if (body.time !== null && (typeof body.time !== 'string' || !TIME.test(body.time))) return invalid(res, 'time');
            set('due_time', body.time);
        }
        if (body.minutes !== undefined) {
            const minutes = cleanEstimate(body.minutes);
            if (minutes == null) return invalid(res, 'minutes');
            set('duration_minutes', minutes);
        }
        if (sets.length === 0) return invalid(res, 'body');
        const row = (await pool.query(
            `UPDATE tasks SET ${sets.join(', ')}, plan_pinned = true
            WHERE id = $1 AND user_id = $2 AND ${MY_SESSION} AND NOT COALESCE(done, false)
            RETURNING goal_part_id`, params
        )).rows[0];
        if (!row) return notFound(res);
        await touchPart(pool, row.goal_part_id);
        changed(userId);
        res.json({ task: await loadTask(taskId, userId) });
    });

    // Gives a session back to the planner.
    router.post('/sessions/:taskId/unpin', async (req, res) => {
        const userId = req.user.userId;
        const { rowCount } = await pool.query(
            `UPDATE tasks SET plan_pinned = false WHERE id = $1 AND user_id = $2 AND ${MY_SESSION}`,
            [idParam(req.params.taskId), userId]
        );
        if (!rowCount) return notFound(res);
        changed(userId);
        res.json({ ok: true });
    });

    // ---------- status and estimates ----------
    // Parts that reached their estimate (credit) but are not ticked off are ticked off now: finishPart keeps
    // their credit, their replaceable sessions go and count as freed time. One goal per transaction, the
    // goal locked first (lock order goal -> tasks). Returns the parts finished: [{ goalId, partId }].
    async function releaseAhead(userId, goalIds) {
        const finished = [];
        for (const id of goalIds) {
            const parts = await inTransaction(async (client) => {
                await client.query('SELECT id FROM goals WHERE id = $1 AND user_id = $2 FOR UPDATE', [id, userId]);
                const [fresh] = await loadGoals(client, userId, { id });
                if (!fresh || fresh.goal.status !== 'active') return [];
                const clock = await getClock(client, userId);
                const { aheadPartIds } = goalStatus({ ...fresh, busy: [] }, clock);
                const open = fresh.parts.filter((p) => !p.doneAt && aheadPartIds.includes(p.id));
                for (const part of open) await finishPart(client, userId, { id: part.id, goal_id: id });
                return open.map((p) => ({ goalId: id, partId: p.id }));
            });
            if (parts.length) await touchGoal(pool, id);
            finished.push(...parts);
        }
        return finished;
    }

    router.get('/status', async (req, res) => {
        const userId = req.user.userId;
        let loaded = await loadPlanInput(pool, userId);
        const ahead = statusOf(loaded).filter(({ g, status }) => status.aheadPartIds.some((pid) => g.parts.find((p) => p.id === pid && !p.doneAt)));
        const autoFinished = ahead.length ? await releaseAhead(userId, ahead.map(({ g }) => g.goal.id)) : [];
        if (autoFinished.length) {
            changed(userId);
            loaded = await loadPlanInput(pool, userId);
        }
        const notified = new Map((await pool.query(
            'SELECT id, behind_notified_minutes FROM goals WHERE user_id = $1', [userId]
        )).rows.map((r) => [r.id, r.behind_notified_minutes]));
        const rows = statusOf(loaded);
        // goals whose day is over in the last two weeks and that are still open: Home asks how they went
        const { today } = await getClock(pool, userId);
        const ended = (await pool.query(
            `SELECT goals.id, goals.name, goals.kind, to_char(goals.due, 'YYYY-MM-DD') AS due, subjects.name AS subject_name
            FROM goals JOIN subjects ON subjects.id = goals.subject_id
            WHERE goals.user_id = $1 AND goals.status = 'active' AND NOT subjects.archived
                AND goals.due < $2::date AND goals.due >= $2::date - 14
            ORDER BY goals.due, goals.id`, [userId, today]
        )).rows;
        res.json({
            ended: ended.map((g) => ({ goalId: g.id, name: g.name, kind: g.kind, due: g.due, subjectName: g.subject_name })),
            goals: rows.map(({ g, status }) => ({
                goalId: g.goal.id, name: g.goal.name, behindMinutes: status.behindMinutes,
                conflictTaskIds: status.conflictTaskIds, freedMinutes: g.goal.freedMinutes,
            })),
            notifiedMinutes: Object.fromEntries(rows.map(({ g }) => [g.goal.id, notified.get(g.goal.id) ?? 0])),
            autoFinished,
            aiAvailable: makeAiClient() !== null && hasAiAccess(req.account),
        });
    });

    // "So lassen": the current deficit counts as seen.
    router.post('/goals/:id/dismiss', async (req, res) => {
        const userId = req.user.userId;
        const id = idParam(req.params.id);
        if (!(await ownedGoal(pool, userId, id))) return notFound(res);
        const mine = statusOf(await loadPlanInput(pool, userId)).find(({ g }) => g.goal.id === id);
        const behind = mine ? mine.status.behindMinutes : 0;
        await pool.query('UPDATE goals SET behind_notified_minutes = $3 WHERE id = $1 AND user_id = $2', [id, userId, behind]);
        res.json({ ok: true, notifiedMinutes: behind });
    });

    // 20 requests that really call the AI per user and day (in memory, spec §4). Called by hand: over the
    // cap the handler only flags the request, so the estimates are answered without AI.
    const aiLimiter = rateLimit({
        windowMs: 24 * 60 * 60 * 1000,
        limit: 20,
        keyGenerator: (req) => String(req.user.userId),
        standardHeaders: false,
        legacyHeaders: false,
        handler: (req, res, next) => { req.aiOverLimit = true; next(); },
    });
    const takeAiSlot = (req, res) => new Promise((resolve, reject) => {
        aiLimiter(req, res, (err) => (err ? reject(err) : resolve(!req.aiOverLimit)));
    });

    router.post('/estimate', async (req, res) => {
        const userId = req.user.userId;
        const body = req.body || {};
        const subjectName = cleanName(body.subjectName, 60);
        if (!subjectName) return invalid(res, 'subjectName');
        if (!KINDS.includes(body.kind)) return invalid(res, 'kind');
        const due = cleanDate(body.due);
        if (!due) return invalid(res, 'due');
        if (!Array.isArray(body.parts) || body.parts.length < 1 || body.parts.length > MAX_PARTS) return invalid(res, 'parts');
        const parts = body.parts.map((p) => cleanName(p, 200));
        if (parts.includes(null)) return invalid(res, 'parts');
        if (body.ai != null && typeof body.ai !== 'boolean') return invalid(res, 'ai');
        let subjectId = null;
        if (body.subjectId != null) {
            subjectId = idParam(body.subjectId);
            if (!(await ownedSubject(pool, userId, subjectId))) return notFound(res);
        }

        const rows = (await pool.query(
            `SELECT goals.subject_id, goals.kind, goal_parts.name, goal_parts.actual_minutes
            FROM goal_parts JOIN goals ON goals.id = goal_parts.goal_id
            WHERE goals.user_id = $1 AND goal_parts.role = 'part' AND goal_parts.done_at IS NOT NULL
                AND goal_parts.actual_minutes > 0`,
            [userId]
        )).rows;
        const sameKind = rows.filter((r) => r.kind === body.kind);
        const history = {
            sameSubjectKind: sameKind.filter((r) => r.subject_id === subjectId).map((r) => r.actual_minutes),
            sameKind: sameKind.map((r) => r.actual_minutes),
            minutesPerPage: rows.flatMap((r) => {
                const pages = pageCount(r.name);
                return pages ? [r.actual_minutes / pages] : [];
            }),
        };
        const named = parts.map((name) => ({ name }));
        let estimates = estimateParts({ parts: named, kind: body.kind, history });

        const clock = await getClock(pool, userId);
        const client = hasAiAccess(req.account) && wantsAi({ ai: body.ai ?? undefined, aiAuto: clock.aiAuto }) ? makeAiClient() : null;
        const open = estimates.flatMap((e, i) => (e.source === 'pages' ? [] : [i])); // pages are exact; the AI sees each part's size
        let aiUsed = false;
        let aiFailed = false;
        if (client && open.length) {
            if (!(await takeAiSlot(req, res))) {
                aiFailed = true;
            } else {
                const days = Math.max(0, Math.round((Date.parse(`${due}T00:00:00Z`) - Date.parse(`${clock.today}T00:00:00Z`)) / 86400000));
                const answers = await askAi({
                    client, model: aiModel(), subjectName, kind: body.kind, daysUntilDue: days, parts: open.map((i) => parts[i]),
                    examples: await pastParts(userId, subjectId),
                });
                const ai = parts.map(() => null);
                open.forEach((i, k) => { ai[i] = answers[k]; });
                aiFailed = answers.every((a) => a == null);
                estimates = estimateParts({ parts: named, kind: body.kind, history, ai });
                aiUsed = estimates.some((e) => e.source === 'ai');
                if (aiUsed) estimates = pacedEstimates(estimates, await paceFor(userId));
            }
        }
        res.json({ estimates, aiUsed, aiFailed });
    });

    // for the AI's "Plan an exam" and "Shorten" (ai.js), which make, plan and read goals the same way
    router.goals = { prepareGoal, insertGoal, applyPlan, goalDetail, currentPlan, PlanInputError, paceFor, pastParts };
    return router;
};
