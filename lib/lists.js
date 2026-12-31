/* OpenSky lists (server side) — the family's lists, from whichever provider each list uses.
 * Used by MMM-OpenSky-Lists' node helper. The page never talks to a provider (or sees a token) itself.
 *
 * A list (from opensky.json → lists.lists):  { name, color?, provider: "local" | "todoist", project? }
 *   local   — kept on the Pi in config/lists.json (no account). Default.
 *   todoist — a Todoist project: "project" (its name; default: the list's name) or "projectId".
 *             Token: secrets.json → lists.todoist.token
 *   homeassistant — a Home Assistant to-do list: "entity" (e.g. "todo.shopping_list").
 *             Address + long-lived token: secrets.json → homeassistant.url / homeassistant.token
 *
 * Every provider answers the same calls:
 *   items(list)                → [{ id, text }]   (open items, in the provider's order)
 *   add(list, text) · check(list, item) · edit(list, item, text) · remove(list, item)
 * An item is { id, text }. Errors carry a friendly message (shown on screen as a toast).
 */
const fs = require("fs");
const path = require("path");
const crypto = require("crypto");

const MM_ROOT = global.root_path || process.cwd();
const { secret } = require(path.join(__dirname, "secrets.js"));

/* ---------------- on-device lists ---------------- */
const FILE = process.env.OPENSKY_LOCAL_LISTS || path.join(MM_ROOT, "config", "lists.json");

function readStore() {
  try {
    const data = JSON.parse(fs.readFileSync(FILE, "utf8"));
    return data && typeof data.lists === "object" && data.lists ? data : { version: 1, lists: {} };
  } catch (e) {
    if (e.code !== "ENOENT") {
      // damaged file: keep a copy for recovery, start empty rather than crash
      try { fs.copyFileSync(FILE, `${FILE}.damaged-${Date.now()}`); } catch (x) { /* ignore */ }
      console.error(`[OpenSky] lists.json unreadable (${e.message}); a copy was kept`);
    }
    return { version: 1, lists: {} };
  }
}

function writeStore(store) {
  fs.mkdirSync(path.dirname(FILE), { recursive: true });
  const tmp = `${FILE}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(store, null, 1));
  fs.renameSync(tmp, FILE);   // atomic: a power cut can't leave half a file
}

function cleanText(text) {
  const t = String(text || "").replace(/\s+/g, " ").trim();
  if (!t) throw new Error("Please type something first");
  if (t.length > 500) throw new Error("That's a bit long — keep it under 500 characters");
  return t;
}

const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;
const REPEAT_UNITS = new Set(["day", "week", "month", "year"]);

function todayYmd(now = new Date()) {
  const pad = (n) => String(n).padStart(2, "0");
  return `${now.getFullYear()}-${pad(now.getMonth() + 1)}-${pad(now.getDate())}`;
}

function cleanShowOn(v) {
  if (v == null || v === "") return null;
  const s = String(v).trim();
  if (!DATE_RE.test(s)) throw new Error("Pick a valid date (YYYY-MM-DD)");
  return s;
}

function cleanRepeat(r) {
  if (!r || typeof r !== "object" || !r.every || r.every === "none") return null;
  const every = String(r.every);
  if (!REPEAT_UNITS.has(every)) throw new Error("Unknown repeat schedule");
  const interval = Math.max(1, Math.min(99, Math.round(Number(r.interval) || 1)));
  return { every, interval };
}

function addPeriod(ymd, every, interval = 1) {
  const [y, m, d] = ymd.split("-").map(Number);
  const n = Math.max(1, Math.min(99, Math.round(Number(interval) || 1)));
  if (every === "day") return todayYmd(new Date(y, m - 1, d + n));
  if (every === "week") return todayYmd(new Date(y, m - 1, d + n * 7));
  if (every === "month" || every === "year") {
    const totalMonths = (y * 12 + (m - 1)) + (every === "year" ? n * 12 : n);
    const ty = Math.floor(totalMonths / 12), tm = totalMonths % 12;
    const lastDay = new Date(ty, tm + 1, 0).getDate();
    return todayYmd(new Date(ty, tm, Math.min(d, lastDay)));
  }
  return ymd;
}

function formatLocalItem(x) {
  const out = { id: x.id, text: x.text };
  if (x.showOn) out.showOn = x.showOn;
  if (x.repeat) out.repeat = x.repeat;
  return out;
}

function localChange(list, fn) {
  const store = readStore();
  const items = Array.isArray(store.lists[list.name]) ? store.lists[list.name] : [];
  fn(items);
  store.lists[list.name] = items;
  writeStore(store);
}

function localFind(items, item) {
  const i = items.findIndex((x) => x.id === item.id);
  if (i < 0) throw new Error("That item is gone (it may have just been changed)");
  return i;
}

const local = {
  async items(list, now) {
    const today = todayYmd(now);
    const items = readStore().lists[list.name];
    return (Array.isArray(items) ? items : [])
      .filter((x) => !x.showOn || x.showOn <= today)
      .map(formatLocalItem);
  },
  async upcoming(list, now) {
    const today = todayYmd(now);
    const items = readStore().lists[list.name];
    return (Array.isArray(items) ? items : [])
      .filter((x) => x.showOn && x.showOn > today)
      .sort((a, b) => a.showOn.localeCompare(b.showOn))
      .map(formatLocalItem);
  },
  async add(list, text, opts = {}) {
    const t = cleanText(text);
    const showOn = cleanShowOn(opts && opts.showOn);
    const repeat = cleanRepeat(opts && opts.repeat);
    const entry = { id: crypto.randomUUID(), text: t, created: new Date().toISOString() };
    if (showOn) entry.showOn = showOn;
    if (repeat) entry.repeat = repeat;
    localChange(list, (items) => items.push(entry));
  },
  async check(list, item, now) {
    const today = todayYmd(now);
    localChange(list, (items) => {
      const idx = localFind(items, item);
      const cur = items[idx];
      if (cur.repeat && REPEAT_UNITS.has(cur.repeat.every)) {
        const base = cur.showOn && cur.showOn > today ? cur.showOn : today;
        let next = addPeriod(base, cur.repeat.every, cur.repeat.interval);
        while (next <= today) next = addPeriod(next, cur.repeat.every, cur.repeat.interval);
        cur.showOn = next;
      } else {
        items.splice(idx, 1);
      }
    });
  },
  async remove(list, item) { localChange(list, (items) => items.splice(localFind(items, item), 1)); },
  async edit(list, item, text, opts) {
    const t = cleanText(text);
    const hasOpts = opts && typeof opts === "object";
    const showOn = hasOpts && "showOn" in opts ? cleanShowOn(opts.showOn) : undefined;
    const repeat = hasOpts && "repeat" in opts ? cleanRepeat(opts.repeat) : undefined;
    localChange(list, (items) => {
      const cur = items[localFind(items, item)];
      cur.text = t;
      if (showOn !== undefined) { if (showOn) cur.showOn = showOn; else delete cur.showOn; }
      if (repeat !== undefined) { if (repeat) cur.repeat = repeat; else delete cur.repeat; }
    });
  }
};

/* ---------------- Todoist (API v1) ---------------- */
const TODOIST = process.env.OPENSKY_TODOIST_API || "https://api.todoist.com/api/v1";
let projectIds = new Map();   // project name (lower case) → id, for this token
let projectToken = null;

function todoistToken() {
  const t = secret("lists.todoist.token");
  if (!t) throw new Error("Todoist isn't set up — add your API token to secrets.json (lists.todoist.token)");
  return t;
}

async function todoist(method, url, body) {
  const token = todoistToken();
  let res;
  try {
    res = await fetch(`${TODOIST}${url}`, {
      method,
      headers: { Authorization: `Bearer ${token}`, ...(body ? { "Content-Type": "application/json" } : {}) },
      body: body ? JSON.stringify(body) : undefined,
      signal: AbortSignal.timeout(15000)
    });
  } catch (e) {
    throw new Error("Can't reach Todoist. Check the internet and try again.");
  }
  if (res.status === 401 || res.status === 403) throw new Error("Todoist refused the API token — check lists.todoist.token in secrets.json");
  if (res.status === 404) throw Object.assign(new Error("Not found in Todoist (it may have just been changed)"), { status: 404 });
  if (res.status === 429) throw new Error("Todoist says slow down — try again in a minute");
  if (!res.ok) throw new Error(`Todoist error (HTTP ${res.status})`);
  return res.status === 204 ? null : res.json().catch(() => null);
}

async function todoistAll(url) {
  const out = [];
  let cursor = null;
  do {
    const sep = url.includes("?") ? "&" : "?";
    const page = await todoist("GET", `${url}${sep}limit=200${cursor ? `&cursor=${encodeURIComponent(cursor)}` : ""}`);
    out.push(...((page && page.results) || []));
    cursor = page && page.next_cursor;
  } while (cursor);
  return out;
}

async function projectId(list) {
  if (list.projectId) return String(list.projectId);
  const want = String(list.project || list.name);
  const token = todoistToken();
  if (token !== projectToken || !projectIds.has(want.toLowerCase())) {
    projectIds = new Map((await todoistAll("/projects")).map((p) => [String(p.name).toLowerCase(), p.id]));
    projectToken = token;
  }
  const id = projectIds.get(want.toLowerCase());
  if (!id) throw new Error(`No Todoist project called "${want}" — check the list's "project" in opensky.json`);
  return id;
}

const todo = {
  async items(list) {
    const id = await projectId(list);
    const tasks = await todoistAll(`/tasks?project_id=${encodeURIComponent(id)}`);
    return tasks.filter((t) => !t.checked && !t.is_deleted)
      .sort((a, b) => (a.child_order ?? 0) - (b.child_order ?? 0))
      .map((t) => ({ id: String(t.id), text: t.content }));
  },
  async add(list, text) { await todoist("POST", "/tasks", { content: cleanText(text), project_id: await projectId(list) }); },
  async check(list, item) { await todoist("POST", `/tasks/${encodeURIComponent(item.id)}/close`); },
  async edit(list, item, text) { await todoist("POST", `/tasks/${encodeURIComponent(item.id)}`, { content: cleanText(text) }); },
  async remove(list, item) { await todoist("DELETE", `/tasks/${encodeURIComponent(item.id)}`); }
};

/* ---------------- Home Assistant to-do lists ---------------- */
async function ha(service, body, response) {
  const url = String(secret("homeassistant.url") || "").replace(/\/+$/, ""), token = secret("homeassistant.token");
  if (!url || !token) throw new Error("Home Assistant isn't set up — add homeassistant.url and homeassistant.token to secrets.json");
  let res;
  try {
    res = await fetch(`${url}/api/services/todo/${service}${response ? "?return_response" : ""}`, {
      method: "POST", headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" },
      body: JSON.stringify(body), signal: AbortSignal.timeout(15000)
    });
  } catch (e) {
    throw new Error("Can't reach Home Assistant. Is it on, and is the address right?");
  }
  if (res.status === 401 || res.status === 403) throw new Error("Home Assistant refused the token — check homeassistant.token in secrets.json");
  if (res.status === 400) throw new Error("Home Assistant didn't accept that (does the to-do list exist?)");
  if (!res.ok) throw new Error(`Home Assistant error (HTTP ${res.status})`);
  return res.json().catch(() => null);
}
const entity = (list) => {
  const e = String(list.entity || "");
  if (!/^todo\.[a-z0-9_]+$/.test(e)) throw new Error(`"${list.name}" needs its Home Assistant list, e.g. "entity": "todo.shopping_list"`);
  return e;
};

const homeassistant = {
  async items(list) {
    const e = entity(list);
    const d = await ha("get_items", { entity_id: e, status: "needs_action" }, true);
    const items = (((d && d.service_response) || {})[e] || {}).items || [];
    return items.filter((it) => it.status !== "completed").map((it) => ({ id: String(it.uid || it.summary), text: it.summary }));
  },
  async add(list, text) { await ha("add_item", { entity_id: entity(list), item: cleanText(text) }); },
  async check(list, item) { await ha("update_item", { entity_id: entity(list), item: item.id, status: "completed" }); },
  async edit(list, item, text) { await ha("update_item", { entity_id: entity(list), item: item.id, rename: cleanText(text) }); },
  async remove(list, item) { await ha("remove_item", { entity_id: entity(list), item: [item.id] }); }
};

/* ---------------- list order (opensky.json → lists.lists) ---------------- */
function reorderArray(current, order) {
  if (!Array.isArray(current) || !Array.isArray(order)) return Array.isArray(current) ? current.slice() : [];
  const byName = new Map(current.map((l) => [l && l.name, l]));
  const seen = new Set();
  const out = [];
  for (const name of order) {
    if (typeof name !== "string" || seen.has(name) || !byName.has(name)) continue;
    seen.add(name);
    out.push(byName.get(name));
  }
  for (const l of current) {
    if (!seen.has(l && l.name)) out.push(l);
  }
  return out;
}

function saveListOrder(order, settingsFile) {
  const file = settingsFile || process.env.OPENSKY_SETTINGS || path.join(MM_ROOT, "config", "opensky.json");
  if (!fs.existsSync(file)) return null;
  const raw = fs.readFileSync(file, "utf8");
  const s = JSON.parse(raw);
  if (!s || typeof s !== "object" || !s.lists || !Array.isArray(s.lists.lists)) return null;
  s.lists.lists = reorderArray(s.lists.lists, order);
  try { fs.copyFileSync(file, `${file}.bak`); } catch (e) { /* ignore */ }
  const tmp = `${file}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(s, null, 2) + "\n");
  fs.renameSync(tmp, file);
  return s.lists.lists.map((l) => l.name);
}

const VALID_COLORS = new Set(["pink", "green", "blue", "orange", "yellow", "emerald", "purple", "red", "teal", "indigo", "tan", "gray"]);
function cleanListColor(c) {
  const s = String(c == null ? "" : c).trim().toLowerCase();
  if (VALID_COLORS.has(s)) return s;
  if (/^#([0-9a-f]{3}|[0-9a-f]{6})$/.test(s)) return s;
  return "blue";
}

function createList({ name, color } = {}, settingsFile) {
  const cleanName = String(name || "").replace(/\s+/g, " ").trim();
  if (!cleanName) throw new Error("Please enter a list name");
  if (cleanName.length > 40) throw new Error("Keep the list name under 40 characters");
  const cleanColor = cleanListColor(color);
  const file = settingsFile || process.env.OPENSKY_SETTINGS || path.join(MM_ROOT, "config", "opensky.json");
  let s = {};
  if (fs.existsSync(file)) {
    s = JSON.parse(fs.readFileSync(file, "utf8"));
    if (!s || typeof s !== "object") s = {};
  }
  if (!s.lists || typeof s.lists !== "object") s.lists = {};
  if (!Array.isArray(s.lists.lists)) s.lists.lists = [];
  if (s.lists.lists.some((l) => l && String(l.name || "").trim().toLowerCase() === cleanName.toLowerCase())) {
    throw new Error("A list with that name already exists");
  }
  const entry = { name: cleanName, color: cleanColor };
  s.lists.lists.push(entry);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  try { if (fs.existsSync(file)) fs.copyFileSync(file, `${file}.bak`); } catch (e) { /* ignore */ }
  const tmp = `${file}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(s, null, 2) + "\n");
  fs.renameSync(tmp, file);
  return entry;
}

/* ---------------- public ---------------- */
const PROVIDERS = { local, todoist: todo, homeassistant };

module.exports = {
  FILE,
  PROVIDERS: Object.keys(PROVIDERS),
  reorderArray,
  saveListOrder,
  createList,
  provider(list) {
    const p = PROVIDERS[(list && list.provider) || "local"];
    if (!p) throw new Error(`Unknown list provider "${list.provider}"`);
    return p;
  }
};
