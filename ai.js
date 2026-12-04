// The AI features (later part of Quidey Pro, for now with daily allowances, utils/quota.js).
// Mounted at /api/ai, behind authenticateToken + requirePro.
//
//   GET  /api/ai/quota       → { available, scan: { used, max }, aiLine: { used, max }, assistant: { used, max }, resetsAt,
//                                examPlan: { available, used, max, period: 'day' | 'month', resetsAt } }
//   POST /api/ai/parse-entry { text } → { entry, quota }: a quick-entry line the app's own rules
//        didn't understand, read by Claude (utils/ai.js). Uses one "aiLine" of the day (given back
//        when the AI fails). entry = { kind, name, due, time, durationMinutes, color, eventTypeId,
//        reminders, prio, subject? }, checked here like any input; kind 'exam' (with subject and due)
//        is an exam the app makes as a goal of that subject.
// Only the line, today's date and the names of my event types go to Anthropic; nothing is kept.
//   POST /api/ai/plan-exam  (everybody with app access, its own allowance, see below)
//   POST /api/ai/goals/:id/shorten  (the same allowance, see below)
//   POST /api/ai/assistant  (Pro and testers, see below)
//   POST /api/ai/scan       (Pro; a syllabus for everybody with app access, see below)

const express = require("express");
const quota = require("./utils/quota");
const { ask, available, AiError, aiErrorResponse, modelFor } = require("./utils/ai");
const { hasAiAccess, hasAssistant } = require("./utils/access");
const { withPace, exampleLines, REAL_TIME } = require("./utils/studyEstimate");
const assistant = require("./utils/assistant");

const TASK_COLORS = ["red", "orange", "yellow", "green", "teal", "blue", "violet", "pink"];
const LINE_MAX = 500;
const REMINDER_MAX_MINUTES = 7 * 24 * 60;
const PRIO = { high: 80, medium: 50, low: 10 };

const nullable = (schema) => ({ anyOf: [schema, { type: "null" }] });

const ENTRY_SCHEMA = {
    type: "object",
    properties: {
        kind: { type: "string", enum: ["task", "event", "reminder"] },
        name: { type: "string" },
        date: nullable({ type: "string" }),
        time: nullable({ type: "string" }),
        endTime: nullable({ type: "string" }),
        durationMinutes: nullable({ type: "integer" }),
        color: nullable({ type: "string", enum: TASK_COLORS }),
        eventType: nullable({ type: "string" }),
        remindersMinutesBefore: { type: "array", items: { type: "integer" } },
        priority: nullable({ type: "string", enum: ["high", "medium", "low"] }),
    },
    required: ["kind", "name", "date", "time", "endTime", "durationMinutes", "color", "eventType", "remindersMinutesBefore", "priority"],
    additionalProperties: false,
};

// a quick-entry line can also be an exam (the assistant's create_entry, utils/assistant.js, can't)
const LINE_SCHEMA = {
    ...ENTRY_SCHEMA,
    properties: { ...ENTRY_SCHEMA.properties, kind: { type: "string", enum: ["task", "event", "reminder", "exam"] }, subject: nullable({ type: "string" }) },
    required: [...ENTRY_SCHEMA.required, "subject"],
};

const ENTRY_SYSTEM = `You turn one line that a student typed or spoke into their planner into one planner entry.
The line can be German or English and may be informal or come from speech recognition.
- kind: "event" when the line has a time range or names an event type; "reminder" when it only asks to be reminded of something ("Erinnere mich…", "remind me…"); "exam" when it names an exam, test or Klausur/Prüfung/Klassenarbeit of a subject on a day; otherwise "task".
- subject: for an exam the subject's name as written ("Mathe", "maths"), else null.
- name: what the entry is about, in the line's language, without the words for date, time, colour, type, priority or reminder.
- date: YYYY-MM-DD, resolved against today's date given below; a day without a year is the next such day on or after today; null when there is none.
- time / endTime: HH:MM in 24 hours; null when there is none.
- durationMinutes: only when a length is said without an end time.
- color: one of the listed colour names when the line names a colour (in any language), else null.
- eventType: exactly one of the user's event types listed below when the line names it or clearly means it, else null.
- remindersMinutesBefore: minutes before the start for each reminder asked for (a day = 1440), else [].
- priority: only when the line says so.
Never invent details the line doesn't contain.`;

const validDate = (value) => {
    if (typeof value !== "string" || !/^\d{4}-\d{2}-\d{2}$/.test(value)) return null;
    const d = new Date(`${value}T00:00:00Z`);
    return Number.isNaN(d.getTime()) || d.toISOString().slice(0, 10) !== value ? null : value;
};
const validTime = (value) => (typeof value === "string" && /^([01]\d|2[0-3]):[0-5]\d$/.test(value) ? value : null);
const cleanText = (value, max) => (typeof value === "string" ? value.replace(/\s+/g, " ").trim().slice(0, max) : "");
const minutesOf = (time) => Number(time.slice(0, 2)) * 60 + Number(time.slice(3));

// the AI's answer as an entry the app can save: anything unknown or out of range is left out
function cleanEntry(raw, { types, text }) {
    const name = (typeof raw?.name === "string" ? raw.name : "").replace(/\s+/g, " ").trim().slice(0, 200) || text.trim().slice(0, 200);
    const due = validDate(raw?.date);
    // an exam needs its subject (60: a subject's name, study.js) and its day, else it is a task
    const subject = raw?.kind === "exam" && due ? cleanText(raw?.subject, 60) || null : null;
    const kind = ["task", "event", "reminder"].includes(raw?.kind) ? raw.kind : subject ? "exam" : "task";
    const time = validTime(raw?.time);
    const end = validTime(raw?.endTime);
    let durationMinutes = Number.isInteger(raw?.durationMinutes) && raw.durationMinutes > 0 && raw.durationMinutes <= 24 * 60 ? raw.durationMinutes : null;
    if (time && end) {
        // an end at or before the start is the next day
        const span = (minutesOf(end) - minutesOf(time) + 24 * 60) % (24 * 60);
        durationMinutes = span || null;
    }
    const wanted = typeof raw?.eventType === "string" ? raw.eventType.trim().toLowerCase() : "";
    const type = wanted ? (types.find(t => t.name.toLowerCase() === wanted) ?? types.find(t => t.name.toLowerCase().startsWith(wanted) || wanted.startsWith(t.name.toLowerCase()))) : null;
    const reminders = [...new Set((Array.isArray(raw?.remindersMinutesBefore) ? raw.remindersMinutesBefore : [])
        .filter(n => Number.isInteger(n) && n >= 0 && n <= REMINDER_MAX_MINUTES))].sort((a, b) => a - b).slice(0, 5);
    return {
        kind, name, due, time, durationMinutes,
        color: TASK_COLORS.includes(raw?.color) ? raw.color : null,
        eventTypeId: type ? type.id : null,
        reminders,
        prio: PRIO[raw?.priority] ?? null,
        ...(subject && { subject }),
    };
}


// ---------- scanning a document, photos, a note or pasted text ----------
// syllabus: asked for alone (it has its own allowance, see POST /scan)
const SCAN_WANTS = ["plan", "notes", "entries", "syllabus"];
const SCAN_PDF_MAX_BYTES = 10 * 1024 * 1024;
const SCAN_PDF_MAX_PAGES = 20;
const SCAN_IMAGES_MAX = 5;
const SCAN_IMAGE_MAX_BYTES = 2 * 1024 * 1024;
const SCAN_TEXT_MAX = 60000;
const SCAN_PARTS_MAX = 30;
const SCAN_ENTRIES_MAX = 30;
const GOAL_KINDS = ["exam", "assignment", "presentation", "other"];

const SCAN_SCHEMA = {
    type: "object",
    properties: {
        plan: nullable({
            type: "object",
            properties: {
                name: { type: "string" },
                kind: { type: "string", enum: GOAL_KINDS },
                due: nullable({ type: "string" }),
                subject: nullable({ type: "string" }),
                parts: { type: "array", items: { type: "object", properties: { name: { type: "string" }, minutes: { type: "integer" } }, required: ["name", "minutes"], additionalProperties: false } },
            },
            required: ["name", "kind", "due", "subject", "parts"],
            additionalProperties: false,
        }),
        notes: nullable({
            type: "object",
            properties: { title: { type: "string" }, body: { type: "string" } },
            required: ["title", "body"],
            additionalProperties: false,
        }),
        entries: {
            type: "array",
            items: {
                type: "object",
                properties: {
                    kind: { type: "string", enum: ["task", "event"] },
                    name: { type: "string" },
                    date: nullable({ type: "string" }),
                    time: nullable({ type: "string" }),
                    endTime: nullable({ type: "string" }),
                    durationMinutes: nullable({ type: "integer" }),
                },
                required: ["kind", "name", "date", "time", "endTime", "durationMinutes"],
                additionalProperties: false,
            },
        },
    },
    required: ["plan", "notes", "entries"],
    additionalProperties: false,
};

const SCAN_SYSTEM = `You read a student's study material (lecture notes, a script, a syllabus, an exam plan, a worksheet, a timetable, a photo of a board or a page) and turn it into what they ask for. Write in the language of the material.
- plan: a study goal: its name, kind (exam, assignment, presentation, other), the due date when the material states one (YYYY-MM-DD, resolved against today), the subject, and the topics to learn as parts in a sensible learning order, each with realistic minutes for a student to learn it (15 to 600). ${REAL_TIME} Only when asked for, else null.
- notes: study notes with a short title and a body in this line format, one item per line: "# " heading, "## " subheading, "- " bullet, "- [ ] " a checklist item of what to learn or do, "1. " numbered, "> " quote; **bold** for key terms. Summarise and structure, don't copy whole paragraphs. Only when asked for, else null.
- entries: dated things in the material (exams, deadlines, appointments, lessons) as tasks or events: an event has a time or a time span, a task is something to hand in or do by a day. Dates YYYY-MM-DD resolved against today, times HH:MM. Only when asked for, else [].
Never invent dates, times or topics the material doesn't contain.`;

const base64Bytes = (data) => Math.floor((data.length * 3) / 4) - (data.endsWith("==") ? 2 : data.endsWith("=") ? 1 : 0);
const cleanBase64 = (value) => (typeof value === "string" && /^[A-Za-z0-9+/]+={0,2}$/.test(value) ? value : null);

// the picture's real type from its first bytes (what the client says isn't trusted)
function imageType(data) {
    const head = Buffer.from(data.slice(0, 24), "base64");
    if (head[0] === 0xff && head[1] === 0xd8 && head[2] === 0xff) return "image/jpeg";
    if (head.slice(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]))) return "image/png";
    if (head.slice(0, 4).toString("latin1") === "RIFF" && head.slice(8, 12).toString("latin1") === "WEBP") return "image/webp";
    return null;
}

// a rough page count (page objects); 0 when the file doesn't say
const pdfPages = (bytes) => (bytes.toString("latin1").match(/\/Type\s*\/Page(?![s\w])/g) || []).length;

// the part of the request to read: content blocks for Claude, or { error: [status, code, field] }
async function scanContent(pool, userId, source) {
    if (!source || typeof source !== "object") return { error: [400, "INVALID_INPUT", "source"] };
    if (source.kind === "text") {
        const text = typeof source.text === "string" ? source.text.trim() : "";
        if (!text || text.length > SCAN_TEXT_MAX) return { error: [400, "INVALID_INPUT", "text"] };
        return { blocks: [{ type: "text", text: `The material:\n${text}` }] };
    }
    if (source.kind === "note") {
        const id = Number(source.noteId);
        if (!Number.isInteger(id) || id < 1) return { error: [400, "INVALID_INPUT", "noteId"] };
        const { rows } = await pool.query("SELECT title, body FROM notebook_notes WHERE id = $1 AND user_id = $2 AND trashed_at IS NULL", [id, userId]);
        if (!rows[0]) return { error: [404, "NOT_FOUND", "noteId"] };
        const text = `${rows[0].title ?? ""}\n${rows[0].body ?? ""}`.trim();
        if (!text) return { error: [400, "INVALID_INPUT", "noteId"] };
        return { blocks: [{ type: "text", text: `The material (a note):\n${text.slice(0, SCAN_TEXT_MAX)}` }] };
    }
    if (source.kind === "pdf") {
        const data = cleanBase64(source.data);
        if (!data || base64Bytes(data) > SCAN_PDF_MAX_BYTES) return { error: [400, "INVALID_INPUT", "data"] };
        const bytes = Buffer.from(data, "base64");
        if (bytes.slice(0, 5).toString("latin1") !== "%PDF-") return { error: [400, "INVALID_INPUT", "data"] };
        if (pdfPages(bytes) > SCAN_PDF_MAX_PAGES) return { error: [400, "SCAN_TOO_LONG", "data"] };
        return { blocks: [{ type: "document", source: { type: "base64", media_type: "application/pdf", data } }] };
    }
    if (source.kind === "images") {
        const images = Array.isArray(source.images) ? source.images : [];
        if (images.length === 0 || images.length > SCAN_IMAGES_MAX) return { error: [400, "INVALID_INPUT", "images"] };
        const blocks = [];
        for (const image of images) {
            const data = cleanBase64(image?.data);
            const media = data && base64Bytes(data) <= SCAN_IMAGE_MAX_BYTES ? imageType(data) : null;
            if (!media) return { error: [400, "INVALID_INPUT", "images"] };
            blocks.push({ type: "image", source: { type: "base64", media_type: media, data } });
        }
        return { blocks };
    }
    return { error: [400, "INVALID_INPUT", "source"] };
}

// Claude's answer as something the app can show and create: only what was asked for, checked
function cleanScan(raw, wants) {
    let plan = null;
    if (wants.includes("plan") && raw?.plan && typeof raw.plan === "object") {
        const parts = (Array.isArray(raw.plan.parts) ? raw.plan.parts : [])
            .map(part => ({ name: cleanText(part?.name, 200), minutes: Number.isInteger(part?.minutes) ? Math.min(600, Math.max(15, part.minutes)) : 60 }))
            .filter(part => part.name)
            .slice(0, SCAN_PARTS_MAX);
        const name = cleanText(raw.plan.name, 200);
        if (name && parts.length) {
            plan = {
                name,
                kind: GOAL_KINDS.includes(raw.plan.kind) ? raw.plan.kind : "other",
                due: validDate(raw.plan.due),
                subject: cleanText(raw.plan.subject, 60) || null,
                parts,
            };
        }
    }
    let notes = null;
    if (wants.includes("notes") && raw?.notes && typeof raw.notes === "object") {
        const body = (typeof raw.notes.body === "string" ? raw.notes.body : "").replace(/\r\n?/g, "\n").trim().slice(0, 20000);
        if (body) notes = { title: cleanText(raw.notes.title, 120) || body.split("\n")[0].replace(/^#+\s*/, "").slice(0, 120), body };
    }
    const entries = wants.includes("entries") && Array.isArray(raw?.entries)
        ? raw.entries.slice(0, SCAN_ENTRIES_MAX)
            .map(entry => cleanEntry({ ...entry, kind: entry?.kind === "event" ? "event" : "task", remindersMinutesBefore: [], color: null, eventType: null, priority: null }, { types: [], text: "" }))
            .filter(entry => entry.name)
            // an event needs a day
            .map(entry => (entry.kind === "event" && !entry.due ? { ...entry, kind: "task" } : entry))
        : [];
    return { plan, notes, entries };
}

// ---------- a syllabus: the subjects and topics of a topic list ----------
const SYLLABUS_SUBJECTS_MAX = 20;
const SYLLABUS_TOPICS_MAX = 60;
const SYLLABUS_NAME_MAX = 120;

const SYLLABUS_SCHEMA = {
    type: "object",
    properties: {
        subjects: { type: "array", items: { type: "object", properties: { name: { type: "string" }, topics: { type: "array", items: { type: "string" } } }, required: ["name", "topics"], additionalProperties: false } },
    },
    required: ["subjects"],
    additionalProperties: false,
};

const SYLLABUS_SYSTEM = `You read a student's topic list (a syllabus, the topics of an exam, a course outline, a photo of one) and return the subjects it covers, each with its topics in the order given.
Keep the material's wording and language, one topic per item; a list for one subject gives one subject. Add no subjects or topics of your own.`;

// the model's answer: names cleaned (≤ 120 characters), empty and repeated topics dropped, a subject without topics left out
const cleanSyllabus = (raw) => (Array.isArray(raw?.subjects) ? raw.subjects : [])
    .map(subject => ({
        name: cleanText(subject?.name, SYLLABUS_NAME_MAX),
        topics: [...new Set((Array.isArray(subject?.topics) ? subject.topics : []).map(topic => cleanText(topic, SYLLABUS_NAME_MAX)).filter(Boolean))]
            .slice(0, SYLLABUS_TOPICS_MAX),
    }))
    .filter(subject => subject.name && subject.topics.length)
    .slice(0, SYLLABUS_SUBJECTS_MAX);

// ---------- planning an exam from its date and topics ----------
// a goal has at most 40 parts (study.js MAX_PARTS) and an exam gets a review part on top
const EXAM_TOPICS_MAX = 39;
const EXAM_TOPIC_LENGTH = 200;
const EXAM_PARTS_MAX = EXAM_TOPICS_MAX;

const EXAM_PLAN_SCHEMA = {
    type: "object",
    properties: {
        parts: { type: "array", items: { type: "object", properties: { name: { type: "string" }, minutes: { type: "integer" } }, required: ["name", "minutes"], additionalProperties: false } },
    },
    required: ["parts"],
    additionalProperties: false,
};

const EXAM_PLAN_SYSTEM = `You plan a student's learning for one exam. You get the subject, the days until the exam and the topics the student listed.
Return the topics as parts in a sensible learning order (basics first), each with realistic minutes for an average student to learn it well (15 to 1200).
Keep the student's topics and their wording and language; split a topic only when it is clearly too big for one part, merge only exact duplicates. Add no topics of your own and no review part (the app adds one).
${REAL_TIME}`;

// { subjectId, due, topics, name?, examPeriodId? } as sent: { topics, name } or { field } when invalid.
// due and examPeriodId are checked with the goal (study.js prepareGoal).
function readExamRequest(body) {
    const raw = Array.isArray(body?.topics) ? body.topics : null;
    if (!raw || raw.length === 0 || raw.length > EXAM_TOPICS_MAX) return { field: "topics" };
    const topics = raw.map(topic => (typeof topic === "string" && topic.length <= EXAM_TOPIC_LENGTH ? cleanText(topic, EXAM_TOPIC_LENGTH) : ""));
    if (topics.some(topic => !topic)) return { field: "topics" };
    if (body.name !== undefined && body.name !== null && !cleanText(body.name, 200)) return { field: "name" };
    return { topics, name: cleanText(body.name, 200) || null };
}

// the model's parts as goal parts: names cleaned, minutes kept in 15..1200, at most EXAM_PARTS_MAX
const cleanExamParts = (raw) => (Array.isArray(raw?.parts) ? raw.parts : [])
    .map(part => ({ name: cleanText(part?.name, EXAM_TOPIC_LENGTH), minutes: Number.isFinite(part?.minutes) ? Math.min(1200, Math.max(15, Math.round(part.minutes))) : 60 }))
    .filter(part => part.name)
    .slice(0, EXAM_PARTS_MAX);

// ---------- shortening a plan that doesn't fit before the exam ----------
// Only shorter estimates: every topic keeps at least 15 minutes, so the exam stays covered.
const SHORTEN_FLOOR = 15;

const SHORTEN_SCHEMA = {
    type: "object",
    properties: {
        parts: { type: "array", items: { type: "object", properties: { id: { type: "integer" }, minutes: { type: "integer" } }, required: ["id", "minutes"], additionalProperties: false } },
    },
    required: ["parts"],
    additionalProperties: false,
};

const SHORTEN_SYSTEM = `A student's study plan for one exam doesn't fit into the time left. You get the minutes available and the open parts with the minutes each still needs.
Return new remaining minutes per part (by its id) so that their sum is at most the available minutes. Shorten where a part can most likely be learned faster or less deeply (details, extras), keep the basics and the review fuller. Never go below 15 minutes for a part and never above what it still needs.`;

// The model's answer as a proposal: one entry per open part of this goal that gets shorter, its new
// remaining minutes between the floor (or what is left, when less) and what is left now. The new
// estimate is what was studied plus that, at least 15 (study.js cleanEstimate).
function cleanShortening(raw, parts) {
    const open = new Map(parts.filter(part => !part.doneAt && part.remaining > 0).map(part => [part.id, part]));
    const proposal = [];
    for (const answer of Array.isArray(raw?.parts) ? raw.parts : []) {
        const part = open.get(answer?.id);
        if (!part || !Number.isFinite(answer.minutes)) continue;
        open.delete(part.id);
        const wanted = Math.min(part.remaining, Math.max(Math.min(SHORTEN_FLOOR, part.remaining), Math.round(answer.minutes)));
        const newEstimateMinutes = Math.min(part.estimateMinutes, Math.max(SHORTEN_FLOOR, part.credit + wanted));
        if (newEstimateMinutes >= part.estimateMinutes) continue;
        proposal.push({
            id: part.id, name: part.name, estimateMinutes: part.estimateMinutes, remaining: part.remaining,
            newEstimateMinutes, newRemaining: newEstimateMinutes - part.credit,
        });
    }
    return proposal;
}

module.exports = function aiRouter({ pool, study }) {
    const router = express.Router();
    // days older than a week aren't needed any more
    const sweep = setInterval(() => quota.forgetOldDays(pool).catch(() => {}), 6 * 60 * 60 * 1000);
    sweep.unref?.();

    // runs a job on one of today's allowances: refused when none is left, given back when it fails
    // (the job gets the booking, { day, ... }). keepWhen(err): true keeps it used although the job
    // failed, because the failed work was already paid for (the assistant, once the model answered).
    async function withQuota(req, res, kind, job, { keepWhen } = {}) {
        const booked = await quota.take(pool, req.user.userId, kind, kind === "assistant" ? quota.assistantMax(req.account) : undefined);
        if (!booked.ok) return quota.refuse(res, kind, booked);
        try {
            const result = await job(booked);
            res.json({ ...result, quota: await quota.status(pool, req.user.userId, { assistant: quota.assistantMax(req.account) }) });
        } catch (err) {
            if (!keepWhen?.(err)) await quota.giveBack(pool, req.user.userId, kind, booked.day).catch(() => {});
            if (err instanceof AiError) return aiErrorResponse(res, err);
            throw err;
        }
    }

    // available: false when the AI isn't set up here (no ANTHROPIC_API_KEY): the app hides its buttons
    // (and not for accounts without AI access: Pro and admins only, see utils/access.js)
    router.get("/quota", async (req, res) => {
        res.json({
            available: available() && hasAiAccess(req.account),
            ...await quota.status(pool, req.user.userId, { assistant: quota.assistantMax(req.account) }),
            // open to everybody with app access, so only whether the AI is set up here
            examPlan: { available: available(), ...await quota.examPlanStatus(pool, req.account, req.user.userId) },
        });
    });

    //   POST /api/ai/plan-exam { subjectId, due (YYYY-MM-DD), topics: [string] (1..39, ≤ 200 characters), name?, examPeriodId?,
    //        planMode?, dueTime?, studyFrom?, studyTo?, shape?, review? (false: no review part) }
    //        → 201 { goal, planned (false: the planner refused, the goal is unplanned), examPlan }: the AI orders the topics and estimates their minutes, the goal (an
    //        exam, with its review part) is made like POST /api/tester/study/goals and planned like its
    //        POST /replan. Everybody with app access: free 3 a month on the cheaper model, Pro 10 a day
    //        (utils/quota.js takeExamPlan, 429 QUOTA_REACHED when none is left); given back when the AI
    //        fails. The goal is checked before the AI is asked, so a refused goal costs nothing.
    router.post("/plan-exam", async (req, res) => {
        const userId = req.user.userId;
        const input = readExamRequest(req.body);
        if (input.field) return res.status(400).json({ error: "Up to 39 topics of up to 200 characters", code: "INVALID_INPUT", field: input.field });
        const body = req.body;
        const subjectId = Number(body.subjectId);
        const { rows: [me] } = await pool.query(
            `SELECT language, to_char(now() AT TIME ZONE COALESCE(timezone, 'Europe/Berlin'), 'YYYY-MM-DD') AS today,
                EXISTS (SELECT 1 FROM study_windows WHERE user_id = users.id) AS has_windows,
                (SELECT name FROM subjects WHERE id = $2 AND user_id = users.id) AS subject
            FROM users WHERE id = $1`, [userId, Number.isInteger(subjectId) && subjectId > 0 && subjectId <= 2147483647 ? subjectId : null]);
        if (body.review !== undefined && typeof body.review !== "boolean") return res.status(400).json({ error: "Invalid review", code: "INVALID_INPUT", field: "review" });
        // what the user chose in the sheet goes to prepareGoal as POST /goals would get it (checked there)
        const goalBody = (parts) => ({
            subjectId: body.subjectId, due: body.due, examPeriodId: body.examPeriodId, kind: "exam",
            dueTime: body.dueTime, studyFrom: body.studyFrom, studyTo: body.studyTo, shape: body.shape,
            name: input.name || `${me.subject ?? ""} ${me.language === "en" ? "exam" : "Klausur"}`.trim(),
            // when not sent, the GoalSheet's default: timed sessions when study times are set, else whole days
            planMode: body.planMode ?? (me.has_windows ? "slots" : "days"),
            parts: parts.map(part => ({ name: part.name, estimateMinutes: part.minutes, estimateSource: "ai" })),
        });
        const check = await study.prepareGoal(userId, req.account, goalBody(input.topics.map(name => ({ name, minutes: 60 }))));
        if (!check.goal) return res.status(check.status).json(check.body);

        const booked = await quota.takeExamPlan(pool, req.account, userId);
        if (!booked.ok) return quota.refuse(res, "exam_plan", booked);
        let prepared;
        try {
            const days = Math.round((Date.parse(check.goal.due) - Date.parse(me.today)) / 86400000);
            const examples = exampleLines(await study.pastParts(userId, check.goal.subjectId));
            const raw = await ask("plan-exam", {
                system: EXAM_PLAN_SYSTEM,
                content: [`Subject: ${me.subject}`, `Days until the exam: ${days}`, ...examples, "Topics:", ...input.topics.map(topic => `- ${topic}`)].join("\n"),
                schema: EXAM_PLAN_SCHEMA,
                model: modelFor(req.account),
                maxTokens: 4000,
                timeoutMs: 60000,
            });
            const pace = await study.paceFor(userId);
            const parts = cleanExamParts(raw).map(part => ({ ...part, minutes: withPace(part.minutes, pace) }));
            if (parts.length === 0) throw new AiError("AI_FAILED", "no parts");
            prepared = await study.prepareGoal(userId, req.account, goalBody(parts));
            // it passed a moment ago; it can only fail now when something changed meanwhile
            if (!prepared.goal) {
                await quota.giveBack(pool, userId, "exam_plan", booked.day).catch(() => {});
                return res.status(prepared.status).json(prepared.body);
            }
        } catch (err) {
            await quota.giveBack(pool, userId, "exam_plan", booked.day).catch(() => {});
            if (err instanceof AiError) return aiErrorResponse(res, err);
            throw err;
        }
        // review: false leaves out the review part prepareGoal adds to an exam (the sheet's "remove review")
        const goal = body.review === false ? { ...prepared.goal, parts: prepared.goal.parts.filter(part => part.role !== "review") } : prepared.goal;
        const goalId = await study.insertGoal(userId, goal);
        let planned = true;
        try {
            await study.applyPlan(userId);
        } catch (err) {
            // the goal is there either way; its sessions come with the next replan
            if (!(err instanceof study.PlanInputError)) throw err;
            planned = false;
        }
        res.status(201).json({ goal: await study.goalDetail(userId, goalId), planned, examPlan: await quota.examPlanStatus(pool, req.account, userId) });
    });

    //   POST /api/ai/goals/:id/shorten → { proposal: { goalId, shortfall, availableMinutes, parts: [{ id, name, estimateMinutes,
    //        remaining, newEstimateMinutes, newRemaining }] }, examPlan }: when the goal's plan doesn't fit before
    //        its due date (the plan's shortfall), the AI proposes shorter estimates for its open parts.
    //        Writes nothing: the app applies the proposal with PATCH /parts/:id and POST /replan once the
    //        user confirms. 409 FITS when nothing is short (checked first, costs nothing); one use of the
    //        exam_plan allowance like plan-exam, given back when the AI fails or proposes nothing.
    router.post("/goals/:id/shorten", async (req, res) => {
        const userId = req.user.userId;
        const goalId = Number(req.params.id);
        const goal = Number.isInteger(goalId) && goalId > 0 && goalId <= 2147483647 ? await study.goalDetail(userId, goalId) : null;
        if (!goal) return res.status(404).json({ error: "Not found", code: "not_found" });
        let current;
        try {
            current = await study.currentPlan(pool, userId);
        } catch (err) {
            if (err instanceof study.PlanInputError) return res.status(400).json({ error: "Invalid plan input", code: "invalid_input" });
            throw err;
        }
        // an unplanned goal (done, archived, past) has no shortfall
        const shortfall = current.result.shortfall[goalId] ?? 0;
        if (shortfall <= 0) return res.status(409).json({ error: "The plan fits", code: "FITS" });
        const open = goal.parts.filter(part => !part.doneAt && part.remaining > 0);
        const availableMinutes = Math.max(0, open.reduce((sum, part) => sum + part.remaining, 0) - shortfall);

        const booked = await quota.takeExamPlan(pool, req.account, userId);
        if (!booked.ok) return quota.refuse(res, "exam_plan", booked);
        let parts;
        try {
            const raw = await ask("shorten-plan", {
                system: SHORTEN_SYSTEM,
                content: [`Exam: ${goal.name}`, `Minutes available: ${availableMinutes}`, "Parts (id, name, minutes still needed):",
                    ...open.map(part => `- ${part.id}: ${part.name} (${part.remaining})`)].join("\n"),
                schema: SHORTEN_SCHEMA,
                model: modelFor(req.account),
                maxTokens: 2000,
                timeoutMs: 30000,
            });
            parts = cleanShortening(raw, goal.parts);
            if (parts.length === 0) throw new AiError("AI_FAILED", "nothing shortened");
        } catch (err) {
            await quota.giveBack(pool, userId, "exam_plan", booked.day).catch(() => {});
            if (err instanceof AiError) return aiErrorResponse(res, err);
            throw err;
        }
        res.json({ proposal: { goalId, shortfall, availableMinutes, parts }, examPlan: await quota.examPlanStatus(pool, req.account, userId) });
    });

    //   POST /api/ai/assistant { messages: [{ role: 'user' | 'assistant', content }], language: 'de' | 'en' }
    //        → { message, actions, quota }: the assistant (utils/assistant.js, where the actions
    //        are described). Pro, and testers (403 MAX_REQUIRED, the code from when it was Max's, for everybody else, before anything is counted); one "assistant"
    //        of the day (20 for Pro, 3 for a tester without Pro, QUOTA_ASSISTANT_TESTER; 429 QUOTA_REACHED with resetsAt when none is left). It is given back when
    //        the AI fails before the model answered once; after that the message counts even if the
    //        run fails (max_tokens, too many steps), so failing runs can't be repeated for free. Up to 40 messages, the user's up to 2000 characters (longer answers are
    //        shortened, and the message sent back is never longer), the last one the user's; only
    //        the last 10 go to Anthropic. Nothing of the chat is kept here, only the day's token numbers.
    router.post("/assistant", (req, res, next) => {
        if (hasAssistant(req.account)) return next();
        res.status(403).json({ error: "The assistant is part of Quidey Pro", code: "MAX_REQUIRED" });
    }, async (req, res) => {
        const body = assistant.readRequest(req.body);
        if (body.error) return res.status(400).json({ error: "Up to 40 messages of 1 to 2000 characters, the last one yours, and the language", code: "INVALID_INPUT", field: body.error });
        const userId = req.user.userId;
        // the token numbers of every run in which the model answered (numbers only)
        const record = (day, usage) => quota.recordUsage(pool, userId, day, usage).catch(() => {});
        const answered = (err) => (err?.modelCalls ?? 0) > 0;
        await withQuota(req, res, "assistant", async (booked) => {
            let result;
            try {
                result = await assistant.runAssistant({ db: pool, userId, messages: body.messages, language: body.language });
            } catch (err) {
                if (answered(err)) await record(booked.day, err.usage);
                throw err;
            }
            await record(booked.day, result.usage);
            return { message: result.message, actions: result.actions };
        }, { keepWhen: answered });
    });

    //   POST /api/ai/scan { wants: ['plan'|'notes'|'entries'] | ['syllabus'], source } → { result: { plan, notes, entries }, quota }
    //   source: { kind: 'pdf', data (base64), name } | { kind: 'images', images: [{ data }] } (≤ 5)
    //         | { kind: 'note', noteId } (one of mine) | { kind: 'text', text }
    // Pro only; uses the day's scan (given back when it fails). Nothing of it is stored here: the app shows the
    // result and creates what the person keeps through the usual routes.
    // wants ['syllabus'] (alone): a topic list → { result: { subjects: [{ name, topics: [string] }] }, examPlan }, at most
    // 20 subjects of 60 topics, names ≤ 120 characters. Everybody with app access, on the exam_plan allowance and model
    // like plan-exam (given back when the AI fails or finds nothing).
    router.post("/scan", async (req, res) => {
        const userId = req.user.userId;
        const wants = Array.isArray(req.body?.wants) ? [...new Set(req.body.wants)] : [];
        const syllabus = wants.includes("syllabus");
        if (wants.length === 0 || wants.some(want => !SCAN_WANTS.includes(want)) || (syllabus && wants.length > 1)) {
            return res.status(400).json({ error: "Say what to make", code: "INVALID_INPUT", field: "wants" });
        }
        if (!syllabus && !hasAiAccess(req.account)) return res.status(403).json({ error: "The AI features are part of Quidey Pro", code: "PRO_REQUIRED" });
        const content = await scanContent(pool, userId, req.body?.source);
        if (content.error) {
            const [status, code, field] = content.error;
            return res.status(status).json({ error: "This can't be scanned", code, field });
        }
        if (syllabus) {
            const booked = await quota.takeExamPlan(pool, req.account, userId);
            if (!booked.ok) return quota.refuse(res, "exam_plan", booked);
            let subjects;
            try {
                const raw = await ask("scan-syllabus", {
                    system: SYLLABUS_SYSTEM,
                    content: [...content.blocks, { type: "text", text: "Make: the subjects and their topics." }],
                    schema: SYLLABUS_SCHEMA,
                    model: modelFor(req.account),
                    maxTokens: 8000,
                    timeoutMs: 90000,
                });
                subjects = cleanSyllabus(raw);
                if (subjects.length === 0) throw new AiError("AI_FAILED", "no subjects");
            } catch (err) {
                await quota.giveBack(pool, userId, "exam_plan", booked.day).catch(() => {});
                if (err instanceof AiError) return aiErrorResponse(res, err);
                throw err;
            }
            return res.json({ result: { subjects }, examPlan: await quota.examPlanStatus(pool, req.account, userId) });
        }
        const { rows: [me] } = await pool.query(
            `SELECT to_char(now() AT TIME ZONE COALESCE(timezone, 'Europe/Berlin'), 'YYYY-MM-DD') AS today FROM users WHERE id = $1`, [userId]);
        await withQuota(req, res, "scan", async () => {
            const raw = await ask("scan", {
                system: SCAN_SYSTEM,
                content: [
                    ...content.blocks,
                    { type: "text", text: `Today: ${me.today}.\nMake: ${wants.join(", ")}.` },
                ],
                schema: SCAN_SCHEMA,
                maxTokens: 8000,
                timeoutMs: 90000,
            });
            const result = cleanScan(raw, wants);
            if (result.plan) {
                const pace = await study.paceFor(userId);
                result.plan.parts = result.plan.parts.map(part => ({ ...part, minutes: withPace(part.minutes, pace) }));
            }
            return { result };
        });
    });

    // every other route is Pro only
    router.use((req, res, next) => {
        if (hasAiAccess(req.account)) return next();
        res.status(403).json({ error: "The AI features are part of Quidey Pro", code: "PRO_REQUIRED" });
    });

    router.post("/parse-entry", async (req, res) => {
        const text = typeof req.body?.text === "string" ? req.body.text.trim() : "";
        if (!text || text.length > LINE_MAX) return res.status(400).json({ error: "A line of 1 to 500 characters", code: "INVALID_INPUT", field: "text" });
        const [{ rows: [me] }, { rows: types }] = await Promise.all([
            pool.query(`SELECT to_char(now() AT TIME ZONE COALESCE(timezone, 'Europe/Berlin'), 'YYYY-MM-DD') AS today,
                trim(to_char(now() AT TIME ZONE COALESCE(timezone, 'Europe/Berlin'), 'Day')) AS weekday FROM users WHERE id = $1`, [req.user.userId]),
            pool.query("SELECT id, name FROM event_types WHERE user_id = $1 ORDER BY position, id", [req.user.userId]),
        ]);
        await withQuota(req, res, "ai_line", async () => {
            const raw = await ask("parse-entry", {
                system: ENTRY_SYSTEM,
                content: [
                    `Today: ${me.today} (${me.weekday}).`,
                    `Colour names: ${TASK_COLORS.join(", ")}.`,
                    `My event types: ${types.length ? types.map(t => t.name).join(", ") : "(none)"}.`,
                    `Line: ${text}`,
                ].join("\n"),
                schema: LINE_SCHEMA,
                maxTokens: 1500,
            });
            return { entry: cleanEntry(raw, { types, text }) };
        });
    });


    return router;
};

module.exports.cleanEntry = cleanEntry;
module.exports.ENTRY_SCHEMA = ENTRY_SCHEMA;
module.exports.validDate = validDate;
module.exports.validTime = validTime;
module.exports.cleanScan = cleanScan;
module.exports.cleanSyllabus = cleanSyllabus;
module.exports.readExamRequest = readExamRequest;
module.exports.cleanExamParts = cleanExamParts;
module.exports.cleanShortening = cleanShortening;
