// The per-factory checkboxes: bobbins, weft & jari, designs, weavers, wages, expenses.
const { test, before, after } = require("node:test");
const assert = require("node:assert/strict");
const { startApp, runningLoom, dispatch, dataOf } = require("./helpers");

let app;
before(async () => { app = await startApp(); });
after(async () => { await app.stop(); });

const none = { stock: true, wages: false, designs: false, weavers: false, expenses: false, bobbins: false, weft: false };
const make = modules => app.newFactory({ modules });

test("a new factory saves what was ticked; wages keeps designs and weavers on", async () => {
  assert.deepEqual((await make(none)).factory.modules, { ...none, process: false });
  const f = await make({ ...none, wages: true });
  assert.deepEqual([f.factory.modules.designs, f.factory.modules.weavers], [true, true]);
});

test("switched-off parts are refused; looms and dispatch still work", async () => {
  const { api: a } = await make(none);
  for (const [url, body] of [["/api/bobbins", {}], ["/api/weft", { grams: 5 }], ["/api/weft-types", { name: "x" }],
    ["/api/staff", { name: "x" }], ["/api/designs", { number: "1", rate: 1 }], ["/api/expenses", {}], ["/api/wages/settle", {}]]) {
    assert.equal((await a.post(url, body)).status, 403, url);
  }
  const { loom } = await runningLoom(a);
  assert.equal((await a.post(`/api/looms/${loom.id}/setup`, {})).status, 403);
  assert.equal((await dispatch(a, loom.id, 2)).status, 201);
});

test("expenses can be ticked without wages", async () => {
  const { api: a } = await make({ ...none, expenses: true });
  const { loom } = await runningLoom(a);
  assert.equal((await a.post("/api/expenses", { loomId: loom.id, kind: "maintenance", amount: 10 })).status, 201);
});

test("designs and weft without wages: no wage needed, dispatch still uses the weft", async () => {
  const { api: a } = await make({ ...none, designs: true, weft: true });
  const d = await a.post("/api/designs", { number: "D1", weft: [{ kind: "main", grams: 300 }] });
  assert.equal(d.status, 201);
  const { loom } = await runningLoom(a);
  assert.equal((await a.post(`/api/looms/${loom.id}/setup`, { designId: d.body.id })).status, 200);
  const r = (await dispatch(a, loom.id, 2)).body.delivery;
  assert.deepEqual([r.designNo, r.weftGrams, r.wage, r.rate], ["D1", 300, undefined, undefined]);
});

test("with bobbins unticked, a loom that used one runs without it", async () => {
  const f = await make({ stock: true, wages: true });
  const a = f.api;
  const { loom } = await runningLoom(a, { needsBobbin: true });
  assert.equal((await dispatch(a, loom.id, 1)).status, 409, "no bobbin yet");
  const up = await app.adminRaw.put(`/api/admin/factories/${f.id}`,
    { name: f.factory.name, location: "x", ownerName: "o", modules: { stock: true, wages: true, bobbins: false } });
  assert.equal(up.status, 200);
  assert.equal((await dispatch(a, loom.id, 1)).status, 201);
  assert.equal((await dataOf(a)).looms[0].needsBobbin, true, "the loom keeps its setting for later");
});

test("designs added without wages record no wage until a rate is set", async () => {
  const f = await make({ ...none, designs: true, weavers: true });
  const a = f.api;
  const d = (await a.post("/api/designs", { number: "D1" })).body;
  const staff = (await a.post("/api/staff", { name: "Ravi" })).body;
  await app.adminRaw.put(`/api/admin/factories/${f.id}`,
    { name: f.factory.name, location: "x", ownerName: "o", modules: { ...none, wages: true } });
  const { loom } = await runningLoom(a);
  await a.post(`/api/looms/${loom.id}/setup`, { designId: d.id, staffId: staff.id });
  const r = (await dispatch(a, loom.id, 1)).body.delivery;
  assert.deepEqual([r.designNo, r.wage, r.rate], ["D1", undefined, undefined]);
});

test("with bobbins unticked, a width change releases the bobbin left on the loom", async () => {
  const f = await make({ stock: true, wages: true });
  const a = f.api;
  const { loom, warp } = await runningLoom(a, { needsBobbin: true });
  const b = (await a.post("/api/bobbins", { name: "B9", widthType: "single", meters: 40, color: "Blue" })).body;
  await a.post(`/api/bobbins/${b.id}/move`, { to: "ready" });
  assert.equal((await a.post(`/api/bobbins/${b.id}/move`, { to: "running", loomId: loom.id })).status, 200);
  await app.adminRaw.put(`/api/admin/factories/${f.id}`,
    { name: f.factory.name, location: "x", ownerName: "o", modules: { stock: true, wages: true, bobbins: false } });
  await a.post(`/api/looms/${loom.id}/stop`, {});
  await a.post(`/api/warps/${warp.id}/move`, { to: "ready" });
  assert.equal((await a.put(`/api/looms/${loom.id}`, { name: loom.name, widthType: "triple", needsBobbin: true })).status, 200);
  const data = await dataOf(a);
  assert.equal(data.looms[0].bobbinId, null);
  assert.equal(data.bobbins[0].status, "Ready");
});
