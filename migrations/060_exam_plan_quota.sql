-- 060: "Plan an exam" with the AI (POST /api/ai/plan-exam) has its own allowance in daily_quota
-- (utils/quota.js): free accounts 3 a month (the month's days added up), Pro 10 a day.
-- Safe to run again.
ALTER TABLE public.daily_quota DROP CONSTRAINT IF EXISTS daily_quota_kind_check;
ALTER TABLE public.daily_quota ADD CONSTRAINT daily_quota_kind_check CHECK ((kind = ANY (ARRAY['scan'::text, 'ai_line'::text, 'assistant'::text, 'exam_plan'::text])));
