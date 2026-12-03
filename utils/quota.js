// Daily allowances for the AI features (later part of Quidey Pro): how often an account may use each
// on one day of its own time zone (users.timezone). Counted in daily_quota (migration 048).
//
// take(db, userId, kind) books one use, all in one statement, so two requests at once can't both get
// the last one: → { ok, used, max, day, resetsAt }. giveBack(...) returns it when the work failed.
// The app reads what is left from GET /api/ai/quota.

const { hasMax, hasPro } = require("./access");

const DAILY = {
    // a document / photos / a note read into a study plan, notes or entries
    scan: Number(process.env.QUOTA_SCAN) || 1,
    // a quick-entry line the rules didn't understand, read by the AI
    ai_line: Number(process.env.QUOTA_AI_LINE) || 5,
    // a message to the assistant (Max)
    assistant: Number(process.env.QUOTA_ASSISTANT) || 20,
};
// testers without Max may try the assistant a few times a day
const ASSISTANT_TESTER = Number(process.env.QUOTA_ASSISTANT_TESTER) || 3;

// the assistant's messages a day for this account: Max (and admins) the full allowance, testers a few
const assistantMax = (account) => (hasMax(account) ? DAILY.assistant : ASSISTANT_TESTER);
// the names the app sees
const PUBLIC_NAME = { scan: "scan", ai_line: "aiLine", assistant: "assistant", exam_plan: "examPlan" };

// AI help that creates something (planning an exam, later the AI replan and the syllabus scan):
// open to free accounts too, but few a month, so free use stays cheap; Pro gets a daily allowance.
const EXAM_PLAN = { freeMonthly: 3, proDaily: 10 };

// today in the account's time zone, and when tomorrow starts there (as a timestamp)
const DAY_SQL = `
    SELECT (now() AT TIME ZONE COALESCE(users.timezone, 'Europe/Berlin'))::date AS day,
           (((now() AT TIME ZONE COALESCE(users.timezone, 'Europe/Berlin'))::date + 1)::timestamp
               AT TIME ZONE COALESCE(users.timezone, 'Europe/Berlin')) AS resets_at
    FROM users WHERE users.id = $1`;

// max: this account's allowance when it isn't the standard one (the assistant: assistantMax)
async function take(db, userId, kind, max = DAILY[kind]) {
    const { rows } = await db.query(`
        WITH today AS (${DAY_SQL}),
        booked AS (
            INSERT INTO daily_quota (user_id, day, kind, used)
            SELECT $1, today.day, $2, 1 FROM today WHERE $3 > 0
            ON CONFLICT (user_id, day, kind) DO UPDATE SET used = daily_quota.used + 1
                WHERE daily_quota.used < $3
            RETURNING used
        )
        SELECT today.day, today.resets_at, (SELECT used FROM booked) AS used,
               (SELECT used FROM daily_quota WHERE user_id = $1 AND day = today.day AND kind = $2) AS before
        FROM today`, [userId, kind, max]);
    const row = rows[0];
    const ok = row.used != null;
    return { ok, used: ok ? row.used : row.before ?? max, max, day: row.day, resetsAt: row.resets_at };
}

// today and this month in the account's time zone: { day, month_start, month_end (next month's first day), resets_at }
const MONTH_SQL = `
    SELECT local.day, date_trunc('month', local.day::timestamp)::date AS month_start,
           (date_trunc('month', local.day::timestamp) + interval '1 month')::date AS month_end,
           (date_trunc('month', local.day::timestamp) + interval '1 month') AT TIME ZONE local.tz AS resets_at
    FROM (SELECT (now() AT TIME ZONE COALESCE(timezone, 'Europe/Berlin'))::date AS day,
                 COALESCE(timezone, 'Europe/Berlin') AS tz
          FROM users WHERE id = $1) AS local`;

// Like take, but max per calendar month: the month's other daily rows added up, today's row booked.
// Other days include later ones (left by a time zone change). One statement: other days aren't booked
// meanwhile (only today is), and ON CONFLICT re-checks today's row locked, so two requests at once
// can't both get the last one.
async function takeMonthly(db, userId, kind, max) {
    const { rows } = await db.query(`
        WITH month AS (${MONTH_SQL}),
        earlier AS (
            SELECT COALESCE(sum(daily_quota.used), 0)::int AS used FROM daily_quota, month
            WHERE daily_quota.user_id = $1 AND daily_quota.kind = $2 AND daily_quota.day >= month.month_start
                AND daily_quota.day < month.month_end AND daily_quota.day <> month.day
        ),
        booked AS (
            INSERT INTO daily_quota (user_id, day, kind, used)
            SELECT $1, month.day, $2, 1 FROM month, earlier WHERE earlier.used < $3
            ON CONFLICT (user_id, day, kind) DO UPDATE SET used = daily_quota.used + 1
                WHERE daily_quota.used + (SELECT used FROM earlier) < $3
            RETURNING used
        )
        SELECT month.day, month.resets_at, earlier.used AS earlier, (SELECT used FROM booked) AS used,
               (SELECT used FROM daily_quota WHERE user_id = $1 AND day = month.day AND kind = $2) AS before
        FROM month, earlier`, [userId, kind, max]);
    const row = rows[0];
    const ok = row.used != null;
    return { ok, used: row.earlier + (ok ? row.used : row.before ?? 0), max, day: row.day, resetsAt: row.resets_at, period: "month" };
}

// one "Plan an exam" (or another AI job on its allowance): free 3 a month, Pro 10 a day
const takeExamPlan = (db, account, userId) => (hasPro(account)
    ? take(db, userId, "exam_plan", EXAM_PLAN.proDaily).then((booked) => ({ ...booked, period: "day" }))
    : takeMonthly(db, userId, "exam_plan", EXAM_PLAN.freeMonthly));

// what is left of it: { used, max, period: 'day' | 'month', resetsAt }
async function examPlanStatus(db, account, userId) {
    const { rows: [row] } = await db.query(`
        WITH month AS (${MONTH_SQL}), today AS (${DAY_SQL})
        SELECT month.resets_at AS month_resets_at, today.resets_at AS day_resets_at,
            (SELECT COALESCE(sum(used), 0)::int FROM daily_quota WHERE user_id = $1 AND kind = 'exam_plan' AND day >= month.month_start AND day < month.month_end) AS month_used,
            (SELECT COALESCE(sum(used), 0)::int FROM daily_quota WHERE user_id = $1 AND kind = 'exam_plan' AND day = month.day) AS day_used
        FROM month, today`, [userId]);
    return hasPro(account)
        ? { used: row.day_used, max: EXAM_PLAN.proDaily, period: "day", resetsAt: row.day_resets_at }
        : { used: row.month_used, max: EXAM_PLAN.freeMonthly, period: "month", resetsAt: row.month_resets_at };
}

async function giveBack(db, userId, kind, day) {
    await db.query("UPDATE daily_quota SET used = used - 1 WHERE user_id = $1 AND day = $2 AND kind = $3 AND used > 0", [userId, day, kind]);
}

// { scan: { used, max }, aiLine: { used, max }, assistant: { used, max }, resetsAt }
async function status(db, userId, { assistant = DAILY.assistant } = {}) {
    const { rows } = await db.query(`
        WITH today AS (${DAY_SQL})
        SELECT today.resets_at, daily_quota.kind, daily_quota.used
        FROM today LEFT JOIN daily_quota ON daily_quota.user_id = $1 AND daily_quota.day = today.day`, [userId]);
    const out = { resetsAt: rows[0]?.resets_at ?? null };
    for (const kind of Object.keys(DAILY)) {
        out[PUBLIC_NAME[kind]] = { used: rows.find(row => row.kind === kind)?.used ?? 0, max: kind === "assistant" ? assistant : DAILY[kind] };
    }
    return out;
}

// adds one answer's token numbers to the account's total for the day (numbers only, no content)
async function recordUsage(db, userId, day, { inputTokens, outputTokens }) {
    await db.query(`
        INSERT INTO assistant_usage (user_id, day, calls, input_tokens, output_tokens)
        VALUES ($1, $2, 1, $3, $4)
        ON CONFLICT (user_id, day) DO UPDATE SET calls = assistant_usage.calls + 1,
            input_tokens = assistant_usage.input_tokens + EXCLUDED.input_tokens,
            output_tokens = assistant_usage.output_tokens + EXCLUDED.output_tokens`,
        [userId, day, Math.max(0, Math.round(Number(inputTokens) || 0)), Math.max(0, Math.round(Number(outputTokens) || 0))]);
}

// the answer when nothing is left today
function refuse(res, kind, booked) {
    return res.status(429).json({
        error: booked.period === "month" ? "Nothing left of this this month" : "Nothing left of this today", code: "QUOTA_REACHED",
        kind: PUBLIC_NAME[kind], max: booked.max, resetsAt: booked.resetsAt, ...(booked.period ? { period: booked.period } : {}),
    });
}

// old days aren't needed (called now and then)
async function forgetOldDays(db) {
    // exam_plan counts per month, so its days stay a month
    await db.query("DELETE FROM daily_quota WHERE day < (now() - CASE WHEN kind = 'exam_plan' THEN interval '32 days' ELSE interval '8 days' END)::date");
    await db.query("DELETE FROM assistant_usage WHERE day < (now() - interval '8 days')::date");
}

module.exports = { DAILY, EXAM_PLAN, assistantMax, take, takeMonthly, takeExamPlan, examPlanStatus, giveBack, recordUsage, status, refuse, forgetOldDays };
