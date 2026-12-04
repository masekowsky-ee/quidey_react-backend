import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const { toPoints, fromPoints, average, weightedAverage, finalGrade, subjectGrade } = require('../../utils/grades');

test('marks become points by 17 - 3 * mark, out of range is null', () => {
    assert.equal(toPoints(1, 'marks'), 14);
    assert.equal(toPoints(2, 'marks'), 11);
    assert.equal(toPoints(6, 'marks'), 0);
    assert.equal(toPoints(1.5, 'marks'), 12.5);
    assert.equal(toPoints(7, 'marks'), null);
    assert.equal(toPoints(0.9, 'marks'), null);
    assert.equal(toPoints(16, 'points'), null);
    assert.equal(toPoints(-1, 'points'), null);
    assert.equal(toPoints(12, 'points'), 12);
    assert.equal(toPoints('12', 'points'), null);
    assert.equal(toPoints(NaN, 'points'), null);
});

test('points are shown back as marks (to 0.1) or points', () => {
    assert.equal(fromPoints(11, 'marks'), 2);
    assert.equal(fromPoints(12.5, 'marks'), 1.5);
    assert.equal(fromPoints(14, 'points'), 14);
    assert.equal(fromPoints(0, 'marks'), 5.7);
});

test('the average is a plain mean, null without grades', () => {
    assert.equal(average([]), null);
    assert.equal(average([10, 12]), 11);
    assert.equal(average([10, 11]), 10.5);
});

test('the weighted average counts each graded subject by its credits', () => {
    assert.deepEqual(weightedAverage([]), { points: null, credits: 0 });
    assert.deepEqual(weightedAverage([{ credits: 10, points: 12 }, { credits: 5, points: 6 }]), { points: 10, credits: 15 });
    // no credits, zero credits or no grade: left out
    assert.deepEqual(
        weightedAverage([{ credits: 6, points: 9 }, { credits: null, points: 15 }, { credits: 0, points: 0 }, { credits: 6, points: null }]),
        { points: 9, credits: 6 }
    );
    assert.deepEqual(weightedAverage([{ credits: 5, points: null }]), { points: null, credits: 0 });
});

test('a subject grade weighs the written and the oral mean by the written share', () => {
    assert.equal(finalGrade(12, 6, 50), 9);
    assert.equal(finalGrade(12, 6, 30), 7.8);
    assert.equal(finalGrade(12, null, 30), 12);
    assert.equal(finalGrade(null, 6, 30), 6);
    assert.equal(finalGrade(null, null, 50), null);
    assert.deepEqual(subjectGrade({ written: [10, 12], oral: [8] }, 50), { written: 11, oral: 8, final: 9.5, writtenCount: 2, oralCount: 1 });
    assert.deepEqual(subjectGrade(undefined, 50), { written: null, oral: null, final: null, writtenCount: 0, oralCount: 0 });
});
