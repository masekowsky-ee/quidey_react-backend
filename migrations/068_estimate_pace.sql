-- 068: the pace factor a goal's AI estimates were multiplied by (utils/studyEstimate.js paceFactor), so
-- the raw AI estimate is estimate_minutes / estimate_pace. 1 for goals made before it.
-- Safe to run again.
ALTER TABLE public.goals ADD COLUMN IF NOT EXISTS estimate_pace real NOT NULL DEFAULT 1;
