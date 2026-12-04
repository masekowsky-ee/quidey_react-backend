import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';

const { cleanSemester } = createRequire(import.meta.url)('../../semesters');

test('a semester needs a name; its days are optional, end not before start', () => {
    assert.deepEqual(cleanSemester({ name: ' WS  26/27 ' }), { name: 'WS 26/27', startsOn: null, endsOn: null, archived: false });
    assert.deepEqual(cleanSemester({ name: 'SS 27', startsOn: '2027-04-01', endsOn: '2027-09-30', archived: true }),
        { name: 'SS 27', startsOn: '2027-04-01', endsOn: '2027-09-30', archived: true });
    assert.equal(cleanSemester({ name: 'x', startsOn: '2027-04-01', endsOn: '2027-03-31' }).field, 'endsOn');
    assert.equal(cleanSemester({ name: 'x', startsOn: '2027-02-30' }).field, 'startsOn');
    assert.equal(cleanSemester({ name: 'x', endsOn: 5 }).field, 'endsOn');
    assert.equal(cleanSemester({ name: 'x', archived: 'yes' }).field, 'archived');
    assert.equal(cleanSemester({ name: 'x'.repeat(61) }).field, 'name');
    assert.equal(cleanSemester(null).field, 'name');
});

test('a patch keeps what it leaves out, clears a day with null and checks the merged days', () => {
    const base = { name: 'WS', startsOn: '2026-10-01', endsOn: '2027-03-31', archived: false };
    assert.deepEqual(cleanSemester({ archived: true }, base), { ...base, archived: true });
    assert.deepEqual(cleanSemester({ endsOn: null }, base), { ...base, endsOn: null });
    assert.equal(cleanSemester({ startsOn: '2027-04-01' }, base).field, 'endsOn');
});
