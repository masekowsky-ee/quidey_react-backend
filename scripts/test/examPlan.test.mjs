// "Plan an exam" (ai.js POST /plan-exam): the request and the model's answer checked, and which
// model an account gets (utils/ai.js modelFor). No database.
import { test } from "node:test";
import assert from "node:assert/strict";
import { createRequire } from "node:module";

const require = createRequire(import.meta.url);
const { readExamRequest, cleanExamParts } = require("../../ai.js");
const { modelFor } = require("../../utils/ai.js");

test("topics: 1 to 39 (the review part makes 40), each a non-empty line of up to 200 characters", () => {
    assert.deepEqual(readExamRequest({ topics: ["  Integrale ", "Ableitungen\n2"] }), { topics: ["Integrale", "Ableitungen 2"], name: null });
    assert.equal(readExamRequest({ topics: Array(39).fill("x") }).topics.length, 39);
    for (const topics of [undefined, [], Array(40).fill("x"), [""], ["  "], [5], ["x".repeat(201)]]) {
        assert.equal(readExamRequest({ topics }).field, "topics", JSON.stringify(topics));
    }
    assert.equal(readExamRequest(undefined).field, "topics");
    assert.equal(readExamRequest({ topics: ["x"], name: "  " }).field, "name");
    assert.equal(readExamRequest({ topics: ["x"], name: "Analysis I" }).name, "Analysis I");
});

test("the model's parts: minutes kept in 15..1200, empty names dropped, at most 39", () => {
    assert.deepEqual(cleanExamParts({ parts: [
        { name: "Integrale", minutes: 5 }, { name: "Reihen", minutes: 5000 }, { name: " ", minutes: 60 },
        { name: "Grenzwerte", minutes: "x" }, { name: "Ableitungen", minutes: 90.4 },
    ] }), [
        { name: "Integrale", minutes: 15 }, { name: "Reihen", minutes: 1200 }, { name: "Grenzwerte", minutes: 60 }, { name: "Ableitungen", minutes: 90 },
    ]);
    assert.equal(cleanExamParts({ parts: Array.from({ length: 50 }, (_, i) => ({ name: `T${i}`, minutes: 30 })) }).length, 39);
    assert.deepEqual(cleanExamParts(null), []);
    assert.deepEqual(cleanExamParts({ parts: "x" }), []);
});

test("modelFor: Pro gets AI_MODEL_PRO (Sonnet by default), everybody else AI_MODEL", () => {
    const saved = { AI_MODEL: process.env.AI_MODEL, AI_MODEL_PRO: process.env.AI_MODEL_PRO };
    try {
        delete process.env.AI_MODEL;
        delete process.env.AI_MODEL_PRO;
        assert.equal(modelFor({ is_pro: true }), "claude-sonnet-5-5");
        assert.equal(modelFor({ pro_until: new Date(Date.now() + 86400000).toISOString() }), "claude-sonnet-5-5");
        assert.equal(modelFor({ is_max: true }), "claude-sonnet-5-5");
        assert.equal(modelFor({ is_pro: false, is_tester: true }), "claude-haiku-5-5");
        assert.equal(modelFor({ pro_until: new Date(Date.now() - 86400000).toISOString() }), "claude-haiku-5-5");
        process.env.AI_MODEL = "free-model";
        process.env.AI_MODEL_PRO = "pro-model";
        assert.equal(modelFor({ is_pro: true }), "pro-model");
        assert.equal(modelFor({}), "free-model");
    } finally {
        for (const [key, value] of Object.entries(saved)) {
            if (value === undefined) delete process.env[key]; else process.env[key] = value;
        }
    }
});

test("shortening a plan: only the goal's open parts, shortened, at least 15 minutes left (or what is left)", () => {
    const { cleanShortening } = require("../../ai.js");
    const parts = [
        { id: 1, name: "Grenzwerte", estimateMinutes: 120, credit: 30, remaining: 90, doneAt: null },
        { id: 2, name: "Integrale", estimateMinutes: 200, credit: 0, remaining: 200, doneAt: null },
        { id: 3, name: "Reihen", estimateMinutes: 60, credit: 50, remaining: 10, doneAt: null },
        { id: 4, name: "Fertig", estimateMinutes: 60, credit: 60, remaining: 0, doneAt: "2026-11-01" },
    ];
    assert.deepEqual(cleanShortening({ parts: [
        { id: 1, minutes: 60.4 },   // shortened
        { id: 2, minutes: 1 },      // to the floor of 15
        { id: 2, minutes: 100 },    // a second answer for a part is ignored
        { id: 3, minutes: 0 },      // 10 left is already under the floor: unchanged, left out
        { id: 4, minutes: 0 },      // done: not the AI's to change
        { id: 99, minutes: 10 },    // not this goal's part
        { id: "1", minutes: "x" },
    ] }, parts), [
        { id: 1, name: "Grenzwerte", estimateMinutes: 120, remaining: 90, newEstimateMinutes: 90, newRemaining: 60 },
        { id: 2, name: "Integrale", estimateMinutes: 200, remaining: 200, newEstimateMinutes: 15, newRemaining: 15 },
    ]);
    // longer is not shorter: unchanged parts are left out
    assert.deepEqual(cleanShortening({ parts: [{ id: 1, minutes: 500 }] }, parts), []);
    assert.deepEqual(cleanShortening(null, parts), []);
});

test("a syllabus: names up to 120 characters, empty and repeated topics dropped, at most 20 subjects of 60 topics", () => {
    const { cleanSyllabus } = require("../../ai.js");
    assert.deepEqual(cleanSyllabus({ subjects: [
        { name: " Mathe\n", topics: ["Integrale", " Integrale ", "", 5, "x".repeat(130)] },
        { name: "", topics: ["a"] },
        { name: "Leer", topics: [] },
        { name: "Bio", topics: "Zellen" },
    ] }), [{ name: "Mathe", topics: ["Integrale", "x".repeat(120)] }]);
    const big = cleanSyllabus({ subjects: Array.from({ length: 25 }, (_, i) => ({ name: `S${i}`, topics: Array.from({ length: 70 }, (_, j) => `T${j}`) })) });
    assert.equal(big.length, 20);
    assert.equal(big[0].topics.length, 60);
    assert.deepEqual(cleanSyllabus(null), []);
});

test("quick entry read by the AI: an exam needs its subject and its day, else it is a task", () => {
    const { cleanEntry } = require("../../ai.js");
    const entry = (raw) => cleanEntry({ remindersMinutesBefore: [], ...raw }, { types: [], text: "x" });
    assert.deepEqual(
        [entry({ kind: "exam", name: "Mathe Klausur", subject: " Mathe ", date: "2027-02-12" })].map(e => [e.kind, e.name, e.subject, e.due]),
        [["exam", "Mathe Klausur", "Mathe", "2027-02-12"]],
    );
    assert.deepEqual([entry({ kind: "exam", name: "Klausur", subject: "Mathe", date: null })].map(e => [e.kind, e.subject]), [["task", undefined]]);
    assert.deepEqual([entry({ kind: "exam", name: "Klausur", subject: " ", date: "2027-02-12" })].map(e => [e.kind, e.subject]), [["task", undefined]]);
    // a subject only belongs to an exam
    assert.equal(entry({ kind: "task", name: "Lernen", subject: "Mathe", date: "2027-02-12" }).subject, undefined);
    assert.equal(entry({ kind: "exam", name: "Mathe", subject: "x".repeat(80), date: "2027-02-12" }).subject.length, 60);
});
