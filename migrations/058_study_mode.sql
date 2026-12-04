-- 058: school or university mode of the study section (Settings -> Lernen). The mode decides
-- which extras the app shows; existing accounts stay on school.
-- Safe to run again.

ALTER TABLE public.users ADD COLUMN IF NOT EXISTS study_mode text NOT NULL DEFAULT 'school';
ALTER TABLE public.users DROP CONSTRAINT IF EXISTS users_study_mode_check;
ALTER TABLE public.users ADD CONSTRAINT users_study_mode_check CHECK (study_mode IN ('school', 'university'));
