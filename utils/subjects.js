// Every subject has its collection (its workspace, collections.subject_id). Every place that makes a
// subject goes through insertSubject, so none is made without one.

// One statement, so subject and collection are made together even outside a transaction.
// → the subject's row; a name the user has already fails with 23505 (subjects_user_name).
async function insertSubject(db, { userId, name, emoji = null, color = null, untisName = null, semesterId = null, credits = null }) {
    const { rows: [subject] } = await db.query(
        `WITH subject AS (
            INSERT INTO subjects (user_id, name, emoji, color, untis_name, semester_id, credits) VALUES ($1, $2, $3, $4, $5, $6, $7) RETURNING *
        ), collection AS (
            INSERT INTO collections (user_id, name, emoji, color, subject_id) SELECT user_id, name, emoji, color, id FROM subject
        )
        SELECT * FROM subject`,
        [userId, name, emoji, color, untisName, semesterId, credits]
    );
    return subject;
}

module.exports = { insertSubject };
