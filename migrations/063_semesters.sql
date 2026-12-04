-- 063: semesters (university mode): subjects grouped by semester, old ones archived; credits (ECTS)
-- per subject for a weighted average grade. Deleting a semester keeps its subjects.
-- Safe to run again.

CREATE TABLE IF NOT EXISTS public.semesters (
    id serial PRIMARY KEY,
    user_id integer NOT NULL REFERENCES public.users(id) ON DELETE CASCADE,
    name text NOT NULL,
    starts_on date,
    ends_on date,
    archived boolean NOT NULL DEFAULT false,
    created_at timestamp with time zone DEFAULT now()
);
CREATE INDEX IF NOT EXISTS semesters_user ON public.semesters (user_id);
ALTER TABLE public.subjects ADD COLUMN IF NOT EXISTS semester_id integer REFERENCES public.semesters(id) ON DELETE SET NULL;
ALTER TABLE public.subjects ADD COLUMN IF NOT EXISTS credits numeric(5,1);
ALTER TABLE public.subjects DROP CONSTRAINT IF EXISTS subjects_credits_check;
ALTER TABLE public.subjects ADD CONSTRAINT subjects_credits_check CHECK (credits IS NULL OR (credits >= 0 AND credits <= 60));
