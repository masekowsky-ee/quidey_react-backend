-- 065: days a consenting user was active (usage statistics, goal: 50 students planning 4+ days a week).
-- active_days: one row per user and local day; written by countUsage, swept after 35 days.
-- Safe to run again.

CREATE TABLE IF NOT EXISTS public.active_days (
    user_id integer NOT NULL REFERENCES public.users(id) ON DELETE CASCADE,
    day date NOT NULL,
    PRIMARY KEY (user_id, day)
);
