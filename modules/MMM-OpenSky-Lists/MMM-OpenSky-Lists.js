/* MMM-OpenSky-Lists
 * The family's lists (groceries, to-dos…) from any provider — on-device (default, no account) or Todoist.
 * Broadcasts OPENSKY_LISTS { source: "opensky", lists } for the Home page's lists card, and answers its taps:
 *   OPENSKY_LIST_ADD {source, listId}           → "Add to …" popup
 *   OPENSKY_LIST_ADD_ITEMS {source, listId, items, from} → adds each item not already on the list (any case), then
 *     OPENSKY_LIST_ITEMS_ADDED {list, added, skipped, error, from}   (e.g. a meal's ingredients from the Meals page)
 *   OPENSKY_LIST_CHECK {source, listId, item}   → shown as done at once, with Undo; the provider is told after a few seconds
 *   OPENSKY_LIST_EDIT {source, listId, item}    → edit popup (Save / Done / Delete)
 *   OPENSKY_LISTS_REFRESH                       → fetch again (e.g. the Home page came back on screen)
 * Every change goes through the node helper (the page never sees a token). No visible DOM of its own; popups live on <body>.
 */
Module.register("MMM-OpenSky-Lists", {
  defaults: {
    lists: [],            // [{ name, color, provider, project? }] — built by config.js from opensky.json (no tokens)
    refreshMinutes: 2,
    undoSeconds: 5
  },

  SOURCE: "opensky",

  getStyles() { return ["modules/opensky-lib/client/picker.css", "MMM-OpenSky-Lists.css"]; },
  getScripts() { return ["modules/opensky-lib/client/opensky-client.js", "modules/opensky-lib/client/picker.js"]; },

  start() {
    this.lists = [];
    this.pending = null;        // check-off waiting for Undo: { listId, item, timer }
    this.committing = new Set(); // item ids sent to the provider, hidden until the next update
    this.calls = new Map();     // request id → resolve
    this.seq = 0;
    this.filter = [];           // profile names picked in the top bar; empty = every list
    this.sendSocketNotification("OS_LISTS_INIT", { lists: this.config.lists, refreshMinutes: this.config.refreshMinutes });
  },

  getDom() { return document.createElement("div"); },

  notificationReceived(n, p) {
    if (n === "OPENSKY_PROFILE_FILTER") { this.filter = Array.isArray(p && p.selected) ? p.selected : []; this.broadcast(); return; }
    if (n === "OPENSKY_IDLE_RESET" || n === "PAGE_CHANGED") { if (this.popup && !this.busy) this.closePopup(); return; }
    if (n === "OPENSKY_LISTS_REFRESH") { this.sendSocketNotification("OS_LISTS_REFRESH"); return; }
    if (!p || p.source !== this.SOURCE) return;   // another list provider's lists
    if (n === "OPENSKY_LISTS_REORDER" && Array.isArray(p.order)) { this.reorderLists(p.order); return; }
    if (n === "OPENSKY_LIST_CREATE") { this.openCreateList(); return; }
    const list = this.lists.find((l) => l.id === p.listId);
    if (!list) return;
    if (n === "OPENSKY_LIST_ADD") this.openAdd(list);
    else if (n === "OPENSKY_LIST_ADD_ITEMS" && Array.isArray(p.items)) this.addItems(list, p.items, p.from);
    else if (n === "OPENSKY_LIST_CHECK" && p.item) this.checkOff(list, p.item);
    else if (n === "OPENSKY_LIST_EDIT" && p.item) this.openEdit(list, p.item);
  },

  socketNotificationReceived(n, p) {
    if (n === "OS_LISTS" && p && Array.isArray(p.lists)) {
      this.lists = p.lists;
      const present = new Set(this.lists.flatMap((l) => (l.items || []).map((it) => it.id)));
      this.committing.forEach((id) => { if (!present.has(id)) this.committing.delete(id); });   // gone for good
      this.broadcast();
    } else if (n === "OS_LIST_RESULT" && p && this.calls.has(p.id)) {
      this.calls.get(p.id)(p);
      this.calls.delete(p.id);
    }
  },

  // The lists as Home shows them: an item waiting for Undo is marked done, one being checked off is hidden
  broadcast() {
    const pend = this.pending;
    const linked = new Map(this.config.lists.map((l) => [l.name, l.profiles || []]));   // a list linked to nobody shows only when nothing is picked
    const lists = this.lists.filter((l) => !this.filter.length || (linked.get(l.id) || []).some((n) => this.filter.includes(n))).map((l) => ({
      ...l,
      items: (l.items || []).filter((it) => !this.committing.has(it.id))
        .map((it) => (pend && pend.listId === l.id && pend.item.id === it.id ? { ...it, done: true } : it))
    }));
    this.sendNotification("OPENSKY_LISTS", { source: this.SOURCE, lists });
  },

  call(op, listId, extra) {
    const id = `l${++this.seq}`;
    return new Promise((resolve) => {
      this.calls.set(id, resolve);
      this.sendSocketNotification("OS_LIST_OP", { id, op, listId, ...extra });
      setTimeout(() => { if (this.calls.has(id)) { this.calls.delete(id); resolve({ ok: false, error: "No answer from the lists service — try again" }); } }, 30000);
    });
  },

  async reorderLists(order) {
    const id = `l${++this.seq}`;
    const r = await new Promise((resolve) => {
      this.calls.set(id, resolve);
      this.sendSocketNotification("OS_LISTS_REORDER", { id, order });
      setTimeout(() => { if (this.calls.has(id)) { this.calls.delete(id); resolve({ ok: false, error: "No answer from the lists service — try again" }); } }, 30000);
    });
    if (!r.ok) window.OpenSkyToast(`Couldn't reorder the lists. ${r.error || ""}`.trim(), "error");
  },

  /* ---------------- check off with Undo ---------------- */
  // Shown as done right away; the provider is told after undoSeconds, so Undo just cancels.
  // Checking a second item commits the first.
  checkOff(list, item) {
    if (this.pending && this.pending.item.id === item.id) return;
    this.commitPending();
    this.pending = { listId: list.id, item, timer: setTimeout(() => this.commitPending(), this.config.undoSeconds * 1000) };
    this.broadcast();
    this.showUndo(item.text);
  },

  async commitPending() {
    const p = this.pending;
    if (!p) return;
    clearTimeout(p.timer);
    this.pending = null;
    this.hideUndo();
    this.committing.add(p.item.id);
    this.broadcast();
    const r = await this.call("check", p.listId, { item: p.item });
    if (!r.ok) {
      this.committing.delete(p.item.id);
      this.broadcast();
      window.OpenSkyToast(`Couldn't check off “${p.item.text}”. ${r.error || ""}`.trim(), "error");
    }
  },

  undo() {
    if (!this.pending) return;
    clearTimeout(this.pending.timer);
    this.pending = null;
    this.hideUndo();
    this.broadcast();
  },

  showUndo(text) {
    if (!this.undoBar) {
      const bar = document.createElement("div");
      bar.className = "osl-undo";
      bar.innerHTML = `<span class="osl-undo-text"></span><button class="osl-undo-btn">Undo</button>`;
      bar.querySelector(".osl-undo-btn").onclick = () => this.undo();
      document.body.appendChild(bar);
      this.undoBar = bar;
    }
    this.undoBar.querySelector(".osl-undo-text").textContent = `Checked off “${text}”`;
    this.undoBar.classList.add("show");
  },

  hideUndo() { if (this.undoBar) this.undoBar.classList.remove("show"); },

  /* ---------------- popups ---------------- */
  async addItems(list, items, from) {
    const have = new Set((list.items || []).map((it) => String(it.text).trim().toLowerCase()));
    const todo = [...new Set(items.map((t) => String(t || "").replace(/\s+/g, " ").trim()).filter(Boolean))].slice(0, 40);
    let added = 0, skipped = 0, error = null;
    for (const text of todo) {
      if (have.has(text.toLowerCase())) { skipped++; continue; }
      const r = await this.call("add", list.id, { text });
      if (!r.ok) { error = r.error || "Couldn't add to the list"; break; }
      have.add(text.toLowerCase()); added++;
    }
    this.sendNotification("OPENSKY_LIST_ITEMS_ADDED", { list: list.title, added, skipped, error, from });
  },

  async createList(name, color) {
    const id = `l${++this.seq}`;
    return new Promise((resolve) => {
      this.calls.set(id, resolve);
      this.sendSocketNotification("OS_LISTS_CREATE", { id, name, color });
      setTimeout(() => { if (this.calls.has(id)) { this.calls.delete(id); resolve({ ok: false, error: "No answer from the lists service — try again" }); } }, 30000);
    });
  },

  openCreateList() {
    this.closePopup();
    const EC = window.OpenSkyEventColors;
    const palette = (EC && EC.PALETTE) || { blue: ["#b9ddff", "#2e8bd6"] };
    const names = Object.keys(palette);
    let color = names[this.lists.length % names.length] || "blue";

    const overlay = document.createElement("div");
    overlay.className = "osl-overlay";
    overlay.innerHTML = `
      <div class="osl-modal" role="dialog">
        <div class="osl-head"><span class="osl-title">New list</span><button class="osl-x" aria-label="Close">×</button></div>
        <input type="text" class="osl-input" maxlength="40" autocomplete="off" placeholder="e.g. Groceries" />
        <div class="osl-color-section">
          <div class="osl-label">Color</div>
          <div class="osl-colors"></div>
        </div>
        <div class="osl-error" hidden></div>
        <div class="osl-actions">
          <button type="button" class="osl-btn osl-cancel">Cancel</button>
          <button type="button" class="osl-btn osl-primary">Create</button>
        </div>
      </div>`;
    const setAccent = (c) => {
      if (palette[c]) overlay.style.setProperty("--osl-accent", palette[c][1]);
    };
    setAccent(color);
    const colorsBox = overlay.querySelector(".osl-colors");
    names.forEach((c) => {
      const chip = document.createElement("button");
      chip.type = "button";
      chip.className = "osl-color-chip" + (c === color ? " is-on" : "");
      chip.style.setProperty("--c", palette[c][1]);
      chip.setAttribute("aria-label", c);
      chip.onclick = () => {
        color = c;
        colorsBox.querySelectorAll(".osl-color-chip").forEach((x) => x.classList.toggle("is-on", x === chip));
        setAccent(c);
      };
      colorsBox.appendChild(chip);
    });

    const input = overlay.querySelector(".osl-input");
    const err = overlay.querySelector(".osl-error");
    const cancelBtn = overlay.querySelector(".osl-cancel");
    const createBtn = overlay.querySelector(".osl-primary");
    const submit = async () => {
      if (this.busy) return;
      const name = input.value.replace(/\s+/g, " ").trim();
      if (!name) { err.textContent = "Please enter a list name"; err.hidden = false; input.focus(); return; }
      this.busy = true;
      createBtn.textContent = "Creating…";
      cancelBtn.disabled = true;
      createBtn.disabled = true;
      const r = await this.createList(name, color);
      this.busy = false;
      if (r.ok) { this.closePopup(); return; }
      createBtn.textContent = "Create";
      cancelBtn.disabled = false;
      createBtn.disabled = false;
      err.textContent = r.error || "Something went wrong";
      err.hidden = false;
    };
    createBtn.onclick = submit;
    cancelBtn.onclick = () => { if (!this.busy) this.closePopup(); };
    overlay.querySelector(".osl-x").onclick = () => { if (!this.busy) this.closePopup(); };
    input.addEventListener("keydown", (e) => {
      if (e.key === "Enter") submit();
      if (e.key === "Escape" && !this.busy) this.closePopup();
    });
    let pressedOutside = false;
    overlay.addEventListener("pointerdown", (e) => { pressedOutside = e.target === overlay; });
    overlay.addEventListener("click", (e) => { if (e.target === overlay && pressedOutside && !this.busy) this.closePopup(); });
    document.body.appendChild(overlay);
    this.popup = overlay;
    setTimeout(() => input.focus(), 50);
  },

  openAdd(list) {
    this.openPopup({
      title: `Add to ${list.title}`, value: "", placeholder: "Type an item…", list,
      canDetails: !list.provider || list.provider === "local",
      buttons: [{ cls: "osl-cancel", label: "Cancel" }, { cls: "osl-primary", label: "Add", busy: "Adding…", main: true,
        run: (text, details) => this.call("add", list.id, { text, ...details }) }]
    });
  },

  openEdit(list, item) {
    if (this.pending && this.pending.item.id === item.id) return;
    const isUpcoming = Boolean(item.upcoming);
    const sameRepeat = (a, b) => (!a && !b) || (a && b && a.every === b.every && (a.interval || 1) === (b.interval || 1));
    const buttons = [
      { cls: "osl-danger", label: "Delete", busy: "Deleting…", run: () => this.call("remove", list.id, { item }) }
    ];
    if (!isUpcoming) buttons.push({ cls: "osl-done", label: "Done ✓", run: () => { this.closePopup(); this.checkOff(list, item); return null; } });
    buttons.push(
      { cls: "osl-cancel", label: "Cancel" },
      { cls: "osl-primary", label: "Save", busy: "Saving…", main: true,
        run: (text, details) => {
          const nextShowOn = details.showOn || null;
          const prevShowOn = item.showOn || null;
          const nextRepeat = details.repeat || null;
          const prevRepeat = item.repeat || null;
          if (text === item.text && nextShowOn === prevShowOn && sameRepeat(nextRepeat, prevRepeat)) return null;
          return this.call("edit", list.id, { item, text, showOn: nextShowOn, repeat: nextRepeat });
        } }
    );
    this.openPopup({
      title: list.title, value: item.text, placeholder: "Item", list,
      canDetails: !list.provider || list.provider === "local",
      initialDetails: { showOn: item.showOn || "", repeat: item.repeat || null },
      buttons
    });
  },

  openPopup({ title, value, placeholder, list, buttons, canDetails = false, initialDetails = null }) {
    this.closePopup();
    const overlay = document.createElement("div");
    overlay.className = "osl-overlay";
    overlay.innerHTML = `
      <div class="osl-modal" role="dialog">
        <div class="osl-head"><span class="osl-title"></span><button class="osl-x" aria-label="Close">×</button></div>
        <input type="text" class="osl-input" maxlength="500" autocomplete="off" />
        <div class="osl-details-wrap" hidden>
          <button type="button" class="osl-details-toggle" aria-expanded="false"><span>Details</span><svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.4" stroke-linecap="round" stroke-linejoin="round"><path d="m6 9 6 6 6-6"/></svg></button>
          <div class="osl-details" hidden>
            <div class="osl-row">
              <label class="osl-label">Appear on</label>
              <div class="osl-date-row">
                <input type="date" class="osl-date" />
                <button type="button" class="osl-clear" hidden>Clear</button>
              </div>
            </div>
            <div class="osl-row">
              <label class="osl-label">Repeat</label>
              <select class="osl-repeat">
                <option value="none">Does not repeat</option>
                <option value="day">Daily</option>
                <option value="week">Weekly</option>
                <option value="week:2">Biweekly</option>
                <option value="month">Monthly</option>
                <option value="month:3">Every 3 months</option>
                <option value="month:6">Every 6 months</option>
                <option value="year">Yearly</option>
              </select>
            </div>
            <div class="osl-row osl-interval-row" hidden>
              <label class="osl-label">Every</label>
              <div class="osl-stepper">
                <button type="button" class="osl-step osl-minus" aria-label="Fewer">−</button>
                <span class="osl-step-val">1</span>
                <button type="button" class="osl-step osl-plus" aria-label="More">+</button>
              </div>
            </div>
          </div>
        </div>
        <div class="osl-error" hidden></div>
        <div class="osl-actions"></div>
      </div>`;
    overlay.querySelector(".osl-title").textContent = title;
    const EC = window.OpenSkyEventColors, c = EC && EC.colorOf(list.color);   // a palette name or a color code
    if (c) overlay.style.setProperty("--osl-accent", EC.pair(c)[1]);
    const input = overlay.querySelector(".osl-input");
    input.value = value;
    input.placeholder = placeholder;
    const err = overlay.querySelector(".osl-error");
    const actions = overlay.querySelector(".osl-actions");

    // optional Details panel (future start date + recurring schedule) for on-device lists
    let interval = (initialDetails && initialDetails.repeat && initialDetails.repeat.interval) || 1;
    const dateInput = overlay.querySelector(".osl-date");
    const clearBtn = overlay.querySelector(".osl-clear");
    const repeatSel = overlay.querySelector(".osl-repeat");
    const intervalRow = overlay.querySelector(".osl-interval-row");
    const stepVal = overlay.querySelector(".osl-step-val");
    const minusBtn = overlay.querySelector(".osl-minus");
    const plusBtn = overlay.querySelector(".osl-plus");
    if (canDetails) {
      const wrap = overlay.querySelector(".osl-details-wrap");
      const toggle = overlay.querySelector(".osl-details-toggle");
      const panel = overlay.querySelector(".osl-details");
      wrap.hidden = false;
      const syncInterval = () => {
        const on = repeatSel.value !== "none" && !repeatSel.value.includes(":");
        intervalRow.hidden = !on;
        stepVal.textContent = String(interval);
        minusBtn.disabled = interval <= 1;
        plusBtn.disabled = interval >= 99;
      };
      const syncClear = () => { clearBtn.hidden = !dateInput.value; };
      if (initialDetails && initialDetails.showOn) dateInput.value = initialDetails.showOn;
      if (initialDetails && initialDetails.repeat && initialDetails.repeat.every) {
        const r = initialDetails.repeat;
        if (r.every === "week" && r.interval === 2) repeatSel.value = "week:2";
        else if (r.every === "month" && (r.interval === 3 || r.interval === 6)) repeatSel.value = `month:${r.interval}`;
        else repeatSel.value = r.every;
      }
      syncInterval();
      syncClear();
      dateInput.addEventListener("change", syncClear);
      clearBtn.onclick = () => { dateInput.value = ""; dateInput.dispatchEvent(new Event("change")); syncClear(); };
      repeatSel.addEventListener("change", syncInterval);
      minusBtn.onclick = () => { if (interval > 1) { interval--; syncInterval(); } };
      plusBtn.onclick = () => { if (interval < 99) { interval++; syncInterval(); } };
      const setOpen = (open) => {
        panel.hidden = !open;
        toggle.classList.toggle("is-open", open);
        toggle.setAttribute("aria-expanded", String(open));
      };
      toggle.onclick = () => setOpen(panel.hidden);
      if (initialDetails && (initialDetails.showOn || initialDetails.repeat)) setOpen(true);
    }

    const readDetails = () => {
      if (!canDetails) return {};
      const showOn = dateInput.value || null;
      const v = repeatSel.value;
      const repeat = v === "none" ? null : v.includes(":") ? { every: v.split(":")[0], interval: Number(v.split(":")[1]) } : { every: v, interval };
      return { showOn, repeat };
    };

    let main = null;
    buttons.forEach((b) => {
      const el = document.createElement("button");
      el.className = `osl-btn ${b.cls}`;
      el.textContent = b.label;
      el.onclick = async () => {
        if (this.busy) return;
        if (!b.run) { this.closePopup(); return; }
        const text = input.value.replace(/\s+/g, " ").trim();
        if (b.main && !text) { err.textContent = "Please type something first"; err.hidden = false; input.focus(); return; }
        const pending = b.run(text, readDetails());
        if (!pending) { this.closePopup(); return; }
        this.busy = true;
        el.textContent = b.busy || "…";
        actions.querySelectorAll("button").forEach((x) => { x.disabled = true; });
        const r = await pending;
        this.busy = false;
        if (r.ok) { this.closePopup(); return; }
        el.textContent = b.label;
        actions.querySelectorAll("button").forEach((x) => { x.disabled = false; });
        err.textContent = r.error || "Something went wrong";
        err.hidden = false;
      };
      if (b.main) main = el;
      actions.appendChild(el);
    });
    input.addEventListener("keydown", (e) => {
      if (e.key === "Enter" && main) main.click();
      if (e.key === "Escape" && !this.busy) this.closePopup();
    });
    overlay.querySelector(".osl-x").onclick = () => { if (!this.busy) this.closePopup(); };
    // a tap outside closes it — only when the press started outside too (else a finger lifted off a button that moved
    // away under it closed the popup and lost the item)
    let pressedOutside = false;
    overlay.addEventListener("pointerdown", (e) => { pressedOutside = e.target === overlay; });
    overlay.addEventListener("click", (e) => { if (e.target === overlay && pressedOutside && !this.busy) this.closePopup(); });
    document.body.appendChild(overlay);
    if (canDetails && window.OpenSkyPicker) window.OpenSkyPicker.enhance(overlay);
    this.popup = overlay;
    setTimeout(() => input.focus(), 50);   // (the on-screen keyboard follows the focus)
  },

  closePopup() {
    if (window.OpenSkyPicker) window.OpenSkyPicker.closeAll();
    if (!this.popup) return;
    this.popup.remove();
    this.popup = null;
    this.busy = false;
  }
});
