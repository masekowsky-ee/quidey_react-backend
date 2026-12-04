// Progress: XP, levels, challenges. Mounted at /api/progress, behind authenticateToken.

const express = require("express");
const progress = require("./utils/progress");

module.exports = ({ pool, announceFeed, friendIdsOf, publicUser, showsOnline, serverError }) => {
    const router = express.Router();

    // My level, XP and today's and this week's challenges (completing what is reached)
    router.get("/", async (req, res) => {
        try {
            res.json(await progress.evaluateProgress(pool, req.user.userId, announceFeed));
        } catch (err) {
            serverError(res, err);
        }
    });

    // This week among friends: XP since Monday (and the current streak) of me and the friends who
    // show themselves in rankings (show_in_rankings), most first
    router.get("/friends", async (req, res) => {
        const me = req.user.userId;
        try {
            const people = await pool.query(
                `SELECT id, username, display_name, avatar_emoji, profile_color, level, show_online,
                    to_char(date_trunc('week', now() AT TIME ZONE COALESCE((SELECT timezone FROM users WHERE id = $1), 'Europe/Berlin')), 'YYYY-MM-DD') AS monday
                FROM users WHERE id = $1 OR (show_in_rankings AND id IN (${friendIdsOf("$1::int")}))`,
                [me]
            );
            const monday = people.rows.find(row => row.id === me)?.monday ?? null;
            const ids = people.rows.map(row => row.id);
            const [xp, streaks] = await Promise.all([progress.loadXp(pool, ids, monday), progress.loadStreaks(pool, ids)]);
            const ranking = people.rows
                .map(row => ({
                    user: { ...publicUser(row), emoji: row.avatar_emoji, color: row.profile_color, level: row.level },
                    weekXp: xp[row.id]?.xp ?? 0,
                    // days with focus in a row, and whether they have the app open (not for me)
                    streak: streaks[row.id] ?? 0,
                    ...(row.id === me ? {} : { online: showsOnline(row) }),
                    me: row.id === me,
                }))
                .sort((a, b) => b.weekXp - a.weekXp || a.user.username.localeCompare(b.user.username));
            res.json({ weekStart: monday, ranking });
        } catch (err) {
            serverError(res, err);
        }
    });

    return router;
};
