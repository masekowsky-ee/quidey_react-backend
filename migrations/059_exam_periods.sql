-- 059: exam periods (university mode): a block of exam weeks that "Plan an exam" works back from.
-- A goal can belong to one; deleting the period keeps the goal.
-- Safe to run again.

CREATE TABLE IF NOT EXISTS public.exam_periods (
    id serial PRIMARY KEY,
    user_id integer NOT NULL REFERENCES public.users(id) ON DELETE CASCADE,
    name text NOT NULL,
    starts_on date NOT NULL,
    ends_on date NOT NULL,
    created_at timestamp with time zone DEFAULT now(),
    CONSTRAINT exam_periods_dates_check CHECK (ends_on >= starts_on)
);
CREATE INDEX IF NOT EXISTS exam_periods_user ON public.exam_periods (user_id);
ALTER TABLE public.goals ADD COLUMN IF NOT EXISTS exam_period_id integer REFERENCES public.exam_periods(id) ON DELETE SET NULL;
