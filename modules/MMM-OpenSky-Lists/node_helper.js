/* MMM-OpenSky-Lists node helper — reads and changes the lists through lib/lists.js (providers + tokens stay here).
 *   OS_LISTS_INIT                            → starts refreshing the lists in the server's own settings (not a browser's);
 *                                              answers OS_LISTS {lists: [{id, title, color, items, error?}]}
 *   OS_LISTS_REFRESH                         → fetch again now (throttled)
 *   OS_LIST_OP {id, op: add|check|edit|remove, listId, item?, text?} → OS_LIST_RESULT {id, ok, error} (to that screen), then OS_LISTS (all)
 */
const NodeHelper = require("node_helper");
const path = require("path");
const lists = require(path.join(global.root_path, "modules", "opensky-lib", "lists.js"));
const { withScreens } = require(path.join(global.root_path, "modules", "opensky-lib", "screens.js"));
const servedConfig = require(path.join(global.root_path, "modules", "opensky-lib", "served-config.js"));
const { moduleConfig } = servedConfig;

module.exports = NodeHelper.create(withScreens({
  start() {
    this.lists = [];
    this.last = new Map();       // list name → last good items (shown while a provider is unreachable)
    this.upcoming = new Map();   // list name → future-dated items (on-device lists)
    this.errors = new Map();
  },

  socketNotificationReceived(n, p, screen) {
    if (n === "OS_LISTS_INIT") {
      const c = moduleConfig("MMM-OpenSky-Lists");
      this.lists = Array.isArray(c.lists) ? c.lists : [];
      clearInterval(this.timer);
      const minutes = Math.max(1, Number(c.refreshMinutes) || 2);
      this.timer = setInterval(() => this.refresh(), minutes * 60 * 1000);
      if (this.last.size) this.broadcast();   // another screen (or a reload): show what we have at once
      this.refresh();
    } else if (n === "OS_LISTS_REFRESH") {
      if (Date.now() - (this.lastRefresh || 0) > 3000) this.refresh();
    } else if (n === "OS_LISTS_REORDER" && p && p.id && Array.isArray(p.order)) {
      try {
        this.lists = lists.reorderArray(this.lists, p.order);
        lists.saveListOrder(this.lists.map((l) => l.name));
        servedConfig.reset();
        this.reply(screen, "OS_LIST_RESULT", { id: p.id, ok: true });
        this.broadcast();
      } catch (e) {
        console.error(`[OpenSky] couldn't reorder lists: ${e.message}`);
        this.reply(screen, "OS_LIST_RESULT", { id: p.id, ok: false, error: e.message });
      }
    } else if (n === "OS_LISTS_CREATE" && p && p.id) {
      try {
        const created = lists.createList({ name: p.name, color: p.color });
        this.lists.push({ name: created.name, color: created.color, provider: "local" });
        this.last.set(created.name, []);
        this.upcoming.set(created.name, []);
        servedConfig.reset();
        this.reply(screen, "OS_LIST_RESULT", { id: p.id, ok: true });
        this.broadcast();
      } catch (e) {
        console.error(`[OpenSky] couldn't create list: ${e.message}`);
        this.reply(screen, "OS_LIST_RESULT", { id: p.id, ok: false, error: e.message });
      }
    } else if (n === "OS_LIST_OP" && p && p.id) {
      this.operate(p).then(
        () => this.reply(screen, "OS_LIST_RESULT", { id: p.id, ok: true }),
        (e) => {
          // also in the log (opensky logs), for when someone asks for help after the popup is gone (no item text, no tokens)
          console.error(`[OpenSky] list "${p.listId}": couldn't ${p.op === "check" ? "check off" : p.op} an item: ${e.message}`);
          this.reply(screen, "OS_LIST_RESULT", { id: p.id, ok: false, error: e.message });
        }
      ).finally(() => this.refresh(true));
    }
  },

  async operate({ op, listId, item, text, showOn, repeat }) {
    const list = this.lists.find((l) => l.name === listId);
    if (!list) throw new Error("That list isn't on this screen any more");
    const provider = lists.provider(list);
    const opts = (showOn !== undefined || repeat !== undefined) ? { showOn, repeat } : undefined;
    if (op === "add") return provider.add(list, text, opts);
    if (!item || !item.id) throw new Error("Which item?");
    if (op === "check") return provider.check(list, item);
    if (op === "edit") return provider.edit(list, item, text, opts);
    if (op === "remove") return provider.remove(list, item);
    throw new Error("Unknown change");
  },

  async refresh(force) {
    if (this.running && !force) return;
    this.running = true;
    this.lastRefresh = Date.now();
    await Promise.all(this.lists.map(async (list) => {
      try {
        const provider = lists.provider(list);
        this.last.set(list.name, await provider.items(list));
        if (typeof provider.upcoming === "function") this.upcoming.set(list.name, await provider.upcoming(list));
        else this.upcoming.delete(list.name);
        this.errors.delete(list.name);
      } catch (e) {
        if (!this.errors.has(list.name)) console.error(`[OpenSky] list "${list.name}": ${e.message}`);
        this.errors.set(list.name, e.message);
      }
    }));
    this.running = false;
    this.broadcast();
  },

  broadcast() {
    this.sendSocketNotification("OS_LISTS", {
      lists: this.lists.map((l) => ({
        id: l.name, title: l.name, color: l.color || null, provider: l.provider || "local",
        items: this.last.get(l.name) || [],
        upcoming: this.upcoming.get(l.name) || [],
        loaded: this.last.has(l.name) || this.errors.has(l.name),
        error: this.last.has(l.name) ? null : (this.errors.get(l.name) || null)
      }))
    });
  }
}));
