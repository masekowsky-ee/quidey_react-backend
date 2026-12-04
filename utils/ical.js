// The course timetable from an iCal link (university mode; routes in ical.js). The link is anybody's
// URL, so the fetch is guarded: https only, every address the host resolves to must be public, the
// connection uses exactly the checked addresses (no second DNS answer), redirects are followed by
// hand (at most 3, each checked again), 10 s in all, at most 2 MB.
// The parser is our own: VEVENTs with UID, DTSTART/DTEND (UTC, TZID or floating), SUMMARY, LOCATION,
// RRULE FREQ=WEEKLY (INTERVAL, UNTIL, COUNT, BYDAY), EXDATE, RECURRENCE-ID; expanded to concrete
// lessons { uid, startsAt, endsAt, title, location } in a window.

const dns = require("dns");
const net = require("net");
const http = require("http");
const https = require("https");

const MAX_URL = 2000;
const MAX_BYTES = 2 * 1024 * 1024;
const TIMEOUT_MS = 10000;
const MAX_REDIRECTS = 3;
const MAX_LESSONS = 5000;
const MAX_WEEKS = 2000; // weeks one rule may walk after jumping to the window (the window is ~30 weeks)
const DAY_MS = 86400000;

class IcalError extends Error {
    constructor(code, message) {
        super(message || code);
        this.code = code;
    }
}

function validUrl(value) {
    if (typeof value !== "string") return null;
    const text = value.trim().replace(/^webcal:\/\//i, "https://");
    if (!text || text.length > MAX_URL) return null;
    let url;
    try { url = new URL(text); } catch { return null; }
    if (url.protocol !== "https:" || url.username || url.password || !url.hostname) return null;
    return url.toString();
}

// ---------- the SSRF guard ----------
const blockedV4 = ([a, b]) => a === 0 || a === 10 || a === 127 || a >= 224
    || (a === 169 && b === 254) || (a === 172 && b >= 16 && b <= 31) || (a === 192 && b === 168) || (a === 100 && b >= 64 && b <= 127);

// the eight 16-bit groups of a valid IPv6 address (a trailing dotted IPv4 part counts as two)
function hextets(address) {
    let text = address.split("%")[0].toLowerCase();
    const dotted = /(\d+)\.(\d+)\.(\d+)\.(\d+)$/.exec(text);
    if (dotted) {
        const [a, b, c, d] = dotted.slice(1).map(Number);
        text = `${text.slice(0, dotted.index)}${((a << 8) | b).toString(16)}:${((c << 8) | d).toString(16)}`;
    }
    const [head, tail] = text.split("::");
    const groups = (part) => (part ? part.split(":").map(h => parseInt(h, 16)) : []);
    const left = groups(head);
    const right = groups(tail);
    return tail === undefined ? left : [...left, ...Array(8 - left.length - right.length).fill(0), ...right];
}

const v4Of = (h) => [h[6] >> 8, h[6] & 255, h[7] >> 8, h[7] & 255];

// true for anything that isn't a public unicast address (also for text that isn't an IP at all)
function isBlockedAddress(address) {
    const kind = net.isIP(String(address));
    if (kind === 4) return blockedV4(address.split(".").map(Number));
    if (kind !== 6) return true;
    const h = hextets(address);
    const zeros = (n) => h.slice(0, n).every(x => x === 0);
    if (zeros(5) && h[5] === 0xffff) return blockedV4(v4Of(h)); // IPv4-mapped
    if (zeros(6)) return true; // ::, ::1 and the old IPv4-compatible form
    // NAT64: 64:ff9b::/96 and the local-use 64:ff9b:1::/48 both carry the IPv4 address in the last 32 bits
    if (h[0] === 0x64 && h[1] === 0xff9b) return blockedV4(v4Of(h));
    return (h[0] & 0xfe00) === 0xfc00 || (h[0] & 0xffc0) === 0xfe80 || (h[0] & 0xff00) === 0xff00;
}

// dns.lookup for the connection itself: every address is checked, the connection gets only checked ones
function guardedLookup(hostname, options, callback) {
    dns.lookup(hostname, { all: true, family: options?.family ?? 0 }, (err, addresses) => {
        if (err) return callback(err);
        if (!addresses.length || addresses.some(a => isBlockedAddress(a.address))) return callback(new IcalError("ICAL_BLOCKED", `${hostname} is not public`));
        if (options?.all) return callback(null, addresses);
        callback(null, addresses[0].address, addresses[0].family);
    });
}

// tests: links to the reserved host calendar.test go to a local fake over http (never in production)
const testBase = (url) => (process.env.NODE_ENV !== "production" && process.env.ICAL_TEST_BASE && url.hostname === "calendar.test" ? process.env.ICAL_TEST_BASE : null);

// one GET: { status, location } for a redirect, { status, body } otherwise
function get(url, signal) {
    const base = testBase(url);
    const host = url.hostname.replace(/^\[(.*)\]$/, "$1");
    // an IP literal never reaches the lookup
    if (!base && net.isIP(host) && isBlockedAddress(host)) return Promise.reject(new IcalError("ICAL_BLOCKED", `${host} is not public`));
    return new Promise((resolve, reject) => {
        const req = (base ? http : https).request(base ? new URL(url.pathname + url.search, base) : url, {
            signal, agent: false, headers: { Accept: "text/calendar, */*" }, ...(base ? {} : { lookup: guardedLookup }),
        }, (res) => {
            if (res.statusCode !== 200) {
                res.resume();
                return resolve({ status: res.statusCode, location: res.headers.location });
            }
            const chunks = [];
            let size = 0;
            res.on("data", (chunk) => {
                size += chunk.length;
                if (size > MAX_BYTES) {
                    reject(new IcalError("ICAL_TOO_LARGE"));
                    res.destroy();
                    return;
                }
                chunks.push(chunk);
            });
            res.on("end", () => resolve({ status: 200, body: Buffer.concat(chunks).toString("utf8") }));
            res.on("error", reject);
        });
        req.on("error", reject);
        req.end();
    });
}

async function fetchFeed(urlText) {
    const signal = AbortSignal.timeout(TIMEOUT_MS);
    let url = new URL(urlText);
    try {
        for (let hop = 0; hop <= MAX_REDIRECTS; hop++) {
            const res = await get(url, signal);
            if (res.status >= 300 && res.status < 400 && res.location) {
                let next = null;
                try { next = validUrl(new URL(res.location, url).toString()); } catch { /* a broken Location */ }
                if (!next) throw new IcalError("ICAL_BLOCKED", "redirect to a link that isn't https");
                url = new URL(next);
                continue;
            }
            if (res.status !== 200) throw new IcalError("ICAL_UNREACHABLE", `HTTP ${res.status}`);
            if (!res.body.includes("BEGIN:VCALENDAR")) throw new IcalError("ICAL_NOT_ICAL");
            return res.body;
        }
        throw new IcalError("ICAL_UNREACHABLE", "too many redirects");
    } catch (err) {
        if (err instanceof IcalError) throw err;
        throw new IcalError("ICAL_UNREACHABLE", err.message);
    }
}

// ---------- times ----------
// one formatter per known zone (only real IANA names are kept, so a file can't grow this)
const formats = new Map();
function formatIn(timeZone) {
    if (formats.has(timeZone)) return formats.get(timeZone);
    try {
        const format = new Intl.DateTimeFormat("en-US", { timeZone, hourCycle: "h23", year: "numeric", month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit", second: "2-digit" });
        formats.set(timeZone, format);
        return format;
    } catch {
        return null; // not an IANA zone
    }
}

// how far the zone's wall clock is ahead of UTC at that instant
function offsetAt(ms, timeZone) {
    const p = Object.fromEntries(formatIn(timeZone).formatToParts(new Date(ms)).map(part => [part.type, Number(part.value)]));
    return Date.UTC(p.year, p.month - 1, p.day, p.hour, p.minute, p.second) - Math.floor(ms / 1000) * 1000;
}

// an instant as the zone's wall-clock time (as if UTC)
const wallIn = (ms, timeZone) => (timeZone === "UTC" ? ms : ms + offsetAt(ms, timeZone));

// a wall-clock time (given as if it were UTC) in a zone → the real instant; twice, for days the clocks change
function wallToUtc(wall, timeZone) {
    if (timeZone === "UTC") return wall;
    const guess = wall - offsetAt(wall, timeZone);
    return wall - offsetAt(guess, timeZone);
}

// "20261013T101500" (+ "Z") or "20261013" → { wall (ms, as if UTC), date: bool, zone }; null when broken.
// A TZID that Intl doesn't know (Windows names, vendor prefixes) falls back to the default zone.
function readTime(value, params, defaultZone) {
    const m = /^(\d{4})(\d{2})(\d{2})(?:T(\d{2})(\d{2})(\d{2})(Z)?)?$/.exec(String(value).trim());
    if (!m) return null;
    // setUTCFullYear: Date.UTC would read the years 0-99 as 1900-1999
    const wall = new Date(Date.UTC(2000, +m[2] - 1, +m[3], +(m[4] ?? 0), +(m[5] ?? 0), +(m[6] ?? 0))).setUTCFullYear(+m[1]);
    if (Number.isNaN(wall)) return null;
    const zone = m[7] ? "UTC" : params.TZID && formatIn(params.TZID) ? params.TZID : defaultZone;
    return { wall, date: !m[4], zone };
}

// ---------- parsing ----------
function property(line) {
    let quoted = false;
    let i = 0;
    for (; i < line.length; i++) {
        if (line[i] === '"') quoted = !quoted;
        else if (line[i] === ":" && !quoted) break;
    }
    if (i === line.length) return null;
    const [name, ...params] = line.slice(0, i).split(";");
    return {
        name: name.toUpperCase(),
        params: Object.fromEntries(params.map(p => [p.slice(0, p.indexOf("=")).toUpperCase(), p.slice(p.indexOf("=") + 1).replace(/^"|"$/g, "")])),
        value: line.slice(i + 1),
    };
}

const unescape = (value) => value.replace(/\\([\\,;nN])/g, (_, c) => (c === "n" || c === "N" ? "\n" : c));
const clip = (value, max) => unescape(value ?? "").replace(/\s+/g, " ").trim().slice(0, max);

function readEvents(text) {
    const lines = text.replace(/\r?\n[ \t]/g, "").split(/\r?\n/);
    const events = [];
    let event = null;
    let nested = 0; // inside a VALARM or other part of the event
    for (const line of lines) {
        if (line === "BEGIN:VEVENT") { event = { EXDATE: [] }; nested = 0; continue; }
        if (!event) continue;
        if (line === "END:VEVENT") { events.push(event); event = null; continue; }
        if (line.startsWith("BEGIN:")) { nested += 1; continue; }
        if (line.startsWith("END:")) { nested -= 1; continue; }
        if (nested > 0) continue;
        const prop = property(line);
        if (!prop) continue;
        if (prop.name === "EXDATE") event.EXDATE.push(prop);
        else event[prop.name] = prop;
    }
    return events;
}

const RULE_DAYS = ["SU", "MO", "TU", "WE", "TH", "FR", "SA"];

// the start instants of one event's occurrences near and in the window, until `to` (or COUNT / UNTIL)
function* starts(event, start, skipped, from, to) {
    const rule = event.RRULE && Object.fromEntries(event.RRULE.value.split(";").map(part => part.split("=")).map(([k, v]) => [k.toUpperCase(), v ?? ""]));
    // shortcut: only weekly rules are expanded (lecture timetables); other rules keep their first date, add DAILY/MONTHLY when a feed needs them
    if (!rule || rule.FREQ !== "WEEKLY") {
        yield wallToUtc(start.wall, start.zone);
        return;
    }
    const interval = Math.max(1, Number.parseInt(rule.INTERVAL, 10) || 1);
    const count = Number.parseInt(rule.COUNT, 10) || Infinity;
    const until = rule.UNTIL && readTime(rule.UNTIL, {}, start.zone);
    const untilMs = until ? (until.date ? wallToUtc(until.wall + DAY_MS - 1, until.zone) : wallToUtc(until.wall, until.zone)) : Infinity;
    const startDay = new Date(start.wall).getUTCDay();
    const listed = (rule.BYDAY ?? "").split(",").map(d => RULE_DAYS.indexOf(d.trim().slice(-2).toUpperCase())).filter(d => d >= 0);
    // no valid day listed (also BYDAY=XX): the start's own weekday, so every week has a date
    const days = listed.length ? listed : [startDay];
    const offsets = [...new Set(days.map(d => (d + 6) % 7))].sort((a, b) => a - b); // Monday first
    const weekStart = start.wall - ((startDay + 6) % 7) * DAY_MS;
    // jump to the first week that can reach the window (each of its dates + 2 days ≥ from); the dates of the
    // weeks jumped over still count for COUNT: those of the first week on or after DTSTART, then all of each week
    const WEEK_MS = 7 * DAY_MS * interval;
    const skippedWeeks = Math.max(0, Math.ceil((from - 8 * DAY_MS - weekStart) / WEEK_MS));
    let n = skippedWeeks === 0 ? 0 : offsets.filter(offset => weekStart + offset * DAY_MS >= start.wall).length + (skippedWeeks - 1) * offsets.length;
    if (n >= count) return;
    // bounded by the window anyway; the cap makes sure no input can spin here
    for (let week = skippedWeeks * interval, steps = 0; steps < MAX_WEEKS; week += interval, steps += 1) {
        for (const offset of offsets) {
            const wall = weekStart + (week * 7 + offset) * DAY_MS;
            if (wall < start.wall) continue;
            // wall clock vs. instant differ by at most 14 h: exact times only near the window
            if (wall - 14 * 3600000 > Math.min(untilMs, to)) return;
            n += 1;
            if (n > count) return;
            // long before the window (a lesson is at most a day): no exact time needed
            if (skipped.has(wall) || wall + 2 * DAY_MS < from) continue;
            const ms = wallToUtc(wall, start.zone);
            if (ms > untilMs) return;
            yield ms;
        }
    }
}

function parseIcs(text, { from, to, timeZone = "Europe/Berlin" }) {
    const events = readEvents(String(text));
    // moved or cancelled single dates of a series: their original start is left out of the series
    const moved = new Map();
    for (const event of events) {
        if (!event.UID || !event["RECURRENCE-ID"]) continue;
        const original = readTime(event["RECURRENCE-ID"].value, event["RECURRENCE-ID"].params, timeZone);
        if (original) moved.set(event.UID.value, [...(moved.get(event.UID.value) ?? []), original]);
    }
    const lessons = [];
    for (const event of events) {
        if (!event.UID || !event.DTSTART || !event.DTEND || /CANCELLED/i.test(event.STATUS?.value ?? "")) continue;
        const start = readTime(event.DTSTART.value, event.DTSTART.params, timeZone);
        const end = readTime(event.DTEND.value, event.DTEND.params, timeZone);
        // all-day entries (holidays, deadlines) aren't lessons
        if (!start || !end || start.date || end.date) continue;
        const duration = wallToUtc(end.wall, end.zone) - wallToUtc(start.wall, start.zone);
        if (!(duration > 0 && duration <= DAY_MS)) continue;
        // left-out dates, as wall-clock times in the event's own zone
        const skipped = new Set();
        const exdates = event.EXDATE.flatMap(prop => prop.value.split(",").map(value => readTime(value, prop.params, timeZone)));
        for (const ex of event["RECURRENCE-ID"] ? [] : [...exdates, ...(moved.get(event.UID.value) ?? [])]) {
            if (!ex) continue;
            if (ex.date) skipped.add(ex.wall + (start.wall % DAY_MS));
            else skipped.add(wallIn(wallToUtc(ex.wall, ex.zone), start.zone));
        }
        const uid = clip(event.UID.value, 255);
        const title = clip(event.SUMMARY?.value, 200);
        const location = clip(event.LOCATION?.value, 200);
        for (const ms of starts(event, start, skipped, from, to)) {
            if (ms >= to) break;
            if (ms + duration <= from) continue;
            lessons.push({ uid, startsAt: new Date(ms), endsAt: new Date(ms + duration), title, location });
            if (lessons.length >= MAX_LESSONS) return lessons;
        }
    }
    return lessons;
}

module.exports = { IcalError, validUrl, isBlockedAddress, guardedLookup, fetchFeed, parseIcs };
