// Grades of finished work (Lernen as school life). Stored as points 0-15; marks 1-6 (1 best) are
// converted by the German rule: points = 17 - 3 * mark (clamped to 0-15), mark = (17 - points) / 3.

const SCALES = ['points', 'marks'];
const round1 = (n) => Math.round(n * 10) / 10;
const round2 = (n) => Math.round(n * 100) / 100;

// A value typed in the account's scale -> points, null when it isn't a number in range
function toPoints(value, scale) {
    if (typeof value !== 'number' || !Number.isFinite(value)) return null;
    if (scale === 'marks') {
        if (value < 1 || value > 6) return null;
        return round2(Math.min(15, Math.max(0, 17 - 3 * value)));
    }
    if (value < 0 || value > 15) return null;
    return round2(value);
}

// Points -> the account's scale (marks to 0.1)
function fromPoints(points, scale) {
    return scale === 'marks' ? round1((17 - points) / 3) : round2(points);
}

// A plain mean of points, null without grades
function average(points) {
    const grades = points.filter((p) => typeof p === 'number' && Number.isFinite(p));
    return grades.length === 0 ? null : grades.reduce((sum, p) => sum + p, 0) / grades.length;
}

// The credits-weighted mean over subjects ([{ credits, points }]: points the subject's mean grade).
// Subjects without credits or without a grade don't count. → { points, credits } (points null when none count)
function weightedAverage(subjects) {
    const counted = subjects.filter((s) => s.credits > 0 && typeof s.points === 'number' && Number.isFinite(s.points));
    const credits = counted.reduce((sum, s) => sum + s.credits, 0);
    return { points: credits ? counted.reduce((sum, s) => sum + s.credits * s.points, 0) / credits : null, credits };
}

// A subject's grade: the written mean and the oral mean weighted by the written share (percent);
// with only one of them, that one. Points in, points out, null without grades.
function finalGrade(written, oral, writtenShare) {
    if (written == null) return oral;
    if (oral == null) return written;
    return (written * writtenShare + oral * (100 - writtenShare)) / 100;
}

// Every grade of an account by subject, in points: exam goals and written grades are written, every
// other finished goal and oral grades oral. -> Map(subjectId -> { written: [points], oral: [points] })
async function loadGradePoints(db, userId) {
    const rows = (await db.query(
        `SELECT subject_id, (kind = 'exam') AS written, grade::float8 AS grade FROM goals
            WHERE user_id = $1 AND status = 'done' AND grade IS NOT NULL
        UNION ALL
        SELECT subject_id, (kind = 'written'), grade::float8 FROM grades WHERE user_id = $1`, [userId]
    )).rows;
    const bySubject = new Map();
    for (const row of rows) {
        const entry = bySubject.get(row.subject_id) ?? { written: [], oral: [] };
        entry[row.written ? 'written' : 'oral'].push(row.grade);
        bySubject.set(row.subject_id, entry);
    }
    return bySubject;
}

// One subject's means in points: { written, oral, final, writtenCount, oralCount }
function subjectGrade(points, writtenShare) {
    const { written: w = [], oral: o = [] } = points ?? {};
    const written = average(w);
    const oral = average(o);
    return { written, oral, final: finalGrade(written, oral, writtenShare), writtenCount: w.length, oralCount: o.length };
}

module.exports = { SCALES, toPoints, fromPoints, average, weightedAverage, finalGrade, loadGradePoints, subjectGrade };
