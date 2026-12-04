// Every subject has its collection (its workspace, collections.subject_id). Every place that makes a
// subject (by hand or the Untis sync) goes through insertSubject, so none is made without one.

// One statement, so subject and collection are made together even outside a transaction. A plain
// collection I already have under that name (any case) becomes the subject's instead of a second one.
// → the subject's row; a name the user has already fails with 23505 (subjects_user_name).
async function insertSubject(db, { userId, name, emoji = null, color = null, untisName = null, semesterId = null, credits = null }) {
    const { rows: [subject] } = await db.query(
        `WITH subject AS (
            INSERT INTO subjects (user_id, name, emoji, color, untis_name, semester_id, credits) VALUES ($1, $2, $3, $4, $5, $6, $7) RETURNING *
        ), plain AS (
            SELECT id FROM collections WHERE user_id = $1 AND subject_id IS NULL AND lower(name) = lower($2) ORDER BY id LIMIT 1
        ), adopted AS (
            UPDATE collections SET subject_id = subject.id, name = subject.name, emoji = COALESCE(subject.emoji, collections.emoji),
                color = COALESCE(subject.color, collections.color), updated_at = now()
            FROM subject WHERE collections.id = (SELECT id FROM plain)
        ), made AS (
            INSERT INTO collections (user_id, name, emoji, color, subject_id) SELECT user_id, name, emoji, color, id FROM subject
            WHERE NOT EXISTS (SELECT 1 FROM plain)
        )
        SELECT * FROM subject`,
        [userId, name, emoji, color, untisName, semesterId, credits]
    );
    return subject;
}

module.exports = { insertSubject };
