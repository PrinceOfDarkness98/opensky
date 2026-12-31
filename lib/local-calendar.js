/* OpenSky on-device calendar (server side) — a calendar that needs no account: events are kept on the Pi in
 * config/local-calendar.json. Used by MMM-OpenSky-Calendars (to show them) and MMM-OpenSky-EventEditor (to change them).
 * Both node helpers run in the same Node process and share this module, so a change is shown at once ("change" event).
 *
 * Stored event: { uid, calendar, title, start, end, allDay, description, location, updated }
 *   timed:   start/end = ISO datetimes;   all-day: start/end = "YYYY-MM-DD" with an INCLUSIVE end date
 * Writes are atomic (temp file + rename), so a power cut can't leave a half-written file.
 */
const fs = require("fs");
const path = require("path");
const crypto = require("crypto");
const { EventEmitter } = require("events");

const MM_ROOT = global.root_path || process.cwd();
const FILE = process.env.OPENSKY_LOCAL_CALENDAR || path.join(MM_ROOT, "config", "local-calendar.json");
const bus = new EventEmitter();

function readAll() {
  try {
    const data = JSON.parse(fs.readFileSync(FILE, "utf8"));
    return Array.isArray(data.events) ? data.events : [];
  } catch (e) {
    if (e.code !== "ENOENT") {
      // damaged file: keep a copy for recovery, start empty rather than crash
      try { fs.copyFileSync(FILE, `${FILE}.damaged-${Date.now()}`); } catch (x) { /* ignore */ }
      console.error(`[OpenSky] local-calendar.json unreadable (${e.message}); a copy was kept`);
    }
    return [];
  }
}

function writeAll(events) {
  fs.mkdirSync(path.dirname(FILE), { recursive: true });
  const tmp = `${FILE}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify({ version: 1, events }, null, 1));
  fs.renameSync(tmp, FILE);
  bus.emit("change");
}

const isDate = (s) => /^\d{4}-\d{2}-\d{2}$/.test(String(s));

function validate(d) {
  const title = String(d.title || "").trim();
  if (!title) throw new Error("Please add a title");
  const yearly = !!d.yearly;
  if (d.allDay) {
    const s = String(d.startDate || "").slice(0, 10), e = String(d.endDate || "").slice(0, 10);
    if (!isDate(s) || !isDate(e)) throw new Error("Please pick a start and end date");
    if (e < s) throw new Error("End date must be on or after the start date");
    return { title, allDay: true, start: s, end: e, ...(yearly ? { yearly: true } : {}) };
  }
  const s = new Date(d.startDate), e = new Date(d.endDate);
  if (isNaN(s) || isNaN(e)) throw new Error("Please pick a start and end time");
  if (e <= s) throw new Error("End time must be after start time");
  return { title, allDay: false, start: s.toISOString(), end: e.toISOString(), ...(yearly ? { yearly: true } : {}) };
}

function occurrenceForYear(ev, year) {
  const dur = toMs(ev, "end") - toMs(ev, "start");
  if (ev.allDay) {
    const [, m, d] = ev.start.split("-").map(Number);
    const lastDay = new Date(year, m, 0).getDate();
    const startMs = new Date(year, m - 1, Math.min(d, lastDay)).getTime();
    return { startMs, endMs: startMs + dur };
  }
  const s = new Date(ev.start);
  const lastDay = new Date(year, s.getMonth() + 1, 0).getDate();
  const startMs = new Date(year, s.getMonth(), Math.min(s.getDate(), lastDay), s.getHours(), s.getMinutes(), s.getSeconds(), s.getMilliseconds()).getTime();
  return { startMs, endMs: startMs + dur };
}

// An event on screen is found by its calendar + original title + original start (what the month view knows)
function findIndex(events, calendar, ref) {
  const want = new Date(ref.originalStart).getTime();
  const wantYear = isNaN(want) ? null : new Date(want).getFullYear();
  return events.findIndex((ev) => {
    if (ev.calendar !== calendar || ev.title !== String(ref.originalTitle || "").trim()) return false;
    if (Math.abs(toMs(ev, "start") - want) < 60000) return true;
    if (ev.yearly && wantYear !== null) {
      for (const y of [wantYear - 1, wantYear, wantYear + 1]) {
        if (Math.abs(occurrenceForYear(ev, y).startMs - want) < 60000) return true;
      }
    }
    return false;
  });
}

function toMs(ev, which) {
  if (!ev.allDay) return new Date(ev[which]).getTime();
  const [y, m, d] = ev[which].split("-").map(Number);
  return which === "start" ? new Date(y, m - 1, d).getTime() : new Date(y, m - 1, d + 1).getTime();   // exclusive end
}

const api = {
  FILE,
  on: (ev, fn) => bus.on(ev, fn),

  create(calendar, data) {
    const v = validate(data);
    const events = readAll();
    events.push({ uid: crypto.randomUUID(), calendar, ...v, description: String(data.description || ""), location: String(data.location || ""), updated: new Date().toISOString() });
    writeAll(events);
  },

  update(calendar, ref, data) {
    const events = readAll();
    const i = findIndex(events, calendar, ref);
    if (i < 0) throw Object.assign(new Error("Event not found (it may have just been changed)"), { status: 404 });
    const next = { ...events[i], ...validate(data), description: String(data.description ?? events[i].description ?? ""), updated: new Date().toISOString() };
    if (!data.yearly) delete next.yearly;
    events[i] = next;
    writeAll(events);
  },

  remove(calendar, ref) {
    const events = readAll();
    const i = findIndex(events, calendar, ref);
    if (i < 0) throw Object.assign(new Error("Event not found (it may have just been changed)"), { status: 404 });
    events.splice(i, 1);
    writeAll(events);
  },

  /** Events of one calendar in MagicMirror's calendar format (what CALENDAR_EVENTS carries). */
  mmEvents(calendar, now = new Date()) {
    const nowYear = now.getFullYear();
    const out = [];
    for (const ev of readAll().filter((e) => e.calendar === calendar)) {
      const firstYear = new Date(toMs(ev, "start")).getFullYear();
      if (!ev.yearly) {
        out.push({
          title: ev.title, startDate: String(toMs(ev, "start")), endDate: String(toMs(ev, "end")),
          fullDayEvent: !!ev.allDay, recurringEvent: false, class: "PUBLIC", firstYear,
          location: ev.location || false, geo: false, description: ev.description || false
        });
        continue;
      }
      const fromYear = Math.max(firstYear, nowYear - 1);
      const toYear = Math.max(firstYear, nowYear + 2);
      for (let y = fromYear; y <= toYear; y++) {
        const { startMs, endMs } = occurrenceForYear(ev, y);
        out.push({
          title: ev.title, startDate: String(startMs), endDate: String(endMs),
          fullDayEvent: !!ev.allDay, recurringEvent: true, yearly: true, class: "PUBLIC", firstYear,
          location: ev.location || false, geo: false, description: ev.description || false
        });
      }
    }
    return out;
  }
};

module.exports = api;
