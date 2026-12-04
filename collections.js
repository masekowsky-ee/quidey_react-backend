// Collections: things that belong together, whatever they are. Since 2026-12 the workspace, one per
// subject (collections.subject_id, made with the subject by utils/subjects.js).
// Mounted at /api/tester/collections (the address from its test), behind authenticateToken + requirePro.

const express = require("express");

module.exports = ({ pool, cleanText, cleanColor, EMOJI_MAX, idParam, invalidInput, notFound, serverError, taskVisible, accessibleTaskIds }) => {
    const router = express.Router();

    // Things that belong together, whatever they are: tasks, events and notes in one collection
    // (e.g. "Klausur Mathe": the exam, the tasks to learn for it, the formula sheet). One thing can
    // be in several collections; an entry goes when its task or note is deleted. Tasks are the ones I
    // can see (mine and the accepted shares), notes my own outside the trash.
    // { id, name, emoji, color, description, items: [{ kind: 'task' | 'note', id, addedAt }],
    //   subjectId, goals: [{ id, name, kind, due, status }], plannedTaskIds: [id] }
    // A subject's collection also holds, read live from the study tables (no rows in collection_items),
    // the subject's goals and the tasks planned for their parts; other collections have [] for both.
    const COLLECTIONS_MAX = 100;
    const COLLECTION_ITEMS_MAX = 200;
    const COLLECTION_NAME_MAX = 60;
    const COLLECTION_DESCRIPTION_MAX = 500;
    const COLLECTION_KINDS = ["task", "note"];

    function cleanCollection(body, partial) {
        const out = {};
        if (!partial || body.name !== undefined) {
            const name = cleanText(body.name, COLLECTION_NAME_MAX);
            if (!name) return { field: "name" };
            out.name = name;
        }
        if (body.emoji !== undefined) {
            const emoji = cleanText(body.emoji, EMOJI_MAX);
            if (emoji === undefined) return { field: "emoji" };
            out.emoji = emoji;
        }
        if (body.color !== undefined) {
            if (body.color !== null && cleanColor(body.color) === undefined) return { field: "color" };
            out.color = body.color;
        }
        if (body.description !== undefined) {
            const description = cleanText(body.description, COLLECTION_DESCRIPTION_MAX);
            if (description === undefined) return { field: "description" };
            out.description = description ?? "";
        }
        return { values: out };
    }

    // { kind, id } of a thing to put in, or null
    const cleanItem = (item) => (item && COLLECTION_KINDS.includes(item.kind) && idParam(item.id) ? { kind: item.kind, id: idParam(item.id) } : null);

    // whether I may put this thing in a collection
    async function itemMine(item, userId) {
        if (item.kind === "task") return taskVisible(item.id, userId);
        const check = await pool.query("SELECT 1 FROM notebook_notes WHERE id = $1 AND user_id = $2 AND trashed_at IS NULL", [item.id, userId]);
        return check.rows.length > 0;
    }

    // my collections (or the one with this id), each with what is in it
    async function loadCollections(userId, id = null) {
        const rows = (await pool.query(
            `SELECT * FROM collections WHERE user_id = $1 ${id ? "AND id = $2" : ""} ORDER BY updated_at DESC`,
            id ? [userId, id] : [userId]
        )).rows;
        if (rows.length === 0) return [];
        const items = (await pool.query(
            `SELECT collection_id, task_id, note_id, added_at FROM collection_items
            WHERE collection_id = ANY($1::int[])
                AND (task_id IS NULL OR task_id IN (${accessibleTaskIds("$2")}))
                AND (note_id IS NULL OR note_id IN (SELECT id FROM notebook_notes WHERE user_id = $2 AND trashed_at IS NULL))
            ORDER BY added_at, id`,
            [rows.map(row => row.id), userId]
        )).rows;
        const subjectIds = rows.map(row => row.subject_id).filter(Boolean);
        const goals = subjectIds.length === 0 ? [] : (await pool.query(
            `SELECT id, subject_id, name, kind, to_char(due, 'YYYY-MM-DD') AS due, status FROM goals
            WHERE user_id = $1 AND subject_id = ANY($2::int[]) ORDER BY due, id`,
            [userId, subjectIds]
        )).rows;
        const planned = subjectIds.length === 0 ? [] : (await pool.query(
            `SELECT goals.subject_id, tasks.id FROM tasks
            JOIN goal_parts ON goal_parts.id = tasks.goal_part_id JOIN goals ON goals.id = goal_parts.goal_id
            WHERE tasks.user_id = $1 AND goals.subject_id = ANY($2::int[]) ORDER BY tasks.due, tasks.id`,
            [userId, subjectIds]
        )).rows;
        return rows.map(row => ({
            id: row.id,
            name: row.name,
            emoji: row.emoji,
            color: row.color,
            description: row.description,
            createdAt: row.created_at,
            updatedAt: row.updated_at,
            items: items.filter(item => item.collection_id === row.id)
                .map(item => ({ kind: item.task_id ? "task" : "note", id: item.task_id ?? item.note_id, addedAt: item.added_at })),
            subjectId: row.subject_id,
            goals: goals.filter(goal => goal.subject_id === row.subject_id)
                .map(goal => ({ id: goal.id, name: goal.name, kind: goal.kind, due: goal.due, status: goal.status })),
            plannedTaskIds: planned.filter(task => task.subject_id === row.subject_id).map(task => task.id),
        }));
    }
    const oneCollection = async (userId, id) => (await loadCollections(userId, id))[0] ?? null;

    const addItem = (collectionId, item) => pool.query(
        `INSERT INTO collection_items (collection_id, ${item.kind}_id) VALUES ($1, $2) ON CONFLICT DO NOTHING`,
        [collectionId, item.id]
    );

    // For testers collections take the place of groups. Their first look at their collections takes
    // their groups over, once (users.groups_imported_at): one collection per group with its tasks,
    // name, colour and description (none for a group whose name a collection has already). The
    // groups themselves stay as they were, for when the test is over.
    async function importGroupsOnce(userId) {
        const client = await pool.connect();
        try {
            await client.query("BEGIN");
            const claimed = await client.query(
                "UPDATE users SET groups_imported_at = now() WHERE id = $1 AND groups_imported_at IS NULL RETURNING id", [userId]);
            if (claimed.rows.length === 0) {
                await client.query("ROLLBACK");
                return;
            }
            const groups = (await client.query(
                `SELECT id, name, color, description FROM groups
                WHERE user_id = $1 AND name <> 'all'
                    AND NOT EXISTS (SELECT 1 FROM collections WHERE collections.user_id = $1 AND lower(collections.name) = lower(groups.name))
                ORDER BY id`,
                [userId]
            )).rows;
            let count = (await client.query("SELECT count(*)::int AS n FROM collections WHERE user_id = $1", [userId])).rows[0].n;
            for (const group of groups) {
                if (count >= COLLECTIONS_MAX) break;
                const name = cleanText(group.name.trim().slice(0, COLLECTION_NAME_MAX), COLLECTION_NAME_MAX);
                if (!name) continue;
                const description = cleanText((group.description ?? "").trim().slice(0, COLLECTION_DESCRIPTION_MAX), COLLECTION_DESCRIPTION_MAX) ?? "";
                const saved = await client.query(
                    "INSERT INTO collections (user_id, name, color, description) VALUES ($1, $2, $3, $4) RETURNING id",
                    [userId, name, cleanColor(group.color) ?? null, description]
                );
                await client.query(
                    `INSERT INTO collection_items (collection_id, task_id)
                    SELECT $1, task_id FROM task_groups
                    WHERE group_id = $2 AND task_id IN (${accessibleTaskIds("$3")})
                    ORDER BY task_id LIMIT ${COLLECTION_ITEMS_MAX}
                    ON CONFLICT DO NOTHING`,
                    [saved.rows[0].id, group.id, userId]
                );
                count += 1;
            }
            await client.query("COMMIT");
        } catch (err) {
            await client.query("ROLLBACK").catch(() => {});
            throw err;
        } finally {
            client.release();
        }
    }

    router.get("/", async (req, res) => {
        try {
            await importGroupsOnce(req.user.userId);
            res.json(await loadCollections(req.user.userId));
        } catch (err) {
            serverError(res, err);
        }
    });

    // { name, emoji?, color?, description?, items?: [{ kind, id }] } (e.g. started from an event: with it in)
    router.post("/", async (req, res) => {
        const body = req.body ?? {};
        const { field, values } = cleanCollection(body, false);
        if (field) return invalidInput(res, field);
        if (body.items !== undefined && (!Array.isArray(body.items) || body.items.length > COLLECTION_ITEMS_MAX)) return invalidInput(res, "items");
        const items = (body.items ?? []).map(cleanItem);
        if (items.some(item => !item)) return invalidInput(res, "items");
        try {
            for (const item of items) if (!await itemMine(item, req.user.userId)) return notFound(res, item.kind === "task" ? "Task" : "Note");
            const count = await pool.query("SELECT count(*)::int AS n FROM collections WHERE user_id = $1", [req.user.userId]);
            if (count.rows[0].n >= COLLECTIONS_MAX) return res.status(409).json({ error: "Too many collections", code: "COLLECTION_LIMIT" });
            const saved = await pool.query(
                "INSERT INTO collections (user_id, name, emoji, color, description) VALUES ($1, $2, $3, $4, $5) RETURNING id",
                [req.user.userId, values.name, values.emoji ?? null, values.color ?? null, values.description ?? ""]
            );
            const id = saved.rows[0].id;
            for (const item of items) await addItem(id, item);
            res.status(201).json(await oneCollection(req.user.userId, id));
        } catch (err) {
            serverError(res, err);
        }
    });

    router.put("/:id", async (req, res) => {
        const id = idParam(req.params.id);
        if (!id) return notFound(res, "Collection");
        const { field, values } = cleanCollection(req.body ?? {}, true);
        if (field) return invalidInput(res, field);
        const columns = Object.keys(values);
        try {
            const result = await pool.query(
                `UPDATE collections SET ${[...columns.map((column, i) => `${column} = $${i + 3}`), "updated_at = now()"].join(", ")}
                WHERE id = $1 AND user_id = $2 RETURNING id`,
                [id, req.user.userId, ...columns.map(column => values[column])]
            );
            if (result.rows.length === 0) return notFound(res, "Collection");
            res.json(await oneCollection(req.user.userId, id));
        } catch (err) {
            serverError(res, err);
        }
    });

    // deleting a collection keeps its tasks and notes
    router.delete("/:id", async (req, res) => {
        const id = idParam(req.params.id);
        if (!id) return notFound(res, "Collection");
        try {
            const result = await pool.query("DELETE FROM collections WHERE id = $1 AND user_id = $2 RETURNING id", [id, req.user.userId]);
            if (result.rows.length === 0) return notFound(res, "Collection");
            res.json({ deleted: id });
        } catch (err) {
            serverError(res, err);
        }
    });

    // puts a task / event / note in: { kind, id } → the collection (201; 200 when it was in already)
    router.post("/:id/items", async (req, res) => {
        const id = idParam(req.params.id);
        if (!id) return notFound(res, "Collection");
        const item = cleanItem(req.body);
        if (!item) return invalidInput(res, "item");
        try {
            const collection = await oneCollection(req.user.userId, id);
            if (!collection) return notFound(res, "Collection");
            if (!await itemMine(item, req.user.userId)) return notFound(res, item.kind === "task" ? "Task" : "Note");
            if (collection.items.some(entry => entry.kind === item.kind && entry.id === item.id)) return res.json(collection);
            if (collection.items.length >= COLLECTION_ITEMS_MAX) return res.status(409).json({ error: "Collection is full", code: "COLLECTION_FULL" });
            await addItem(id, item);
            await pool.query("UPDATE collections SET updated_at = now() WHERE id = $1", [id]);
            res.status(201).json(await oneCollection(req.user.userId, id));
        } catch (err) {
            serverError(res, err);
        }
    });

    // takes a thing out (the thing itself stays) → the collection
    router.delete("/:id/items/:kind/:itemId", async (req, res) => {
        const id = idParam(req.params.id);
        const item = cleanItem({ kind: req.params.kind, id: req.params.itemId });
        if (!id || !item) return notFound(res, "Collection");
        try {
            const removed = await pool.query(
                `DELETE FROM collection_items USING collections
                WHERE collection_items.collection_id = collections.id AND collections.id = $1 AND collections.user_id = $2
                    AND collection_items.${item.kind}_id = $3
                RETURNING collection_items.id`,
                [id, req.user.userId, item.id]
            );
            if (removed.rows.length === 0) return notFound(res, "Entry");
            await pool.query("UPDATE collections SET updated_at = now() WHERE id = $1", [id]);
            res.json(await oneCollection(req.user.userId, id));
        } catch (err) {
            serverError(res, err);
        }
    });

    return router;
};
