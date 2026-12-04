-- 062: rankings among friends are on for everybody; users.show_in_rankings hides one person from
-- them, separate from show_stats (which hides the profile statistics). Whoever had hidden their
-- statistics stays hidden from rankings. Safe to run again.

DO $$
BEGIN
    IF NOT EXISTS (SELECT 1 FROM information_schema.columns WHERE table_schema = 'public' AND table_name = 'users' AND column_name = 'show_in_rankings') THEN
        ALTER TABLE public.users ADD COLUMN show_in_rankings boolean DEFAULT true NOT NULL;
        UPDATE public.users SET show_in_rankings = show_stats;
    END IF;
END $$;
