# Realistic study estimates implementation plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Make Quidey's AI minute estimates match how long each user really takes, using the `actual_minutes` already saved for finished goal parts.

**Architecture:** The model can't be fine-tuned, so the app corrects its answers afterwards. Each user gets a pace factor: the median of actual time ÷ what the AI said, over their finished AI-estimated parts. Every new AI estimate is multiplied by it. Each goal stores the pace it was created with (`goals.estimate_pace`), so the raw AI number can always be recovered as `estimate_minutes / estimate_pace` and the factor never chases its own output. No client changes.

**Tech Stack:** Node (Express), PostgreSQL, `@anthropic-ai/sdk`, `node:test`.

**Spec:** this conversation's recommendations, steps 1 to 5. No separate spec file.

## Phases

- **Phase 1 (build now):** Tasks 1 to 4. Baseline measurement, pace factor, pace on every AI path.
- **Gate:** after 2 to 4 weeks of use, run the Task 1 query again. Continue to phase 2 only if AI estimates are still off by more than about 25% (median ratio outside 0.8 to 1.25), or users report flat estimates.
- **Phase 2 (only if the gate says so):** Task 5 (history scales, not replaces), Task 6 (user's own past parts in the prompt), Task 7 (prompt wording against underestimating).

## Global constraints

- Estimates stay whole minutes in 15..1200 (`clamp` in `utils/studyEstimate.js`, CHECK `goal_parts_estimate_check`).
- Pace only touches parts with `estimate_source = 'ai'`. History, pages, default and manual estimates are left alone.
- Pace needs at least 3 samples (`MIN_SAMPLES`), else it is 1.
- Pace is clamped to 0.5..2.5, rounded to 2 decimals.
- Nothing new about the user goes to the AI in phase 1. Task 6 sends only part names and minutes, never grades or names.
- Tests: `npm test`. Pure tests in `scripts/test/studyEstimate.test.mjs`; route tests in `scripts/test/api.test.mjs` (spawns the server against the test database).

## Review focus

1. **A user who edited an estimate by hand.** The part is `manual`, so it must not count as a pace sample. Test in Task 2.
2. **A user with fewer than 3 finished AI parts.** Pace is exactly 1 and estimates don't change. Test in Task 2.
3. **One wild sample** (left a part open for a week, actual 1200 for an AI estimate of 30). The median and the 0.5..2.5 clamp keep pace sane. Test in Task 2.
4. **Goals created before the migration.** `estimate_pace` defaults to 1, so their stored estimate is the raw AI number. Test in Task 3.
5. **Pace pushing a part past 1200 or below 15.** The result is clamped. Test in Task 2.

## File map

- `migrations/067_estimate_pace.sql` (create): `goals.estimate_pace`.
- `schema.sql` (modify): same column, so fresh databases match.
- `utils/studyEstimate.js` (modify): `paceFactor`, `withPace`.
- `study.js` (modify): `paceFor`, store pace in `insertGoal`, apply in `POST /estimate`, export via `router.goals`.
- `ai.js` (modify): apply pace in `/plan-exam` and `/scan`.
- `scripts/test/studyEstimate.test.mjs`, `scripts/test/api.test.mjs` (modify): tests.

---

### Task 1: Baseline accuracy query

No code. This gives the number to compare against after phase 1.

- [ ] **Step 1: Run against production (read-only) and save the output in the PR description**

```sql
SELECT gp.estimate_source,
       count(*) AS n,
       round(percentile_cont(0.5) WITHIN GROUP (ORDER BY gp.actual_minutes::numeric / gp.estimate_minutes)::numeric, 2) AS median_ratio,
       round(percentile_cont(0.5) WITHIN GROUP (ORDER BY abs(gp.actual_minutes - gp.estimate_minutes)::numeric / gp.estimate_minutes)::numeric, 2) AS median_abs_error
FROM goal_parts gp
WHERE gp.role = 'part' AND gp.done_at IS NOT NULL AND gp.actual_minutes > 0
GROUP BY gp.estimate_source
ORDER BY n DESC;
```

Expected: one row per source. `median_ratio` above 1 means people take longer than estimated. If the `ai` row has `n` under about 30, there's too little data yet: say so in the PR and build anyway, since pace stays 1 until a user has 3 samples.

After phase 1 ships, run the same query with `AND gp.done_at > '<ship date>'` added, and divide `estimate_minutes` by `g.estimate_pace` (join `goals g ON g.id = gp.goal_id`) to compare raw AI against paced.

---

### Task 2: Pace factor (pure)

**Files:**
- Modify: `utils/studyEstimate.js`
- Test: `scripts/test/studyEstimate.test.mjs`

**Interfaces:**
- Produces: `paceFactor(samples: Array<{ estimate: number, pace: number, actual: number }>) => number` and `withPace(minutes: number, pace: number) => number` (clamped 15..1200), both exported.

- [ ] **Step 1: Write the failing tests**

```js
test('paceFactor is 1 below 3 samples', () => {
    assert.equal(paceFactor([]), 1);
    assert.equal(paceFactor([{ estimate: 60, pace: 1, actual: 120 }, { estimate: 60, pace: 1, actual: 120 }]), 1);
});

test('paceFactor is the median of actual / raw AI minutes', () => {
    const s = [{ estimate: 60, pace: 1, actual: 90 }, { estimate: 60, pace: 1, actual: 84 }, { estimate: 100, pace: 1, actual: 140 }];
    assert.equal(paceFactor(s), 1.4);
});

test('paceFactor divides out the pace a part was stored with', () => {
    // stored 84 = raw 60 × 1.4, took 84: raw ratio is 1.4, not 1
    const s = [1, 2, 3].map(() => ({ estimate: 84, pace: 1.4, actual: 84 }));
    assert.equal(paceFactor(s), 1.4);
});

test('paceFactor clamps to 0.5..2.5', () => {
    assert.equal(paceFactor([1, 2, 3].map(() => ({ estimate: 30, pace: 1, actual: 1200 }))), 2.5);
    assert.equal(paceFactor([1, 2, 3].map(() => ({ estimate: 600, pace: 1, actual: 15 }))), 0.5);
});

test('withPace scales and clamps', () => {
    assert.equal(withPace(60, 1.4), 84);
    assert.equal(withPace(1000, 2), 1200);
    assert.equal(withPace(20, 0.5), 15);
});
```

- [ ] **Step 2: Run, expect FAIL** — `node --test scripts/test/studyEstimate.test.mjs` fails with `paceFactor is not a function`.

- [ ] **Step 3: Implement** both in `utils/studyEstimate.js`. `paceFactor` uses the existing `median` on `actual / (estimate / pace)`, returns 1 below `MIN_SAMPLES`, clamps 0.5..2.5, rounds to 2 decimals. `withPace` is `clamp(minutes * pace)`.

- [ ] **Step 4: Run, expect PASS** — same command.

- [ ] **Step 5: Commit** — `feat(study): pace factor from a user's finished AI parts`

---

### Task 3: Store pace per goal, apply it in `/estimate`

**Files:**
- Create: `migrations/067_estimate_pace.sql`
- Modify: `schema.sql` (goals table), `study.js` (`insertGoal` around line 546, `POST /estimate` around line 1352, `router.goals` at the end)
- Test: `scripts/test/api.test.mjs`

**Interfaces:**
- Consumes: `paceFactor`, `withPace` from Task 2.
- Produces: `paceFor(userId: number) => Promise<number>` in `study.js`, exported on `router.goals` for `ai.js`.

- [ ] **Step 1: Write the failing API tests** in `api.test.mjs`, next to the existing study tests:
  - `estimate applies the user's pace to AI parts`: seed 3 done `ai` parts with `estimate_minutes` 60, `actual_minutes` 84, on goals with `estimate_pace` 1; with `AI_FAKE` answering 100 minutes for a new part, `POST /study/estimate` returns `{ minutes: 140, source: 'ai' }`.
  - `manual parts don't count toward pace`: the same 3 parts as `manual` give `{ minutes: 100, source: 'ai' }`.
  - `a new goal stores the current pace`: after the seed above, `POST /study/goals` then `SELECT estimate_pace FROM goals WHERE id = $1` is 1.4.
  - `old goals count as pace 1`: a goal inserted without `estimate_pace` reads back 1.

- [ ] **Step 2: Run, expect FAIL** — `node --test scripts/test/api.test.mjs` fails on the new tests (column missing or minutes 100).

- [ ] **Step 3: Migration**

```sql
-- 067: the pace factor a goal's AI estimates were multiplied by (utils/studyEstimate.js paceFactor), so
-- the raw AI estimate is estimate_minutes / estimate_pace. 1 for goals made before it.
ALTER TABLE public.goals ADD COLUMN IF NOT EXISTS estimate_pace real NOT NULL DEFAULT 1;
```

Add the same column to the `goals` table in `schema.sql`.

- [ ] **Step 4: `paceFor(userId)` in `study.js`**: select `goal_parts.estimate_minutes, goals.estimate_pace, goal_parts.actual_minutes` for the user's done parts with `role = 'part'`, `estimate_source = 'ai'`, `actual_minutes > 0`, newest `done_at` first, `LIMIT 30` (shortcut: last 30 parts only, so pace follows how the user works now). Return `paceFactor` of them.

- [ ] **Step 5: `insertGoal`** writes `estimate_pace = await paceFor(userId)` in the `INSERT INTO goals`.

- [ ] **Step 6: `POST /estimate`**: after `estimateParts` with `ai`, map every estimate with `source === 'ai'` to `withPace(minutes, pace)`. Get `pace` from `paceFor(userId)` once per request, only when AI answered.

- [ ] **Step 7: Run, expect PASS** — `npm test`.

- [ ] **Step 8: Commit** — `feat(study): estimates follow each user's pace`

---

### Task 4: Pace on the other AI paths

**Files:**
- Modify: `ai.js` (`/plan-exam` at line 397, `/scan` at line 547 where `raw.plan.parts` is cleaned, around line 227)
- Test: `scripts/test/api.test.mjs`

**Interfaces:**
- Consumes: `study.paceFor` (Task 3), `withPace` (Task 2).

- [ ] **Step 1: Write the failing tests**: with the 1.4 pace seed from Task 3 and `AI_FAKE` answering 60 minutes per topic, `POST /ai/plan-exam` creates parts with `estimateMinutes` 84; `POST /ai/scan` with `wants: ['plan']` returns plan parts with `minutes` 84.

- [ ] **Step 2: Run, expect FAIL.**

- [ ] **Step 3: Implement**: in both routes, after the parts are cleaned, `minutes = withPace(minutes, await study.paceFor(userId))`. Leave `/goals/:id/shorten` alone: it only shortens a plan that already exists.

- [ ] **Step 4: Run, expect PASS** — `npm test`.

- [ ] **Step 5: Commit** — `feat(ai): exam plans and scans follow the user's pace`

---

## Gate

Wait 2 to 4 weeks after phase 1 is live. Run the Task 1 query for parts done since the ship date. Stop here if the `ai` row's median ratio is within 0.8 to 1.25 and nobody has reported flat estimates.

---

### Task 5 (phase 2): History scales estimates instead of replacing them

Today, once a user has 3 finished parts of a kind, every new part gets the same median, whatever its size.

**Files:**
- Modify: `utils/studyEstimate.js` (`estimateParts`), `study.js` (`open` in `POST /estimate`)
- Test: `scripts/test/studyEstimate.test.mjs` (replace `history beats pages beats AI beats default`)

- [ ] **Step 1: Write the failing test** `pages beat AI beat history beat default`: with history `[60, 90, 300]`, `minutesPerPage` `[2, 2, 2]`, parts `S. 10-20` and `Kapitel 1`, and `ai` `[null, 200]`, the result is `[{ minutes: 20, source: 'pages' }, { minutes: 200, source: 'ai' }]`. With `ai` `[null, null]` the second part is `{ minutes: 90, source: 'history' }`.
- [ ] **Step 2: Run, expect FAIL.**
- [ ] **Step 3: Implement**: reorder the checks in `estimateParts` to pages, AI, history, default. In `study.js`, `open` becomes every part whose source is not `pages`. This means more AI calls per estimate; the 20-per-day `aiLimiter` still applies.
- [ ] **Step 4: Run, expect PASS.** Update the "history needs 3 samples" test if it now fails only on order.
- [ ] **Step 5: Commit** — `fix(study): estimates keep part sizes once a user has history`

### Task 6 (phase 2): The user's past parts as examples in the prompt

**Files:**
- Modify: `utils/studyEstimate.js` (`askAi`), `study.js` (`POST /estimate`), `ai.js` (`EXAM_PLAN_SYSTEM` call in `/plan-exam`)
- Test: `scripts/test/studyEstimate.test.mjs`

**Interfaces:**
- `askAi({ ..., examples })`, `examples: Array<{ name: string, minutes: number }>`, at most 15, where `minutes` is `actual_minutes`.

- [ ] **Step 1: Write the failing test** `askAi puts past parts in the prompt`: with a fake client that records the request, `examples: [{ name: 'S. 1-20', minutes: 45 }]` makes the prompt contain `Parts this student finished before (name: minutes it really took):` and `S. 1-20: 45`. Without examples that line is absent.
- [ ] **Step 2: Run, expect FAIL.**
- [ ] **Step 3: Implement**: add the lines before `Parts (index: name):`. In `study.js`, pass the user's last 15 done parts (same subject first, then any), names only. Do the same in `/plan-exam`'s content.
- [ ] **Step 4: Run, expect PASS.**
- [ ] **Step 5: Commit** — `feat(study): AI estimates see the student's past parts`

Once a user has examples, pace and examples both correct the same error. After this task ships, check with the Task 1 query that the `ai` ratio didn't overshoot below 1; if it did, apply pace only to estimates made without examples.

### Task 7 (phase 2): Prompt wording against underestimating

**Files:**
- Modify: `utils/studyEstimate.js` (`askAi` prompt), `ai.js` (`EXAM_PLAN_SYSTEM`), `utils/ai.js` (`estimateHomeworkMinutes` system)
- Test: none new; existing `npm test` must still pass.

- [ ] **Step 1: Add one line to each prompt**: `Students usually underestimate: include getting started, short breaks and checking the work, and estimate for this student, not an ideal one.`
- [ ] **Step 2: Run** `npm test`, expect PASS.
- [ ] **Step 3: Commit** — `chore(ai): estimate prompts account for real study time`

Measure with the Task 1 query before keeping it. Pace already corrects most of this, so drop the change if the ratio moves below 1.

---

## Out of scope

- **Fine-tuning.** The Anthropic API doesn't offer it for the models Quidey uses, and pace plus examples cover the same need per user.
- **Untis homework estimates** (`estimateHomeworkMinutes`). Homework tasks don't record time actually spent, so there's nothing to calibrate against. Revisit if they start to.
- **Client changes.** Web and Android show whatever minutes the server returns, so pace needs no UI work.
