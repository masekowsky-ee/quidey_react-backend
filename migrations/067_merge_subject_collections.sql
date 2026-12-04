-- 067: a subject and a plain collection of the same name (any case) are one thing. 061 made each
-- subject a new collection beside the one the user already had (often a group taken over as a
-- collection), so the name showed twice. Here:
--   1. a subject without its collection takes over the oldest plain one of its name;
--   2. every other plain collection of a subject's name is merged into the subject's collection
--      (its tasks, events and notes; its words and emoji / colour where the subject's has none)
--      and deleted;
--   3. a subject still without a collection gets one (as in 061).
-- Safe to run again.

UPDATE public.collections AS c
SET subject_id = s.id, name = s.name, emoji = COALESCE(s.emoji, c.emoji), color = COALESCE(s.color, c.color), updated_at = now()
FROM public.subjects AS s
WHERE c.id = (SELECT min(p.id) FROM public.collections AS p
              WHERE p.user_id = s.user_id AND p.subject_id IS NULL AND lower(p.name) = lower(s.name))
  AND NOT EXISTS (SELECT 1 FROM public.collections AS own WHERE own.subject_id = s.id);

DROP TABLE IF EXISTS pg_temp.merge_067;
CREATE TEMP TABLE merge_067 AS
SELECT plain.id AS plain_id, own.id AS own_id
FROM public.collections AS plain
JOIN public.collections AS own
  ON own.user_id = plain.user_id AND own.subject_id IS NOT NULL AND lower(own.name) = lower(plain.name)
WHERE plain.subject_id IS NULL;

INSERT INTO public.collection_items (collection_id, task_id, note_id, added_at)
SELECT m.own_id, i.task_id, i.note_id, i.added_at
FROM public.collection_items AS i JOIN merge_067 AS m ON m.plain_id = i.collection_id
ORDER BY i.id
ON CONFLICT DO NOTHING;

UPDATE public.collections AS own
SET description = CASE WHEN own.description = '' THEN plain.description ELSE own.description END,
    emoji = COALESCE(own.emoji, plain.emoji), color = COALESCE(own.color, plain.color), updated_at = now()
FROM merge_067 AS m JOIN public.collections AS plain ON plain.id = m.plain_id
WHERE own.id = m.own_id;

DELETE FROM public.collections WHERE id IN (SELECT plain_id FROM merge_067);
DROP TABLE merge_067;

INSERT INTO public.collections (user_id, name, emoji, color, subject_id)
SELECT subjects.user_id, subjects.name, subjects.emoji, subjects.color, subjects.id FROM public.subjects
WHERE NOT EXISTS (SELECT 1 FROM public.collections WHERE collections.subject_id = subjects.id)
ORDER BY subjects.id;
