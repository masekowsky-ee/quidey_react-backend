-- 064: the course timetable from an iCal link (university mode; utils/ical.js, ical.js).
-- ical_feeds: one link per account (url sealed with AES-256-GCM, key UNTIS_SECRET, like the Untis link)
-- and how its last fetch went. ical_lessons: the lectures of the
-- current semester window, expanded from the file; a sync replaces them all.
-- Safe to run again.

CREATE TABLE IF NOT EXISTS public.ical_feeds (
    user_id integer NOT NULL PRIMARY KEY REFERENCES public.users(id) ON DELETE CASCADE,
    url text NOT NULL,
    last_synced_at timestamp with time zone,
    last_error text
);

CREATE TABLE IF NOT EXISTS public.ical_lessons (
    id serial PRIMARY KEY,
    user_id integer NOT NULL REFERENCES public.users(id) ON DELETE CASCADE,
    uid text NOT NULL,
    starts_at timestamp with time zone NOT NULL,
    ends_at timestamp with time zone NOT NULL,
    title text DEFAULT ''::text NOT NULL,
    location text DEFAULT ''::text NOT NULL,
    CONSTRAINT ical_lessons_unique UNIQUE (user_id, uid, starts_at),
    CONSTRAINT ical_lessons_times_check CHECK (ends_at > starts_at)
);
