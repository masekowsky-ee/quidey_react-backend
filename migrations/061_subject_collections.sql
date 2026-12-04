-- 061: collections are the workspace, one per subject. collections.subject_id ties a collection to
-- its subject (made with the subject, renamed with it); deleting the subject keeps the collection
-- as a plain one. Existing subjects get theirs here (name, emoji and colour of the subject).
-- Safe to run again.

ALTER TABLE public.collections ADD COLUMN IF NOT EXISTS subject_id integer REFERENCES public.subjects(id) ON DELETE SET NULL;
CREATE UNIQUE INDEX IF NOT EXISTS collections_subject ON public.collections (subject_id) WHERE subject_id IS NOT NULL;

INSERT INTO public.collections (user_id, name, emoji, color, subject_id)
SELECT subjects.user_id, subjects.name, subjects.emoji, subjects.color, subjects.id FROM public.subjects
WHERE NOT EXISTS (SELECT 1 FROM public.collections WHERE collections.subject_id = subjects.id)
ORDER BY subjects.id;
