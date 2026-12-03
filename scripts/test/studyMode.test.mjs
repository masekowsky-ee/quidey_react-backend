import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const { STUDY_MODES } = require('../../utils/studyMode');

test('the modes are school and university, school first (the default)', () => {
    assert.deepEqual(STUDY_MODES, ['school', 'university']);
});

test('the migration and schema.sql allow exactly these modes and default to school', () => {
    const list = STUDY_MODES.map((m) => `'${m}'`).join(', ');
    for (const file of ['migrations/058_study_mode.sql', 'schema.sql']) {
        const sql = readFileSync(new URL(`../../${file}`, import.meta.url), 'utf8');
        assert.ok(sql.includes(`CHECK (study_mode IN (${list}))`), file);
        assert.ok(sql.includes("study_mode text NOT NULL DEFAULT 'school'"), file);
    }
});
