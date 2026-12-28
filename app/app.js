"use strict";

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
function ymd(d) {
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`;
}
function weekRange(d = new Date()) {
  const day = d.getDay(); // 0 Sun
  const offset = day === 0 ? -6 : 1 - day;
  const start = new Date(d.getFullYear(), d.getMonth(), d.getDate() + offset);
  const end = new Date(start.getFullYear(), start.getMonth(), start.getDate() + 6);
  return { start: ymd(start), end: ymd(end), startDate: start, endDate: end };
}
function shortDate(s) {
  const [y, m, d] = String(s).split("-").map(Number);
  if (!y) return s;
  return new Date(y, m - 1, d).toLocaleDateString("en-GB", { day: "numeric", month: "short" });
}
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
let toastTimer;
function toast(msg) {
  const t = $("#toast");
  t.textContent = msg;
  t.classList.remove("hidden");
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => t.classList.add("hidden"), 2600);
}

/* ---------- state ---------- */
let cfg = LS.get("cfg", null);              // {api, key, name}
let data = LS.get("data", { items: [], log: [], budget: 125 });
let draft = LS.get("draft", []);            // [{id, name, price, weight, qty}]
let picked = null;
let editing = null;                         // item being edited, or null for new
let hlIndex = -1;

/* ---------- API ---------- */
async function api(action, payload = {}) {
  if (!cfg) throw new Error("Not connected");
  setSync("busy");
  try {
    const res = await fetch(cfg.api, {
      method: "POST",
      headers: { "Content-Type": "text/plain;charset=utf-8" },
      body: JSON.stringify({ key: cfg.key, action, ...payload }),
      redirect: "follow"
    });
    const out = await res.json();
    if (!out.ok) throw new Error(out.error || "Request failed");
    data = out.data;
    LS.set("data", data);
    setSync("ok");
    return data;
  } catch (e) {
    setSync("off");
    if (e instanceof SyntaxError || e instanceof TypeError) {
      throw new Error("Can't reach the Google Sheet. Check your connection and the web app URL.");
    }
    throw e;
  }
}
function setSync(state) {
  const el = $("#sync");
  el.className = "sync" + (state === "busy" ? " busy" : state === "off" ? " off" : "");
  el.title = state === "busy" ? "Syncing…" : state === "off" ? "Offline / not synced" : "Synced";
}
async function refresh(silent) {
  try { await api("getAll"); renderAll(); if (!silent) toast("Up to date"); }
  catch (e) { if (!silent) toast(e.message); }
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
    await api("getAll");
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

/* ---------- budget ---------- */
function weekStats() {
  const wk = weekRange();
  const trips = (data.log || []).filter((l) => l.weekStart === wk.start);
  const spent = round2(trips.reduce((s, l) => s + (l.spent === null || l.spent === undefined ? Number(l.estimated) || 0 : Number(l.spent) || 0), 0));
  const budget = Number(data.budget) || 125;
  const est = listTotal();
  return { wk, trips, spent, budget, est, before: round2(budget - spent), after: round2(budget - spent - est) };
}
function renderBudget() {
  const s = weekStats();
  $("#weekLabel").textContent = `${shortDate(s.wk.start)} – ${shortDate(s.wk.end)}`;
  const big = $("#remainingBefore");
  big.textContent = money(s.before);
  big.classList.toggle("over", s.before < 0);
  big.classList.toggle("low", s.before >= 0 && s.before < s.budget * 0.2);
  $("#budgetVal").textContent = money(s.budget);
  $("#spentVal").textContent = money(s.spent);
  const after = $("#remainingAfter");
  after.textContent = money(s.after);
  after.classList.toggle("neg", s.after < 0);

  const pctSpent = Math.min(100, Math.max(0, (s.spent / s.budget) * 100));
  const pctList = Math.min(100 - pctSpent, Math.max(0, (s.est / s.budget) * 100));
  $("#barSpent").style.width = pctSpent + "%";
  $("#barList").style.width = pctList + "%";
  $(".bar").classList.toggle("over", s.spent > s.budget);

  const tog = $("#tripsToggle");
  const ul = $("#trips");
  if (!s.trips.length) {
    tog.classList.add("hidden");
    ul.classList.add("hidden");
  } else {
    tog.classList.remove("hidden");
    tog.textContent = (ul.classList.contains("hidden") ? "Show" : "Hide") + ` this week's trips (${s.trips.length})`;
    ul.innerHTML = "";
    for (const t of s.trips.slice().reverse()) {
      const li = document.createElement("li");
      const left = document.createElement("span");
      left.textContent = shortDate(t.date) + (t.by ? ` · ${t.by}` : "");
      const right = document.createElement("span");
      right.textContent = t.spent === null || t.spent === undefined
        ? `est. ${money(t.estimated)}`
        : `${money(t.spent)} (est. ${money(t.estimated)})`;
      li.append(left, right);
      ul.appendChild(li);
    }
  }
}
$("#tripsToggle").addEventListener("click", () => {
  $("#trips").classList.toggle("hidden");
  renderBudget();
});

/* ---------- search & pick ---------- */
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
  const res = matches(q);
  for (const it of res) {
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
    li.addEventListener("click", () => { ul.classList.add("hidden"); openItem(null, q.trim()); });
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
$("#search").addEventListener("blur", () => setTimeout(() => $("#suggest").classList.add("hidden"), 150));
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
  const q = Math.max(1, (parseInt($("#pickQty").value, 10) || 1) + Number(b.dataset.d));
  $("#pickQty").value = q;
}));
$("#addToList").addEventListener("click", () => {
  if (!picked) return;
  const qty = Math.max(1, parseInt($("#pickQty").value, 10) || 1);
  const existing = draft.find((d) => d.id === picked.id);
  if (existing) existing.qty += qty;
  else draft.push({ id: picked.id, name: picked.name, price: picked.price, weight: picked.weight, category: picked.category || "", qty });
  saveDraft();
  picked = null;
  $("#search").value = "";
  $("#pick").classList.add("hidden");
  renderList();
  renderBudget();
  $("#search").focus();
});

/* ---------- list ---------- */
function saveDraft() { LS.set("draft", draft); }
function syncDraftPrices() {
  // Keep list prices in step with the Items tab (e.g. a price edited on the other phone).
  const byId = new Map((data.items || []).map((i) => [i.id, i]));
  for (const d of draft) {
    const it = byId.get(d.id);
    if (it) { d.name = it.name; d.price = it.price; d.weight = it.weight; d.category = it.category || ""; d.missing = false; }
    else d.missing = true;
  }
  saveDraft();
}
function listTotal() {
  return round2(draft.reduce((s, d) => s + (Number(d.price) || 0) * d.qty, 0));
}
function renderList() {
  const ul = $("#list");
  ul.innerHTML = "";
  $("#listEmpty").classList.toggle("hidden", draft.length > 0);
  $("#clearList").classList.toggle("hidden", draft.length === 0);
  const groups = groupByCat(draft);
  const showHeads = groups.length > 1 || (groups[0] && groups[0][0] !== "Other");
  for (const [cat, rows] of groups) {
   if (showHeads) ul.appendChild(catHeader(cat));
   for (const d of rows) {
    const li = document.createElement("li");
    const left = document.createElement("div");
    const n = document.createElement("div"); n.className = "l-name"; n.textContent = d.name;
    const u = document.createElement("div"); u.className = "l-unit";
    u.textContent = `${money(d.price)} each` + (d.weight ? ` · ${d.weight} g` : "") + (d.missing ? " · removed from Items" : "");
    left.append(n, u);

    const mini = document.createElement("div"); mini.className = "mini";
    const minus = document.createElement("button"); minus.type = "button"; minus.textContent = "−"; minus.setAttribute("aria-label", "Less");
    const q = document.createElement("span"); q.textContent = d.qty;
    const plus = document.createElement("button"); plus.type = "button"; plus.textContent = "+"; plus.setAttribute("aria-label", "More");
    minus.addEventListener("click", () => { if (d.qty > 1) { d.qty--; saveDraft(); renderList(); renderBudget(); } });
    plus.addEventListener("click", () => { d.qty++; saveDraft(); renderList(); renderBudget(); });
    mini.append(minus, q, plus);

    const right = document.createElement("div"); right.className = "l-right";
    const tot = document.createElement("span"); tot.className = "l-total"; tot.textContent = money(d.price * d.qty);
    const rm = document.createElement("button"); rm.type = "button"; rm.className = "rm"; rm.textContent = "✕"; rm.setAttribute("aria-label", "Remove");
    rm.addEventListener("click", () => { draft = draft.filter((x) => x !== d); saveDraft(); renderList(); renderBudget(); });
    right.append(tot, rm);

    li.append(left, mini, right);
    ul.appendChild(li);
   }
  }
  $("#estTotal").textContent = money(listTotal());
}
$("#clearList").addEventListener("click", () => {
  if (!draft.length || !confirm("Clear the whole list?")) return;
  draft = []; saveDraft(); renderList(); renderBudget();
});

/* ---------- log trip ---------- */
$("#logTrip").addEventListener("click", async () => {
  const raw = $("#actualSpent").value;
  const spent = parseNum(raw);
  if (raw.trim() && (isNaN(spent) || spent < 0)) { toast("Enter what you spent as a number, e.g. 42,80"); return; }
  if (!draft.length && isNaN(spent)) { toast("The list is empty and no amount was entered"); return; }
  if (isNaN(spent) && !confirm("No actual amount entered. Save with only the estimate? The estimate will count toward this week's budget.")) return;

  const wk = weekRange();
  const trip = {
    date: ymd(new Date()),
    weekStart: wk.start,
    weekEnd: wk.end,
    estimated: listTotal(),
    spent: isNaN(spent) ? null : round2(spent),
    items: draft.map((d) => `${d.qty}× ${d.name} (${money(d.price)})`).join("; "),
    details: draft.map((d) => ({ name: d.name, qty: d.qty, price: Number(d.price) || 0, category: catOf(d) })),
    by: (cfg && cfg.name) || ""
  };
  const btn = $("#logTrip");
  btn.disabled = true; btn.textContent = "Saving…";
  try {
    await api("logTrip", { trip });
    draft = []; saveDraft();
    $("#actualSpent").value = "";
    renderAll();
    toast("Saved to the log");
  } catch (e) {
    toast(e.message);
  } finally {
    btn.disabled = false; btn.textContent = "Save to log";
  }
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

function openItem(it, presetName = "") {
  editing = it;
  $("#itemSheetTitle").textContent = it ? "Edit item" : "New item";
  $("#fName").value = it ? it.name : presetName;
  $("#fPrice").value = it ? String(it.price).replace(".", ",") : "";
  $("#fWeight").value = it && it.weight ? String(it.weight).replace(".", ",") : "";
  $("#fCat").value = it && it.category ? it.category : "";
  const cats = new Set(DEFAULT_CATS);
  (data.items || []).forEach((i) => { if (i.category) cats.add(i.category); });
  const dl = $("#catList"); dl.innerHTML = "";
  [...cats].sort((a, b) => a.localeCompare(b)).forEach((c) => { const o = document.createElement("option"); o.value = c; dl.appendChild(o); });
  $("#deleteItem").classList.toggle("hidden", !it);
  $("#itemError").classList.add("hidden");
  $("#itemSheet").classList.remove("hidden");
  setTimeout(() => (it || presetName ? $("#fPrice") : $("#fName")).focus(), 50);
}
function closeItem() { $("#itemSheet").classList.add("hidden"); editing = null; }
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
  try {
    if (editing) await api("updateItem", { item: { id: editing.id, name, price: round2(price), weight, category } });
    else await api("addItem", { item: { name, price: round2(price), weight, category } });
    closeItem();
    syncDraftPrices();
    renderAll();
    toast(wasNew ? "Item added" : "Item updated");
    // If it was added from the shopping search, pick it straight away.
    if (wasNew && !$("#tab-list").classList.contains("hidden")) {
      const it = (data.items || []).find((i) => i.name.toLowerCase() === name.toLowerCase());
      if (it) choose(it);
    }
  } catch (ex) {
    fail(ex.message);
  } finally {
    btn.disabled = false; btn.textContent = "Save";
  }
});

$("#deleteItem").addEventListener("click", async () => {
  if (!editing || !confirm(`Delete “${editing.name}”? This removes it from the shared list for both of you.`)) return;
  try {
    const goneId = editing.id;
    await api("deleteItem", { id: goneId });
    if (picked && picked.id === goneId) { picked = null; $("#search").value = ""; $("#pick").classList.add("hidden"); }
    closeItem();
    syncDraftPrices();
    renderAll();
    toast("Item deleted");
  } catch (e) { toast(e.message); }
});


/* ---------- history tab ---------- */
const tripAmount = (t) => (t.spent === null || t.spent === undefined ? Number(t.estimated) || 0 : Number(t.spent) || 0);
function tripDetails(t) {
  if (Array.isArray(t.details) && t.details.length) return t.details;
  // Trips saved before categories existed: read the text version, e.g. "2× Milk (1,29 €)"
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
  const keys = [...weeks.keys()].sort().reverse();
  for (const k of keys) {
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
      main.textContent = shortDate(t.date) + (t.by ? ` · ${t.by}` : "");
      const sub = document.createElement("span"); sub.className = "t-sub";
      const det = tripDetails(t);
      const units = det.reduce((s, d) => s + (Number(d.qty) || 0), 0);
      sub.textContent = det.length ? `${units} item${units === 1 ? "" : "s"} · ${det.map((d) => d.name).join(", ")}` : "No items listed";
      left.append(main, sub);
      const right = document.createElement("div"); right.className = "t-right";
      const sp = document.createElement("span"); sp.className = "t-spent";
      sp.textContent = money(tripAmount(t)) + (t.spent === null || t.spent === undefined ? " (est.)" : "");
      right.appendChild(sp);
      const chev = document.createElement("span"); chev.className = "t-chev"; chev.textContent = "›";
      const rwrap = document.createElement("div"); rwrap.style.display = "flex"; rwrap.style.alignItems = "center";
      rwrap.append(right, chev);
      li.append(left, rwrap);
      li.addEventListener("click", () => openTrip(t));
      ul.appendChild(li);
    }
    card.append(head, bar, ul);
    wrap.appendChild(card);
  }
}
function openTrip(t) {
  const [y, m, d] = String(t.date).split("-").map(Number);
  $("#tripTitle").textContent = y ? new Date(y, m - 1, d).toLocaleDateString("en-GB", { weekday: "long", day: "numeric", month: "long" }) : t.date;
  $("#tripSub").textContent = t.by ? `Logged by ${t.by}` : "";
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
    note.textContent = "Copied. Send it privately: anyone with this link can edit the list.";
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
    if (changedConn) await api("getAll");
    if (!isNaN(budget) && budget > 0 && round2(budget) !== Number(data.budget)) await api("setBudget", { budget: round2(budget) });
    $("#settingsSheet").classList.add("hidden");
    renderAll();
    toast("Settings saved");
  } catch (ex) { toast(ex.message); }
});

/* ---------- tabs ---------- */
document.querySelectorAll(".tabbtn").forEach((b) => b.addEventListener("click", () => {
  document.querySelectorAll(".tabbtn").forEach((x) => x.classList.toggle("active", x === b));
  const tab = b.dataset.tab;
  $("#tab-list").classList.toggle("hidden", tab !== "list");
  $("#tab-items").classList.toggle("hidden", tab !== "items");
  $("#tab-history").classList.toggle("hidden", tab !== "history");
  $("#title").textContent = tab === "list" ? "Shopping List" : tab === "items" ? "Items" : "History";
  window.scrollTo(0, 0);
}));
$("#refreshBtn").addEventListener("click", () => refresh(false));

/* ---------- render ---------- */
function renderAll() {
  renderList();
  renderBudget();
  renderItems();
  renderHistory();
}

/* ---------- start ---------- */
if ("serviceWorker" in navigator) {
  window.addEventListener("load", () => navigator.serviceWorker.register("./sw.js").catch(() => {}));
}
document.addEventListener("visibilitychange", () => {
  if (document.visibilityState === "visible" && cfg) refresh(true).then(() => { syncDraftPrices(); renderAll(); });
});

if (cfg) {
  showApp();
  refresh(true).then(() => { syncDraftPrices(); renderAll(); });
} else {
  $("#setup").classList.remove("hidden");
  readInviteFromUrl();
}
