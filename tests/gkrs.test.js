// End-to-end scenario: party GKRS, two factories (F1-vishnu: 8 single looms, F2-shanthi: 7), a design per loom
// with main weft and gold/silver jari, weavers and wages, weft stock, dispatches, delivery to GKRS and payment.
const { test, before, after } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const { startApp, dataOf, ROOT } = require("./helpers");

// Fixed seed: the "random" figures are the same on every run, so a failure can be reproduced.
let seed = 42;
const random = () => (seed = (seed * 48271) % 2147483647) / 2147483647;
const between = (min, max) => min + Math.floor(random() * (max - min + 1));

// The weft balances are worked out by the page, so run the page's own functions on the server data.
const page = fs.readFileSync(path.join(ROOT, "public", "index.html"), "utf8");
const partsOfSrc = page.match(/const weftPartsOf=.*\n/)[0];
const totalsSrc = page.slice(page.indexOf("function weftTotals()"), page.indexOf("function renderWeft()"));
const weftTotals = db => new Function("db", "monthKey", "todayISO", `${partsOfSrc}${totalsSrc}return weftTotals();`)(
  db, v => String(v || "").slice(0, 7), () => new Date().toISOString().slice(0, 10));

const SETUP = [{ name: "F1-vishnu", looms: 8, weavers: 4 }, { name: "F2-shanthi", looms: 7, weavers: 4 }];
const STOCK_IN = 20000; // grams received of each weft type
let app;
const factories = [];

const ok = (r, what) => { assert.ok(r.status < 300, `${what}: ${r.status} ${JSON.stringify(r.body)}`); return r.body; };

async function build({ name, looms, weavers }) {
  const f = await app.newFactory({ name, modules: { stock: true, wages: true } });
  const a = f.api;
  const gold = ok(await a.post("/api/weft-types", { name: "Jari Gold" }), "gold");
  const silver = ok(await a.post("/api/weft-types", { name: "Jari Silver" }), "silver");
  for (const part of ["main", gold.id, silver.id]) ok(await a.post("/api/weft", { grams: STOCK_IN, part, vendor: "Yarn shop" }), "weft in");

  const staff = [];
  for (let i = 0; i < weavers; i++) staff.push(ok(await a.post("/api/staff", { name: `${name} weaver ${i + 1}` }), "weaver"));

  const made = [];
  for (let n = 1; n <= looms; n++) {
    const weft = [{ kind: "main", grams: between(300, 450) }];
    const jari = between(1, 3); // 1 gold, 2 silver, 3 both
    if (jari !== 2) weft.push({ kind: gold.id, grams: between(20, 60) });
    if (jari !== 1) weft.push({ kind: silver.id, grams: between(20, 60) });
    const design = ok(await a.post("/api/designs", { number: `D-${n}`, rate: between(20, 60) * 10, weft }), "design");
    const loom = ok(await a.post("/api/looms", { name: `L${n}`, widthType: "single" }), "loom");
    const warp = ok(await a.post("/api/warps", { name: `W${n}`, widthType: "single", meters: 200, bodyColor: "Red", borderColor: "Gold" }), "warp");
    ok(await a.post(`/api/warps/${warp.id}/move`, { to: "ready" }), "ready");
    ok(await a.post(`/api/warps/${warp.id}/move`, { to: "running", loomId: loom.id }), "warp on loom");
    const weaver = staff[(n - 1) % staff.length];
    ok(await a.post(`/api/looms/${loom.id}/setup`, { designId: design.id, staffId: weaver.id }), "setup");
    const sarees = between(2, 10);
    ok(await a.post("/api/deliveries", { loomId: loom.id, sarees }), "dispatch");
    made.push({ loom, warp, design, weaver, weft, sarees });
  }
  const party = ok(await a.post("/api/clients", { name: "gkrs" }), "party");
  return { name, a, gold, silver, staff, made, party };
}

before(async () => {
  app = await startApp();
  for (const spec of SETUP) factories.push(await build(spec));
});
after(async () => { await app.stop(); });

const sum = (list, fn) => list.reduce((t, x) => t + fn(x), 0);

test("each factory has its single-width looms, each running its own design", async () => {
  for (const [i, f] of factories.entries()) {
    const db = await dataOf(f.a);
    assert.equal(db.looms.length, SETUP[i].looms, f.name);
    assert.ok(db.looms.every(l => l.widthType === "single" && l.warpId && l.staffId), f.name);
    assert.equal(new Set(db.looms.map(l => l.designId)).size, SETUP[i].looms, "one design per loom");
    assert.ok(db.designs.every(d => d.weft[0].kind === "main" && d.weft.length >= 2), "main weft and jari on every design");
    assert.equal(db.clients[0].name, "gkrs");
  }
});

test("dispatches use the design's weft and jari; balances match by type and by design", async () => {
  for (const f of factories) {
    const db = await dataOf(f.a);
    const totals = weftTotals(db);
    for (const kind of ["main", f.gold.id, f.silver.id]) {
      const used = sum(f.made, m => m.sarees * (m.weft.find(p => p.kind === kind)?.grams || 0));
      const part = totals.parts.find(p => p.kind === kind);
      assert.deepEqual([part.inG, part.used, part.balance], [STOCK_IN, used, STOCK_IN - used], `${f.name} ${kind}`);
    }
    for (const m of f.made) {
      const row = totals.find(r => r.id === m.design.id);
      assert.equal(row.used, m.sarees * sum(m.weft, p => p.grams), `${f.name} ${m.design.number}`);
    }
    assert.equal(sum(totals, r => r.balance), 3 * STOCK_IN - sum(totals, r => r.used), f.name);
  }
});

test("wages: each weaver is owed sarees × design rate, and settling clears it", async () => {
  for (const f of factories) {
    const owed = new Map();
    for (const m of f.made) owed.set(m.weaver.id, (owed.get(m.weaver.id) || 0) + m.sarees * m.design.rate);
    const payout = ok(await f.a.post("/api/wages/settle", {}), "settle");
    assert.equal(payout.lines.length, owed.size, f.name);
    for (const line of payout.lines) assert.equal(line.amount, owed.get(line.staffId), `${f.name} ${line.staffName}`);
    assert.equal(payout.total, sum([...owed.values()], x => x), f.name);
    assert.ok((await dataOf(f.a)).deliveries.every(d => d.payoutId === payout.id));
  }
});

test("sarees are delivered to gkrs design by design, billed and paid", async () => {
  for (const f of factories) {
    const rates = Object.fromEntries(f.made.map(m => [m.design.id, between(150, 300) * 10]));
    ok(await f.a.put(`/api/clients/${f.party.id}`, { name: "gkrs", rates }), "rates");
    for (const m of f.made) {
      const move = ok(await f.a.post("/api/stock/move",
        { from: "stock", to: "dispatched", qty: m.sarees, clientId: f.party.id, designId: m.design.id }), "deliver").move;
      assert.equal(move.amount, m.sarees * rates[m.design.id]);
    }
    const billed = sum(f.made, m => m.sarees * rates[m.design.id]);
    ok(await f.a.post(`/api/clients/${f.party.id}/payments`, { amount: billed, mode: "UPI" }), "payment");
    const db = await dataOf(f.a);
    assert.equal(sum(db.stockMoves.filter(x => x.to === "dispatched"), x => x.qty), sum(f.made, m => m.sarees), f.name);
    assert.equal(db.partyPayments[0].balanceAfter, 0, f.name);
  }
});

test("the two factories keep their data apart", async () => {
  const [one, two] = await Promise.all(factories.map(f => dataOf(f.a)));
  const ids = new Set(one.looms.map(l => l.id));
  assert.ok(two.looms.every(l => !ids.has(l.id)));
  assert.equal((await factories[1].a.post("/api/deliveries", { loomId: one.looms[0].id, sarees: 1 })).status, 404);
});
