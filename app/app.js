"use strict";

/* =========================================================
   Shopping List – shared lists per store, weekly budget
   Data lives in the Google Sheet; this phone keeps a copy so the
   app opens instantly and keeps working with a weak signal.
   ========================================================= */

/* ---------- helpers ---------- */
const $ = (s) => document.querySelector(s);
const LS = {
  get(k, d) { try { const v = localStorage.getItem(k); return v === null ? d : JSON.parse(v); } catch (e) { return d; } },
  set(k, v) { try { localStorage.setItem(k, JSON.stringify(v)); } catch (e) {} },
  del(k) { try { localStorage.removeItem(k); } catch (e) {} }
};
const eur = new Intl.NumberFormat("it-IT", { style: "currency", currency: "EUR" });
const money = (n) => eur.format(Number(n) || 0);
function parseNum(v) {
  if (v === null || v === undefined) return NaN;
  const s = String(v).trim().replace(/\s|€/g, "").replace(",", ".");
  if (s === "") return NaN;
  return Number(s);
}
const round2 = (n) => Math.round(n * 100) / 100;
const uid = (p) => p + Date.now().toString(36) + Math.random().toString(36).slice(2, 7);
function ymd(d) {
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`;
}
function weekRange(d = new Date()) {
  const day = d.getDay(); // 0 Sun
  const offset = day === 0 ? -6 : 1 - day;
  const start = new Date(d.getFullYear(), d.getMonth(), d.getDate() + offset);
  const end = new Date(start.getFullYear(), start.getMonth(), start.getDate() + 6);
  return { start: ymd(start), end: ymd(end) };
}
function shortDate(s) {
  const [y, m, d] = String(s).split("-").map(Number);
  if (!y) return s;
  return new Date(y, m - 1, d).toLocaleDateString("en-GB", { day: "numeric", month: "short" });
}
function longDate(s) {
  const [y, m, d] = String(s).split("-").map(Number);
  if (!y) return s;
  return new Date(y, m - 1, d).toLocaleDateString("en-GB", { weekday: "long", day: "numeric", month: "long" });
}
let toastTimer;
function toast(msg) {
  const t = $("#toast");
  t.textContent = msg;
  t.classList.remove("hidden");
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => t.classList.add("hidden"), 2800);
}
const plural = (n, one, many) => `${n} ${n === 1 ? one : many}`;

/* ---------- categories ---------- */
const DEFAULT_CATS = ["Bakery", "Dairy & eggs", "Drinks", "Frozen", "Fruit & veg", "Household", "Meat & fish", "Pantry", "Personal care", "Snacks"];
const catOf = (x) => (x && x.category ? String(x.category).trim() : "") || "Other";
function groupByCat(arr) {
  const m = new Map();
  for (const x of arr) { const c = catOf(x); if (!m.has(c)) m.set(c, []); m.get(c).push(x); }
  return [...m.entries()].sort((a, b) => (a[0] === "Other") - (b[0] === "Other") || a[0].localeCompare(b[0]));
}
function catHeader(name, count) {
  const li = document.createElement("li");
  li.className = "cat-head";
  li.textContent = name + " ";
  if (count !== undefined) { const c = document.createElement("span"); c.className = "cnt"; c.textContent = `(${count})`; li.appendChild(c); }
  return li;
}

/* ---------- stores ---------- */
const STORE_COLORS = {
  lidl: ["#0050aa", "#fff000"], kaufland: ["#e10915", "#ffffff"], amazon: ["#232f3e", "#ff9900"],
  aldi: ["#00205b", "#f5a623"], rewe: ["#cc071e", "#ffffff"], edeka: ["#fde500", "#1a4b9b"]
};
function storePill(el, store) {
  const c = STORE_COLORS[String(store).toLowerCase()] || ["#6a756e", "#ffffff"];
  el.textContent = store || "Other";
  el.style.background = c[0];
  el.style.color = c[1];
}

/* ---------- state ---------- */
let cfg = LS.get("cfg", null);                                   // {api, key, name}
let data = LS.get("data", { items: [], log: [], lists: [], budget: 125 });
if (!Array.isArray(data.lists)) data.lists = [];
let queue = LS.get("queue", []);                                 // list changes not yet saved to the Sheet
let activeId = LS.get("activeList", null);                       // list currently open on this phone
let picked = null;
let editing = null;
let addAfterSave = false;
let hlIndex = -1;
let cartOpen = true;
let flushing = false;
let retryTimer = null;

const itemById = () => new Map((data.items || []).map((i) => [String(i.id), i]));
const activeList = () => (data.lists || []).find((l) => l.id === activeId) || null;

/* ---------- list rules (same as the Apps Script, so both phones agree) ---------- */
function applyOp(list, op) {
  const find = (id) => list.items.find((x) => String(x.id) === String(id));
  if (op.type === "add" && op.item) {
    const ex = find(op.item.id);
    const q = Math.max(1, parseInt(op.qty, 10) || 1);
    if (ex) { ex.qty += q; ex.bought = false; }
    else list.items.push({ id: String(op.item.id), name: op.item.name, price: Number(op.item.price) || 0,
      weight: op.item.weight ?? null, category: op.item.category || "", qty: q, bought: false });
  } else if (op.type === "qty") {
    const ex = find(op.itemId); if (ex) ex.qty = Math.max(1, parseInt(op.qty, 10) || 1);
  } else if (op.type === "bought") {
    const ex = find(op.itemId); if (ex) ex.bought = !!op.bought;
  } else if (op.type === "remove") {
    list.items = list.items.filter((x) => String(x.id) !== String(op.itemId));
  }
}
// Items in a list, with today's price/category from the Items tab
function pricedItems(list) {
  const byId = itemById();
  return (list.items || []).map((x) => {
    const it = byId.get(String(x.id));
    return it ? { ...x, name: it.name, price: Number(it.price) || 0, weight: it.weight, category: it.category || "", missing: false }
              : { ...x, price: Number(x.price) || 0, missing: true };
  });
}
const listTotal = (list) => round2(pricedItems(list).reduce((s, x) => s + x.price * x.qty, 0));

/* ---------- talking to the Sheet ---------- */
class Offline extends Error {}
async function call(action, payload = {}) {
  if (!cfg) throw new Error("Not connected");
  let res, out;
  try {
    res = await fetch(cfg.api, {
      method: "POST",
      headers: { "Content-Type": "text/plain;charset=utf-8" },
      body: JSON.stringify({ key: cfg.key, action, ...payload }),
      redirect: "follow"
    });
    out = await res.json();
  } catch (e) {
    throw new Offline("No connection to the Google Sheet right now.");
  }
  if (!out.ok) throw new Error(out.error || "Request failed");
  return out;
}
function setSync(state) {
  const el = $("#sync");
  const pending = queue.length;
  el.className = "sync" + (state === "busy" ? " busy" : state === "off" || pending ? " off" : "");
  el.title = state === "busy" ? "Syncing…" : pending ? `${plural(pending, "change", "changes")} waiting for signal` : state === "off" ? "Offline" : "Synced";
}
// Server data, with this phone's not-yet-saved changes on top
function takeServerData(d) {
  data = d;
  if (!Array.isArray(data.lists)) data.lists = [];
  for (const e of queue) replay(e);
  LS.set("data", data);
}
function replay(e) {
  if (e.action === "createList") {
    if (!data.lists.some((l) => l.id === e.payload.list.id)) data.lists.push(JSON.parse(JSON.stringify(e.payload.list)));
  } else if (e.action === "deleteList") {
    data.lists = data.lists.filter((l) => l.id !== e.payload.id);
  } else if (e.action === "listOps") {
    const l = data.lists.find((x) => x.id === e.payload.listId);
    if (l) e.payload.ops.forEach((op) => applyOp(l, op));
  }
}
function saveQueue() { LS.set("queue", queue.map(({ inflight, ...rest }) => rest)); }
// Change a list right away on screen, then save it to the Sheet in the background
function enqueue(action, payload) {
  const last = queue[queue.length - 1];
  if (action === "listOps" && last && last.action === "listOps" && !last.inflight && last.payload.listId === payload.listId) {
    last.payload.ops.push(...payload.ops);
  } else {
    queue.push({ action, payload });
  }
  replay({ action, payload });
  LS.set("data", data);
  saveQueue();
  flush();
}
async function flush() {
  if (flushing || !queue.length || !cfg) { setSync(); return; }
  flushing = true;
  setSync("busy");
  clearTimeout(retryTimer);
  while (queue.length) {
    const e = queue[0];
    e.inflight = true;
    try {
      const out = await call(e.action, e.payload);
      queue.shift();
      saveQueue();
      takeServerData(out.data);
      if (e.action === "listOps" && out.result && out.result.missing && activeId === e.payload.listId) {
        toast("This list was closed or deleted on the other phone");
      }
    } catch (err) {
      e.inflight = false;
      if (err instanceof Offline) {
        retryTimer = setTimeout(flush, 15000);   // try again when the signal is back
        break;
      }
      queue.shift(); saveQueue();                // the Sheet refused this change: drop it and reload
      toast(err.message);
      try { takeServerData((await call("getAll")).data); } catch (e2) {}
    }
  }
  flushing = false;
  setSync(queue.length ? "off" : "ok");
  renderAll();
}
async function flushAll() {
  while (flushing) await new Promise((r) => setTimeout(r, 150));
  await flush();
  if (queue.length) throw new Offline("No connection right now. Your list is saved on this phone; try again when you have signal.");
}
// For actions that need the Sheet straight away (items, confirming, budget)
async function api(action, payload = {}) {
  await flushAll();
  setSync("busy");
  try {
    const out = await call(action, payload);
    takeServerData(out.data);
    setSync("ok");
    return out;
  } catch (e) {
    setSync("off");
    throw e;
  }
}
async function refresh(silent) {
  try {
    if (queue.length) await flush();
    if (!queue.length) { takeServerData((await call("getAll")).data); setSync("ok"); }
    renderAll();
    if (!silent) toast("Up to date");
  } catch (e) {
    setSync("off");
    if (!silent) toast(e.message);
  }
}

/* ---------- setup ---------- */
function readInviteFromUrl() {
  const p = new URLSearchParams(location.search);
  const a = p.get("api"), k = p.get("key");
  if (a && k) {
    $("#setupApi").value = a;
    $("#setupKey").value = k;
    history.replaceState(null, "", location.pathname);
  }
}
$("#setupForm").addEventListener("submit", async (e) => {
  e.preventDefault();
  const api_ = $("#setupApi").value.trim();
  const key = $("#setupKey").value.trim();
  const name = $("#setupName").value.trim();
  const err = $("#setupError");
  err.classList.add("hidden");
  if (!/^https:\/\/script\.google(usercontent)?\.com\//.test(api_)) {
    err.textContent = "That doesn't look like an Apps Script web app URL (it should start with https://script.google.com/).";
    err.classList.remove("hidden");
    return;
  }
  cfg = { api: api_, key, name };
  $("#setupBtn").disabled = true;
  $("#setupBtn").textContent = "Connecting…";
  try {
    takeServerData((await call("getAll")).data);
    LS.set("cfg", cfg);
    showApp();
  } catch (ex) {
    cfg = null;
    err.textContent = ex.message;
    err.classList.remove("hidden");
  } finally {
    $("#setupBtn").disabled = false;
    $("#setupBtn").textContent = "Connect";
  }
});
function showApp() {
  $("#setup").classList.add("hidden");
  $("#app").classList.remove("hidden");
  renderAll();
}

/* ---------- budget (only confirmed spending counts) ---------- */
const tripAmount = (t) => (t.spent === null || t.spent === undefined ? Number(t.estimated) || 0 : Number(t.spent) || 0);
function renderBudget() {
  const wk = weekRange();
  const trips = (data.log || []).filter((l) => l.weekStart === wk.start);
  const spent = round2(trips.reduce((s, t) => s + tripAmount(t), 0));
  const budget = Number(data.budget) || 125;
  const open = round2((data.lists || []).reduce((s, l) => s + listTotal(l), 0));
  const left = round2(budget - spent);

  $("#weekLabel").textContent = `${shortDate(wk.start)} – ${shortDate(wk.end)}`;
  const big = $("#remaining");
  big.textContent = money(left);
  big.classList.toggle("over", left < 0);
  big.classList.toggle("low", left >= 0 && left < budget * 0.2);
  $("#budgetVal").textContent = money(budget);
  $("#spentVal").textContent = money(spent);
  $("#openVal").textContent = money(open);

  const pctSpent = Math.min(100, Math.max(0, (spent / budget) * 100));
  const pctOpen = Math.min(100 - pctSpent, Math.max(0, (open / budget) * 100));
  $("#barSpent").style.width = pctSpent + "%";
  $("#barOpen").style.width = pctOpen + "%";
  $(".bar").classList.toggle("over", spent > budget);

  const ifAll = $("#ifAll");
  if (open > 0) {
    const after = round2(left - open);
    ifAll.textContent = after >= 0 ? `If you buy everything on the open lists: ${money(after)} left` : `The open lists are ${money(-after)} over what's left this week`;
    ifAll.classList.toggle("warn", after < 0);
    ifAll.classList.remove("hidden");
  } else ifAll.classList.add("hidden");

  const tog = $("#tripsToggle");
  const ul = $("#trips");
  if (!trips.length) {
    tog.classList.add("hidden"); ul.classList.add("hidden");
  } else {
    tog.classList.remove("hidden");
    tog.textContent = (ul.classList.contains("hidden") ? "Show" : "Hide") + ` this week's confirmed trips (${trips.length})`;
    ul.innerHTML = "";
    for (const t of trips.slice().reverse()) {
      const li = document.createElement("li");
      const l = document.createElement("span");
      l.textContent = [t.store, shortDate(t.date), t.by].filter(Boolean).join(" · ");
      const r = document.createElement("span");
      r.textContent = money(tripAmount(t));
      li.append(l, r);
      ul.appendChild(li);
    }
  }
}
$("#tripsToggle").addEventListener("click", () => { $("#trips").classList.toggle("hidden"); renderBudget(); });

/* ---------- open lists overview ---------- */
function renderLists() {
  const ul = $("#openLists");
  ul.innerHTML = "";
  const lists = (data.lists || []).slice().sort((a, b) => String(b.created).localeCompare(String(a.created)));
  $("#listsEmpty").classList.toggle("hidden", lists.length > 0);
  for (const l of lists) {
    const items = pricedItems(l);
    const toBuy = items.filter((x) => !x.bought).length;
    const li = document.createElement("li");
    const pill = document.createElement("span"); pill.className = "store-pill"; storePill(pill, l.store);
    const mid = document.createElement("div"); mid.className = "lc-mid";
    const a = document.createElement("span"); a.className = "lc-main";
    a.textContent = items.length ? (toBuy ? `${plural(items.length, "item", "items")} · ${toBuy} to buy` : `${plural(items.length, "item", "items")} · all in the cart`) : "Empty list";
    const b = document.createElement("span"); b.className = "lc-sub";
    b.textContent = `Started ${shortDate(l.created)}` + (l.by ? ` by ${l.by}` : "");
    mid.append(a, b);
    const tot = document.createElement("span"); tot.className = "lc-tot"; tot.textContent = money(listTotal(l));
    const chev = document.createElement("span"); chev.className = "t-chev"; chev.textContent = "›";
    li.append(pill, mid, tot, chev);
    li.addEventListener("click", () => openList(l.id));
    ul.appendChild(li);
  }
  // A list made on this phone before the update
  const old = LS.get("draft", []);
  const box = $("#oldDraft");
  if (Array.isArray(old) && old.length) {
    $("#oldDraftText").textContent = `${plural(old.length, "item", "items")}: ${old.map((d) => d.name).join(", ")}`;
    box.classList.remove("hidden");
  } else box.classList.add("hidden");
}
function openList(id) {
  activeId = id; LS.set("activeList", id);
  picked = null; $("#search").value = ""; $("#pick").classList.add("hidden"); $("#actualSpent").value = "";
  showListView();
  window.scrollTo(0, 0);
}
function showListView() {
  const l = activeList();
  const inList = !!l;
  $("#listsView").classList.toggle("hidden", inList);
  $("#listView").classList.toggle("hidden", !inList);
  if (!inList) { activeId = null; LS.del("activeList"); }
  setTitle();
  if (inList) renderList();
}
$("#backToLists").addEventListener("click", () => { activeId = null; LS.del("activeList"); showListView(); renderLists(); window.scrollTo(0, 0); });

/* ---------- new list ---------- */
let migrating = null;
function openNewList(note, migrateItems) {
  migrating = migrateItems || null;
  $("#newListForm").reset();
  $("#nlOtherWrap").classList.add("hidden");
  $("#newListError").classList.add("hidden");
  $("#newListNote").textContent = note || "";
  $("#newListNote").classList.toggle("hidden", !note);
  $("#toast").classList.add("hidden");
  $("#newListSheet").classList.remove("hidden");
}
$("#newList").addEventListener("click", () => openNewList());
$("#nlStore").addEventListener("change", () => {
  const other = $("#nlStore").value === "__other";
  $("#nlOtherWrap").classList.toggle("hidden", !other);
  if (other) $("#nlOther").focus();
});
$("#cancelNewList").addEventListener("click", () => $("#newListSheet").classList.add("hidden"));
$("#newListSheet").addEventListener("click", (e) => { if (e.target.id === "newListSheet") $("#newListSheet").classList.add("hidden"); });
$("#newListForm").addEventListener("submit", (e) => {
  e.preventDefault();
  let store = $("#nlStore").value;
  if (!store) { $("#newListError").textContent = "Choose the store first."; $("#newListError").classList.remove("hidden"); return; }
  if (store === "__other") store = $("#nlOther").value.trim() || "Other";
  const list = { id: uid("L"), store, created: ymd(new Date()), by: (cfg && cfg.name) || "", items: [] };
  if (migrating) {
    list.items = migrating.map((d) => ({ id: String(d.id), name: d.name, price: Number(d.price) || 0, weight: d.weight ?? null,
      category: d.category || "", qty: d.qty || 1, bought: !!d.bought }));
  }
  enqueue("createList", { list });
  if (migrating) { LS.del("draft"); migrating = null; }
  $("#newListSheet").classList.add("hidden");
  openList(list.id);
  renderBudget();
  setTimeout(() => $("#search").focus(), 100);
});
$("#moveOldDraft").addEventListener("click", () => openNewList("Pick the store for the list you were working on before the update.", LS.get("draft", [])));
$("#discardOldDraft").addEventListener("click", () => {
  if (!confirm("Discard the old list? It hasn't been logged.")) return;
  LS.del("draft"); renderLists();
});

/* ---------- search & pick (inside a list) ---------- */
function matches(q) {
  const s = q.trim().toLowerCase();
  if (!s) return [];
  const starts = [], contains = [];
  for (const it of data.items || []) {
    const n = it.name.toLowerCase();
    if (n.startsWith(s) || n.split(/\s+/).some((w) => w.startsWith(s))) starts.push(it);
    else if (n.includes(s)) contains.push(it);
  }
  const byName = (a, b) => a.name.localeCompare(b.name);
  return starts.sort(byName).concat(contains.sort(byName)).slice(0, 8);
}
function itemMeta(it) {
  const parts = [money(it.price)];
  if (it.weight) parts.push(`${it.weight} g`);
  return parts.join(" · ");
}
function renderSuggest() {
  const q = $("#search").value;
  const ul = $("#suggest");
  ul.innerHTML = "";
  hlIndex = -1;
  if (!q.trim()) { ul.classList.add("hidden"); return; }
  for (const it of matches(q)) {
    const li = document.createElement("li");
    li.setAttribute("role", "option");
    const n = document.createElement("span"); n.className = "s-name"; n.textContent = it.name;
    const cat = document.createElement("span"); cat.className = "s-cat"; cat.textContent = catOf(it);
    n.appendChild(cat);
    const m = document.createElement("span"); m.className = "s-meta"; m.textContent = itemMeta(it);
    li.append(n, m);
    li.addEventListener("mousedown", (e) => e.preventDefault());
    li.addEventListener("click", () => choose(it));
    ul.appendChild(li);
  }
  const exact = (data.items || []).some((it) => it.name.toLowerCase() === q.trim().toLowerCase());
  if (!exact) {
    const li = document.createElement("li");
    const n = document.createElement("span"); n.className = "s-new"; n.textContent = `+ Add “${q.trim()}” as a new item`;
    li.append(n);
    li.addEventListener("mousedown", (e) => e.preventDefault());
    li.addEventListener("click", () => { ul.classList.add("hidden"); openItem(null, q.trim(), true); });
    ul.appendChild(li);
  }
  ul.classList.remove("hidden");
}
function choose(it) {
  picked = it;
  $("#search").value = it.name;
  $("#suggest").classList.add("hidden");
  $("#pickName").textContent = it.name;
  $("#pickMeta").textContent = itemMeta(it);
  $("#pickQty").value = 1;
  $("#pick").classList.remove("hidden");
}
$("#search").addEventListener("input", () => {
  if (picked && $("#search").value !== picked.name) { picked = null; $("#pick").classList.add("hidden"); }
  renderSuggest();
});
$("#search").addEventListener("focus", renderSuggest);
$("#search").addEventListener("blur", () => setTimeout(() => {
  if (document.activeElement !== $("#search")) $("#suggest").classList.add("hidden");
}, 150));
$("#search").addEventListener("keydown", (e) => {
  const lis = [...$("#suggest").children];
  if (!lis.length) return;
  if (e.key === "ArrowDown" || e.key === "ArrowUp") {
    e.preventDefault();
    hlIndex = (hlIndex + (e.key === "ArrowDown" ? 1 : -1) + lis.length) % lis.length;
    lis.forEach((l, i) => l.classList.toggle("hl", i === hlIndex));
  } else if (e.key === "Enter") {
    e.preventDefault();
    (lis[hlIndex >= 0 ? hlIndex : 0]).click();
  }
});
document.querySelectorAll(".step").forEach((b) => b.addEventListener("click", () => {
  $("#pickQty").value = Math.max(1, (parseInt($("#pickQty").value, 10) || 1) + Number(b.dataset.d));
}));
$("#addToList").addEventListener("click", () => {
  const l = activeList();
  if (!picked || !l) return;
  const qty = Math.max(1, parseInt($("#pickQty").value, 10) || 1);
  enqueue("listOps", { listId: l.id, ops: [{ type: "add", opId: uid("o"), qty,
    item: { id: picked.id, name: picked.name, price: picked.price, weight: picked.weight, category: picked.category || "" } }] });
  picked = null;
  $("#search").value = "";
  $("#pick").classList.add("hidden");
  renderList(); renderBudget();
  $("#search").focus();
});

/* ---------- one list ---------- */
function op(type, extra) {
  const l = activeList();
  if (!l) return;
  enqueue("listOps", { listId: l.id, ops: [{ type, opId: uid("o"), ...extra }] });
  renderList(); renderBudget();
}
function listRow(d) {
  const li = document.createElement("li");
  if (d.bought) li.className = "bought";
  const tick = document.createElement("button");
  tick.type = "button"; tick.className = "tick" + (d.bought ? " on" : "");
  tick.setAttribute("aria-label", d.bought ? `Mark ${d.name} as not bought` : `Mark ${d.name} as bought`);
  tick.innerHTML = '<svg viewBox="0 0 16 16" fill="none"><path d="M3 8.5l3 3 7-7" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round"/></svg>';
  tick.addEventListener("click", () => op("bought", { itemId: d.id, bought: !d.bought }));

  const left = document.createElement("div"); left.className = "l-left";
  const n = document.createElement("div"); n.className = "l-name"; n.textContent = d.name;
  const u = document.createElement("div"); u.className = "l-unit";
  u.textContent = (d.bought ? `${d.qty}× ` : "") + `${money(d.price)} each` + (d.missing ? " · removed from Items" : "");
  left.append(n, u);
  left.addEventListener("click", () => op("bought", { itemId: d.id, bought: !d.bought }));

  const right = document.createElement("div"); right.className = "l-right";
  if (!d.bought) {
    const mini = document.createElement("div"); mini.className = "mini";
    const minus = document.createElement("button"); minus.type = "button"; minus.textContent = "−"; minus.setAttribute("aria-label", "Less");
    const q = document.createElement("span"); q.textContent = d.qty;
    const plus = document.createElement("button"); plus.type = "button"; plus.textContent = "+"; plus.setAttribute("aria-label", "More");
    minus.addEventListener("click", () => { if (d.qty > 1) op("qty", { itemId: d.id, qty: d.qty - 1 }); });
    plus.addEventListener("click", () => op("qty", { itemId: d.id, qty: d.qty + 1 }));
    mini.append(minus, q, plus);
    right.appendChild(mini);
  }
  const tot = document.createElement("span"); tot.className = "l-total"; tot.textContent = money(d.price * d.qty);
  const rm = document.createElement("button"); rm.type = "button"; rm.className = "rm"; rm.textContent = "✕"; rm.setAttribute("aria-label", "Remove");
  rm.addEventListener("click", () => op("remove", { itemId: d.id }));
  right.append(tot, rm);
  li.append(tick, left, right);
  return li;
}
function renderList() {
  const l = activeList();
  if (!l) return;
  storePill($("#lvStore"), l.store);
  $("#lvMeta").textContent = `Started ${shortDate(l.created)}` + (l.by ? ` by ${l.by}` : "");

  const items = pricedItems(l);
  const ul = $("#list");
  ul.innerHTML = "";
  $("#listEmpty").classList.toggle("hidden", items.length > 0);

  const toBuy = items.filter((d) => !d.bought);
  const inCart = items.filter((d) => d.bought);
  const groups = groupByCat(toBuy);
  const showHeads = groups.length > 1 || (groups[0] && groups[0][0] !== "Other");
  for (const [cat, rows] of groups) {
    if (showHeads) ul.appendChild(catHeader(cat));
    for (const d of rows) ul.appendChild(listRow(d));
  }
  if (items.length && !toBuy.length) {
    const done = document.createElement("li"); done.className = "all-done";
    done.textContent = "✓ Everything is in the cart";
    ul.appendChild(done);
  }
  if (inCart.length) {
    const head = document.createElement("li"); head.className = "cart-head";
    const label = document.createElement("span");
    label.textContent = `In the cart (${inCart.length}) · ${money(inCart.reduce((s, d) => s + d.price * d.qty, 0))}`;
    const tog = document.createElement("button"); tog.type = "button"; tog.className = "link small";
    tog.textContent = cartOpen ? "Hide" : "Show";
    tog.addEventListener("click", () => { cartOpen = !cartOpen; renderList(); });
    head.append(label, tog);
    ul.appendChild(head);
    if (cartOpen) for (const d of inCart) ul.appendChild(listRow(d));
  }
  const leftAmt = round2(toBuy.reduce((s, d) => s + d.price * d.qty, 0));
  const prog = $("#listProgress");
  if (items.length && inCart.length) {
    prog.textContent = toBuy.length ? `Still to buy: ${toBuy.length} · ${money(leftAmt)}` : "All bought";
    prog.classList.remove("hidden");
  } else prog.classList.add("hidden");
  $("#estTotal").textContent = money(listTotal(l));

  $("#confirmHint").textContent = inCart.length && toBuy.length
    ? `Only the ${plural(inCart.length, "ticked item", "ticked items")} will be logged. You'll choose what happens to the ${toBuy.length} unticked.`
    : "The amount comes off this week's budget once you confirm.";
}

/* ---------- confirm & delete ---------- */
async function doConfirm(leftover) {
  const l = activeList();
  if (!l) return;
  const spent = parseNum($("#actualSpent").value);
  const wk = weekRange();
  const store = l.store;
  const btn = $("#confirmList");
  btn.disabled = true; btn.textContent = "Saving…";
  try {
    await api("confirmList", { confirm: {
      listId: l.id, spent: round2(spent), leftover, confirmId: uid("c"), newListId: uid("L"),
      date: ymd(new Date()), weekStart: wk.start, weekEnd: wk.end, by: (cfg && cfg.name) || ""
    } });
    $("#actualSpent").value = "";
    const moved = leftover === "move" ? data.lists.find((x) => x.store === store && x.created === ymd(new Date()) && x.id !== l.id) : null;
    activeId = null; LS.del("activeList");
    showListView();
    renderAll();
    window.scrollTo(0, 0);
    toast(moved ? `Confirmed. Leftovers moved to a new ${store} list` : `${store} list confirmed: ${money(spent)}`);
  } catch (e) {
    toast(e.message);
  } finally {
    btn.disabled = false; btn.textContent = "Confirm & close list";
  }
}
$("#confirmList").addEventListener("click", () => {
  const l = activeList();
  if (!l) return;
  const raw = $("#actualSpent").value;
  const spent = parseNum(raw);
  if (!raw.trim() || isNaN(spent) || spent < 0) { toast("Enter what you spent first, e.g. 42,80"); $("#actualSpent").focus(); return; }
  const items = pricedItems(l);
  const ticked = items.filter((x) => x.bought);
  const unticked = items.filter((x) => !x.bought);
  if (ticked.length && unticked.length) {
    $("#leftTitle").textContent = `${plural(unticked.length, "item isn't", "items aren't")} ticked`;
    $("#leftText").textContent = `${unticked.map((x) => x.name).join(", ")}. The ${plural(ticked.length, "ticked item", "ticked items")} will be logged with ${money(spent)}.`;
    $("#leftMove").textContent = `Move to a new ${l.store} list`;
    $("#toast").classList.add("hidden");
    $("#leftSheet").classList.remove("hidden");
    return;
  }
  doConfirm("drop");
});
$("#leftMove").addEventListener("click", () => { $("#leftSheet").classList.add("hidden"); doConfirm("move"); });
$("#leftDrop").addEventListener("click", () => { $("#leftSheet").classList.add("hidden"); doConfirm("drop"); });
$("#leftCancel").addEventListener("click", () => $("#leftSheet").classList.add("hidden"));
$("#leftSheet").addEventListener("click", (e) => { if (e.target.id === "leftSheet") $("#leftSheet").classList.add("hidden"); });

$("#deleteList").addEventListener("click", () => {
  const l = activeList();
  if (!l) return;
  const n = (l.items || []).length;
  if (!confirm(`Delete the ${l.store} list${n ? ` (${plural(n, "item", "items")})` : ""}? Nothing is logged and it disappears for both of you.`)) return;
  enqueue("deleteList", { id: l.id });
  activeId = null; LS.del("activeList");
  showListView(); renderAll();
  toast("List deleted");
});

/* ---------- items tab ---------- */
function renderItems() {
  const q = $("#itemSearch").value.trim().toLowerCase();
  const all = (data.items || []).slice().sort((a, b) => a.name.localeCompare(b.name));
  const list = q ? all.filter((i) => i.name.toLowerCase().includes(q) || catOf(i).toLowerCase().includes(q)) : all;
  const ul = $("#items");
  ul.innerHTML = "";
  $("#itemsEmpty").classList.toggle("hidden", all.length > 0);
  $("#itemCount").textContent = all.length ? (q ? `${list.length} of ${all.length} items` : `${all.length} items`) : "";
  for (const [cat, rows] of groupByCat(list)) {
    ul.appendChild(catHeader(cat, rows.length));
    for (const it of rows) {
      const li = document.createElement("li");
      const left = document.createElement("div");
      const n = document.createElement("div"); n.className = "i-name"; n.textContent = it.name;
      left.appendChild(n);
      if (it.weight) {
        const m = document.createElement("div"); m.className = "i-meta";
        m.textContent = `${it.weight} g` + (it.price && it.weight ? ` · ${money((it.price / it.weight) * 1000)}/kg` : "");
        left.appendChild(m);
      }
      const p = document.createElement("span"); p.className = "i-price"; p.textContent = money(it.price);
      li.append(left, p);
      li.addEventListener("click", () => openItem(it));
      ul.appendChild(li);
    }
  }
}
$("#itemSearch").addEventListener("input", renderItems);
$("#newItem").addEventListener("click", () => openItem(null, $("#itemSearch").value.trim()));

const saveLabel = () => (addAfterSave ? "Save & add to list" : "Save");
function openItem(it, presetName = "", fromSearch = false) {
  editing = it;
  addAfterSave = !it && fromSearch && !!activeList();
  $("#itemSheetTitle").textContent = it ? "Edit item" : addAfterSave ? "New item for your list" : "New item";
  $("#fName").value = it ? it.name : presetName;
  $("#fPrice").value = it ? String(it.price).replace(".", ",") : "";
  $("#fWeight").value = it && it.weight ? String(it.weight).replace(".", ",") : "";
  $("#fCat").value = it && it.category ? it.category : "";
  const cats = new Set(DEFAULT_CATS);
  (data.items || []).forEach((i) => { if (i.category) cats.add(i.category); });
  const dl = $("#catList"); dl.innerHTML = "";
  [...cats].sort((a, b) => a.localeCompare(b)).forEach((c) => { const o = document.createElement("option"); o.value = c; dl.appendChild(o); });
  $("#fQtyWrap").classList.toggle("hidden", !addAfterSave);
  $("#fListNote").classList.toggle("hidden", !addAfterSave);
  $("#fQty").value = 1;
  $("#saveItem").textContent = saveLabel();
  $("#deleteItem").classList.toggle("hidden", !it);
  $("#itemError").classList.add("hidden");
  $("#itemSheet").classList.remove("hidden");
  setTimeout(() => (it || presetName ? $("#fPrice") : $("#fName")).focus(), 50);
}
function closeItem() { $("#itemSheet").classList.add("hidden"); editing = null; addAfterSave = false; }
$("#cancelItem").addEventListener("click", closeItem);
$("#itemSheet").addEventListener("click", (e) => { if (e.target.id === "itemSheet") closeItem(); });

$("#itemForm").addEventListener("submit", async (e) => {
  e.preventDefault();
  const name = $("#fName").value.trim();
  const price = parseNum($("#fPrice").value);
  const wRaw = $("#fWeight").value.trim();
  const weight = wRaw ? parseNum(wRaw) : null;
  const category = $("#fCat").value.trim();
  const err = $("#itemError");
  const fail = (m) => { err.textContent = m; err.classList.remove("hidden"); };
  if (!name) return fail("Give the item a name.");
  if (isNaN(price) || price < 0) return fail("Enter a valid price, e.g. 4,50");
  if (wRaw && (isNaN(weight) || weight < 0)) return fail("Enter the weight in grams, e.g. 500");
  const dup = (data.items || []).find((i) => i.name.toLowerCase() === name.toLowerCase() && (!editing || i.id !== editing.id));
  if (dup) return fail(`“${dup.name}” already exists.`);

  const btn = $("#saveItem");
  btn.disabled = true; btn.textContent = "Saving…";
  const wasNew = !editing;
  const l = addAfterSave ? activeList() : null;
  const qty = Math.max(1, parseInt($("#fQty").value, 10) || 1);
  try {
    if (editing) await api("updateItem", { item: { id: editing.id, name, price: round2(price), weight, category } });
    else await api("addItem", { item: { name, price: round2(price), weight, category },
      toList: l ? { listId: l.id, qty, opId: uid("o") } : undefined });
    closeItem();
    renderAll();
    if (l) {
      picked = null; $("#search").value = ""; $("#pick").classList.add("hidden");
      toast("Added to your Items and to the list");
    } else toast(wasNew ? "Item added" : "Item updated");
  } catch (ex) {
    fail(ex.message);
  } finally {
    btn.disabled = false; btn.textContent = saveLabel();
  }
});

$("#deleteItem").addEventListener("click", async () => {
  if (!editing || !confirm(`Delete “${editing.name}”? This removes it from the shared Items for both of you.`)) return;
  try {
    const goneId = editing.id;
    await api("deleteItem", { id: goneId });
    if (picked && picked.id === goneId) { picked = null; $("#search").value = ""; $("#pick").classList.add("hidden"); }
    closeItem();
    renderAll();
    toast("Item deleted");
  } catch (e) { toast(e.message); }
});

/* ---------- history tab ---------- */
function tripDetails(t) {
  if (Array.isArray(t.details) && t.details.length) return t.details;
  const out = [];
  String(t.items || "").split(";").forEach((part) => {
    const m = part.trim().match(/^(\d+)×\s+(.+?)\s+\(([\d.,]+)\s*€\)$/);
    if (m) out.push({ qty: Number(m[1]), name: m[2], price: parseNum(m[3]), category: "" });
    else if (part.trim()) out.push({ qty: 1, name: part.trim(), price: null, category: "" });
  });
  return out;
}
function renderHistory() {
  const log = (data.log || []).map((t, i) => ({ ...t, _i: i }));
  const wrap = $("#weeks");
  wrap.innerHTML = "";
  $("#historyEmpty").classList.toggle("hidden", log.length > 0);
  $(".summary").classList.toggle("hidden", log.length === 0);
  if (!log.length) return;

  const now = new Date();
  const monthKey = `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, "0")}`;
  const month = round2(log.filter((t) => String(t.date).startsWith(monthKey)).reduce((s, t) => s + tripAmount(t), 0));
  const weeks = new Map();
  for (const t of log) { const k = t.weekStart || t.date; if (!weeks.has(k)) weeks.set(k, []); weeks.get(k).push(t); }
  const weekTotals = [...weeks.values()].map((ts) => ts.reduce((s, t) => s + tripAmount(t), 0));
  $("#hMonth").textContent = money(month);
  $("#hAvg").textContent = money(weekTotals.reduce((a, b) => a + b, 0) / weekTotals.length);
  $("#hTrips").textContent = String(log.length);

  const budget = Number(data.budget) || 125;
  for (const k of [...weeks.keys()].sort().reverse()) {
    const trips = weeks.get(k).slice().sort((a, b) => String(b.date).localeCompare(String(a.date)) || b._i - a._i);
    const total = round2(trips.reduce((s, t) => s + tripAmount(t), 0));
    const card = document.createElement("div"); card.className = "card";
    const head = document.createElement("div"); head.className = "week-head";
    const title = document.createElement("b");
    const end = trips[0].weekEnd;
    title.textContent = end ? `${shortDate(k)} – ${shortDate(end)}` : shortDate(k);
    const sum = document.createElement("span"); sum.className = "muted small";
    sum.textContent = `${money(total)} of ${money(budget)}`;
    head.append(title, sum);
    const bar = document.createElement("div"); bar.className = "week-bar" + (total > budget ? " over" : "");
    const fill = document.createElement("div"); fill.style.width = Math.min(100, (total / budget) * 100) + "%";
    bar.appendChild(fill);
    const ul = document.createElement("ul"); ul.className = "trip-list";
    for (const t of trips) {
      const li = document.createElement("li");
      const left = document.createElement("div"); left.className = "t-left";
      const main = document.createElement("span"); main.className = "t-main";
      main.textContent = [t.store, shortDate(t.date), t.by].filter(Boolean).join(" · ");
      const sub = document.createElement("span"); sub.className = "t-sub";
      const det = tripDetails(t);
      const units = det.reduce((s, d) => s + (Number(d.qty) || 0), 0);
      sub.textContent = det.length ? `${plural(units, "item", "items")} · ${det.map((d) => d.name).join(", ")}` : "No items listed";
      left.append(main, sub);
      const sp = document.createElement("span"); sp.className = "t-spent";
      sp.textContent = money(tripAmount(t)) + (t.spent === null || t.spent === undefined ? " (est.)" : "");
      const chev = document.createElement("span"); chev.className = "t-chev"; chev.textContent = "›";
      const rwrap = document.createElement("div"); rwrap.className = "t-right-wrap";
      rwrap.append(sp, chev);
      li.append(left, rwrap);
      li.addEventListener("click", () => openTrip(t));
      ul.appendChild(li);
    }
    card.append(head, bar, ul);
    wrap.appendChild(card);
  }
}
function openTrip(t) {
  $("#tripTitle").textContent = (t.store ? `${t.store} · ` : "") + longDate(t.date);
  const sub = [];
  if (t.listCreated && t.listCreated !== t.date) sub.push(`List started ${shortDate(t.listCreated)}`);
  if (t.by) sub.push(`Confirmed by ${t.by}`);
  $("#tripSub").textContent = sub.join(" · ");
  $("#tripEst").textContent = money(t.estimated);
  const hasSpent = !(t.spent === null || t.spent === undefined);
  $("#tripSpent").textContent = hasSpent ? money(t.spent) : "–";
  const diffEl = $("#tripDiff");
  if (hasSpent) {
    const diff = round2(t.spent - t.estimated);
    diffEl.textContent = (diff > 0 ? "+" : "") + money(diff);
    diffEl.className = diff > 0 ? "pos" : diff < 0 ? "negd" : "";
  } else { diffEl.textContent = "–"; diffEl.className = ""; }

  const box = $("#tripItems"); box.innerHTML = "";
  const det = tripDetails(t);
  if (!det.length) {
    const p = document.createElement("p"); p.className = "empty"; p.textContent = "No items were listed for this trip.";
    box.appendChild(p);
  } else {
    const ul = document.createElement("ul"); ul.className = "d-list";
    const groups = groupByCat(det);
    const showHeads = groups.length > 1 || groups[0][0] !== "Other";
    for (const [cat, rows] of groups) {
      if (showHeads) ul.appendChild(catHeader(cat));
      for (const r of rows) {
        const li = document.createElement("li");
        const q = document.createElement("span"); q.className = "d-qty"; q.textContent = `${r.qty}×`;
        const n = document.createElement("span"); n.textContent = r.name + (r.price !== null && r.price !== undefined ? ` · ${money(r.price)}` : "");
        const tot = document.createElement("span"); tot.className = "d-tot";
        tot.textContent = r.price !== null && r.price !== undefined ? money(r.price * r.qty) : "";
        li.append(q, n, tot);
        ul.appendChild(li);
      }
    }
    box.appendChild(ul);
  }
  $("#tripSheet").classList.remove("hidden");
}
$("#closeTrip").addEventListener("click", () => $("#tripSheet").classList.add("hidden"));
$("#tripSheet").addEventListener("click", (e) => { if (e.target.id === "tripSheet") $("#tripSheet").classList.add("hidden"); });

/* ---------- settings ---------- */
$("#settingsBtn").addEventListener("click", () => {
  $("#sBudget").value = String(data.budget || 125).replace(".", ",");
  $("#sName").value = cfg.name || "";
  $("#sApi").value = cfg.api;
  $("#sKey").value = cfg.key;
  $("#inviteNote").classList.add("hidden");
  $("#settingsSheet").classList.remove("hidden");
});
$("#cancelSettings").addEventListener("click", () => $("#settingsSheet").classList.add("hidden"));
$("#settingsSheet").addEventListener("click", (e) => { if (e.target.id === "settingsSheet") $("#settingsSheet").classList.add("hidden"); });
$("#copyInvite").addEventListener("click", async () => {
  const url = `${location.origin}${location.pathname}?api=${encodeURIComponent(cfg.api)}&key=${encodeURIComponent(cfg.key)}`;
  const note = $("#inviteNote");
  try {
    await navigator.clipboard.writeText(url);
    note.textContent = "Copied. Send it privately: anyone with this link can edit the lists.";
  } catch (e) {
    note.textContent = url;
  }
  note.classList.remove("hidden");
});
$("#settingsForm").addEventListener("submit", async (e) => {
  e.preventDefault();
  const budget = parseNum($("#sBudget").value);
  const next = { api: $("#sApi").value.trim(), key: $("#sKey").value.trim(), name: $("#sName").value.trim() };
  const changedConn = next.api !== cfg.api || next.key !== cfg.key;
  cfg = next;
  LS.set("cfg", cfg);
  try {
    if (changedConn) await refresh(true);
    if (!isNaN(budget) && budget > 0 && round2(budget) !== Number(data.budget)) await api("setBudget", { budget: round2(budget) });
    $("#settingsSheet").classList.add("hidden");
    renderAll();
    toast("Settings saved");
  } catch (ex) { toast(ex.message); }
});

/* ---------- tabs ---------- */
let currentTab = "list";
function setTitle() {
  $("#title").textContent = currentTab === "items" ? "Items" : currentTab === "history" ? "History"
    : activeList() ? `${activeList().store} list` : "Shopping Lists";
}
document.querySelectorAll(".tabbtn").forEach((b) => b.addEventListener("click", () => {
  document.querySelectorAll(".tabbtn").forEach((x) => x.classList.toggle("active", x === b));
  currentTab = b.dataset.tab;
  $("#tab-list").classList.toggle("hidden", currentTab !== "list");
  $("#tab-items").classList.toggle("hidden", currentTab !== "items");
  $("#tab-history").classList.toggle("hidden", currentTab !== "history");
  setTitle();
  window.scrollTo(0, 0);
}));
$("#refreshBtn").addEventListener("click", () => refresh(false));

/* ---------- render ---------- */
function renderAll() {
  renderBudget();
  renderLists();
  showListView();
  renderItems();
  renderHistory();
  setSync(queue.length ? "off" : "ok");
}

/* ---------- start ---------- */
if ("serviceWorker" in navigator) {
  window.addEventListener("load", () => navigator.serviceWorker.register("./sw.js").catch(() => {}));
}
const anySheetOpen = () => [...document.querySelectorAll(".overlay")].some((o) => !o.classList.contains("hidden"));
document.addEventListener("visibilitychange", () => {
  if (document.visibilityState === "visible" && cfg) refresh(true);
});
window.addEventListener("online", () => flush());
// Pick up changes from the other phone every 30 seconds while the app is open
setInterval(() => {
  if (cfg && document.visibilityState === "visible" && !flushing && !anySheetOpen()) refresh(true);
}, 30000);

if (cfg) {
  showApp();
  refresh(true);
} else {
  $("#setup").classList.remove("hidden");
  readInviteFromUrl();
}
