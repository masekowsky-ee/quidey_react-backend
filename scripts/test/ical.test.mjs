// utils/ical.js without network or database: the link check, the SSRF guard's address classes and
// lookup, and the parser on a fixture file.
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { createRequire } from "node:module";

const ical = createRequire(import.meta.url)("../../utils/ical");
const fixture = readFileSync(new URL("./fixtures/semester.ics", import.meta.url), "utf8");

test("a link is https (webcal:// becomes https), without user info, at most 2000 characters", () => {
    assert.equal(ical.validUrl(" https://uni.example.org/cal.ics?k=1 "), "https://uni.example.org/cal.ics?k=1");
    assert.equal(ical.validUrl("webcal://uni.example.org/cal.ics"), "https://uni.example.org/cal.ics");
    assert.equal(ical.validUrl("WEBCAL://uni.example.org/x"), "https://uni.example.org/x");
    for (const bad of ["http://uni.example.org/cal.ics", "ftp://uni.example.org/x", "https://me:pw@uni.example.org/x", "file:///etc/passwd", "nonsense", "", null, 42,
        `https://uni.example.org/${"a".repeat(2000)}`]) {
        assert.equal(ical.validUrl(bad), null, String(bad).slice(0, 40));
    }
});

test("private, loopback, link-local, CGNAT and unspecified addresses are blocked, also IPv4-mapped", () => {
    const blocked = [
        "127.0.0.1", "127.255.0.9", "10.0.0.1", "172.16.0.1", "172.31.255.255", "192.168.1.1", "169.254.169.254", "0.0.0.0", "0.1.2.3",
        "100.64.0.1", "100.127.255.255", "224.0.0.1", "255.255.255.255",
        "::1", "::", "fc00::1", "fd12:3456::1", "fe80::1", "fe80::1%en0", "febf::1", "ff02::1",
        "::ffff:127.0.0.1", "::ffff:7f00:1", "::ffff:10.0.0.1", "::ffff:a9fe:a9fe", "0:0:0:0:0:ffff:c0a8:0101", "::127.0.0.1", "64:ff9b::7f00:1",
        "localhost", "not-an-ip",
    ];
    for (const address of blocked) assert.equal(ical.isBlockedAddress(address), true, address);
    const open = ["8.8.8.8", "172.15.0.1", "172.32.0.1", "100.63.255.255", "100.128.0.1", "192.169.0.1", "2001:db8::1", "2a00:1450:4001::1", "::ffff:8.8.8.8", "::ffff:808:808", "64:ff9b::808:808", "fec0::1"];
    for (const address of open) assert.equal(ical.isBlockedAddress(address), false, address);
});

test("the guarded lookup refuses a name that resolves to a blocked address", async () => {
    const lookup = (options) => new Promise((resolve) => ical.guardedLookup("localhost", options, (err, ...rest) => resolve({ err, rest })));
    for (const options of [{}, { all: true }]) {
        const { err } = await lookup(options);
        assert.equal(err?.code, "ICAL_BLOCKED");
    }
});

test("fetching refuses blocked hosts before connecting, IP literals too", async () => {
    for (const url of ["https://localhost/cal.ics", "https://127.0.0.1/cal.ics", "https://[::ffff:7f00:1]/cal.ics", "https://[::1]:8443/x"]) {
        await assert.rejects(ical.fetchFeed(url), (err) => err.code === "ICAL_BLOCKED", url);
    }
});

const at = (iso) => new Date(iso).toISOString();

test("the parser expands weekly rules in the window, with time zones, exceptions and moved dates", () => {
    const lessons = ical.parseIcs(fixture, { from: Date.parse("2026-10-01T00:00:00Z"), to: Date.parse("2026-11-15T00:00:00Z"), timeZone: "Europe/Berlin" });
    const rows = lessons.map(l => [l.uid, at(l.startsAt), at(l.endsAt), l.title, l.location])
        .sort((a, b) => a[1].localeCompare(b[1]) || a[0].localeCompare(b[0]));
    assert.deepEqual(rows, [
        // UTC, \n unescaped, the alarm's SUMMARY ignored
        ["intro@uni", "2026-10-02T09:00:00.000Z", "2026-10-02T10:00:00.000Z", "Einführung Teil 1", ""],
        // every other week, Monday and Wednesday, three times
        ["lab@uni", "2026-10-05T12:00:00.000Z", "2026-10-05T13:30:00.000Z", "Labor", ""],
        // TZID other than Berlin
        ["guest@uni", "2026-10-05T13:00:00.000Z", "2026-10-05T14:00:00.000Z", "Gastvortrag", ""],
        // an unknown TZID (Windows name) counts as the default zone
        ["windows@uni", "2026-10-06T07:00:00.000Z", "2026-10-06T08:00:00.000Z", "Tutorium", ""],
        ["lab@uni", "2026-10-07T12:00:00.000Z", "2026-10-07T13:30:00.000Z", "Labor", ""],
        // floating time: the default zone
        ["floating@uni", "2026-10-08T07:00:00.000Z", "2026-10-08T08:00:00.000Z", "Sprechstunde", ""],
        // folded line and \, \; unescaped; summer time
        ["analysis@uni", "2026-10-13T08:15:00.000Z", "2026-10-13T09:45:00.000Z", "Analysis I, Vorlesung", "HS 1; Gebäude A"],
        ["lab@uni", "2026-10-19T12:00:00.000Z", "2026-10-19T13:30:00.000Z", "Labor", ""],
        // the 20th moved to the 21st (RECURRENCE-ID); the 27th left out (EXDATE)
        ["analysis@uni", "2026-10-21T10:00:00.000Z", "2026-10-21T11:30:00.000Z", "Analysis I (verlegt)", "HS 2"],
        // winter time: still 10:15 in Berlin
        ["analysis@uni", "2026-11-03T09:15:00.000Z", "2026-11-03T10:45:00.000Z", "Analysis I, Vorlesung", "HS 1; Gebäude A"],
        ["analysis@uni", "2026-11-10T09:15:00.000Z", "2026-11-10T10:45:00.000Z", "Analysis I, Vorlesung", "HS 1; Gebäude A"],
    ]);
});

test("the window cuts both ends; a feed's floating times follow the given zone", () => {
    const lessons = ical.parseIcs(fixture, { from: Date.parse("2026-11-01T00:00:00Z"), to: Date.parse("2026-11-05T00:00:00Z"), timeZone: "Europe/Berlin" });
    assert.deepEqual(lessons.map(l => at(l.startsAt)), ["2026-11-03T09:15:00.000Z"]);
    const floating = ical.parseIcs(fixture, { from: Date.parse("2026-10-08T00:00:00Z"), to: Date.parse("2026-10-09T00:00:00Z"), timeZone: "America/New_York" });
    assert.deepEqual(floating.map(l => [l.uid, at(l.startsAt)]), [["floating@uni", "2026-10-08T13:00:00.000Z"]]);
});

test("a rule without an end stops at the window; an empty or broken file gives nothing", () => {
    const text = ["BEGIN:VCALENDAR", "BEGIN:VEVENT", "UID:x", "DTSTART:20200106T080000Z", "DTEND:20200106T090000Z", "RRULE:FREQ=WEEKLY", "SUMMARY:Ewig", "END:VEVENT", "END:VCALENDAR"].join("\n");
    const lessons = ical.parseIcs(text, { from: Date.parse("2026-10-01T00:00:00Z"), to: Date.parse("2026-10-29T00:00:00Z") });
    assert.deepEqual(lessons.map(l => at(l.startsAt)), ["2026-10-05T08:00:00.000Z", "2026-10-12T08:00:00.000Z", "2026-10-19T08:00:00.000Z", "2026-10-26T08:00:00.000Z"]);
    assert.deepEqual(ical.parseIcs("", { from: 0, to: Date.now() }), []);
    assert.deepEqual(ical.parseIcs("BEGIN:VEVENT\nUID:a\nDTSTART:garbage\nDTEND:20261001T100000Z\nEND:VEVENT", { from: 0, to: Date.now() }), []);
});

test("fetching follows redirects by hand, checks each one, and stops at 3 redirects and 2 MB", async (t) => {
    const http = await import("node:http");
    const big = `BEGIN:VCALENDAR\n${"X".repeat(2 * 1024 * 1024)}`;
    const server = http.createServer((req, res) => {
        const go = (location) => { res.writeHead(302, { Location: location }); res.end(); };
        if (req.url === "/ok.ics") return res.end("BEGIN:VCALENDAR\r\nEND:VCALENDAR\r\n");
        if (req.url === "/hop") return go("https://calendar.test/ok.ics");
        if (req.url === "/to-loopback") return go("https://localhost/ok.ics");
        if (req.url === "/to-http") return go("http://calendar.test/ok.ics");
        if (req.url.startsWith("/loop")) return go(`/loop${req.url.length}`);
        if (req.url === "/big.ics") return res.end(big);
        if (req.url === "/page") return res.end("<html></html>");
        res.writeHead(404); res.end();
    });
    await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
    process.env.ICAL_TEST_BASE = `http://127.0.0.1:${server.address().port}`;
    t.after(() => { delete process.env.ICAL_TEST_BASE; server.close(); });
    const base = "https://calendar.test";
    assert.match(await ical.fetchFeed(`${base}/hop`), /BEGIN:VCALENDAR/);
    const fails = async (path, code) => assert.rejects(ical.fetchFeed(`${base}${path}`), (err) => err.code === code, path);
    await fails("/to-loopback", "ICAL_BLOCKED");
    await fails("/to-http", "ICAL_BLOCKED");
    await fails("/loop", "ICAL_UNREACHABLE");
    await fails("/big.ics", "ICAL_TOO_LARGE");
    await fails("/page", "ICAL_NOT_ICAL");
    await fails("/missing", "ICAL_UNREACHABLE");
});
