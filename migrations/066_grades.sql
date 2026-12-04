-- 066: grades without a goal (oral grades, quizzes, homework checks) and the written / oral weighting.
-- grades: one row per grade, stored as points 0-15 like goals.grade; kind written | oral.
-- users.grade_written_weight: the written share of a subject's grade in percent (default 50);
-- subjects.written_weight: a subject's own share, null = the account's.
-- Safe to run again.

CREATE TABLE IF NOT EXISTS public.grades (
    id serial PRIMARY KEY,
    user_id integer NOT NULL REFERENCES public.users(id) ON DELETE CASCADE,
    subject_id integer NOT NULL REFERENCES public.subjects(id) ON DELETE CASCADE,
    name text NOT NULL CHECK (char_length(name) BETWEEN 1 AND 100),
    kind text NOT NULL,
    grade numeric(4,2) NOT NULL,
    day date NOT NULL,
    created_at timestamp with time zone NOT NULL DEFAULT now(),
    CONSTRAINT grades_kind_check CHECK (kind IN ('written', 'oral')),
    CONSTRAINT grades_grade_check CHECK (grade >= 0 AND grade <= 15)
);
CREATE INDEX IF NOT EXISTS grades_user_subject ON public.grades (user_id, subject_id);

ALTER TABLE public.users ADD COLUMN IF NOT EXISTS grade_written_weight smallint NOT NULL DEFAULT 50;
ALTER TABLE public.users DROP CONSTRAINT IF EXISTS users_grade_written_weight_check;
ALTER TABLE public.users ADD CONSTRAINT users_grade_written_weight_check CHECK (grade_written_weight BETWEEN 0 AND 100);

ALTER TABLE public.subjects ADD COLUMN IF NOT EXISTS written_weight smallint;
ALTER TABLE public.subjects DROP CONSTRAINT IF EXISTS subjects_written_weight_check;
ALTER TABLE public.subjects ADD CONSTRAINT subjects_written_weight_check CHECK (written_weight IS NULL OR written_weight BETWEEN 0 AND 100);
