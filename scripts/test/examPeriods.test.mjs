import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';

const { cleanPeriod } = createRequire(import.meta.url)('../../examPeriods');
const ok = { name: ' Winter  exams ', startsOn: '2027-02-01', endsOn: '2027-02-19' };

test('a period needs a name and two real days, end not before start', () => {
    assert.deepEqual(cleanPeriod(ok), { name: 'Winter exams', startsOn: '2027-02-01', endsOn: '2027-02-19' });
    assert.deepEqual(cleanPeriod({ ...ok, endsOn: '2027-02-01' }).field, undefined);
    assert.equal(cleanPeriod({ ...ok, endsOn: '2027-01-31' }).field, 'endsOn');
    assert.equal(cleanPeriod({ ...ok, name: '  ' }).field, 'name');
    assert.equal(cleanPeriod({ ...ok, name: 'x'.repeat(101) }).field, 'name');
    assert.equal(cleanPeriod({ ...ok, startsOn: '2027-02-30' }).field, 'startsOn');
    assert.equal(cleanPeriod({ name: 'a', startsOn: '2027-02-01' }).field, 'endsOn');
    assert.equal(cleanPeriod(null).field, 'name');
});

test('a patch keeps what it leaves out and checks the merged days', () => {
    assert.equal(cleanPeriod({ name: 'New' }, ok && { ...ok, name: 'Winter exams' }).name, 'New');
    assert.equal(cleanPeriod({ startsOn: '2027-03-01' }, ok).field, 'endsOn');
});
