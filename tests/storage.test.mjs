import test from "node:test";
import assert from "node:assert/strict";
import { ID, defaultRules, defaultState } from "../scripts/rules.mjs";
import { STORAGE, DEFAULT_RECIPE, initializeStorage, readHarvest, saveRules, removeHarvest,
  writeState, resetProgress, cleanDeletedHarvest, setStorageTransport } from "../scripts/store.mjs";

function harness({ legacy = false } = {}) {
  let serial = 0;
  const writes = [], events = [], notices = [];
  const values = new Map([[DEFAULT_RECIPE, ""], [STORAGE, {}]]);
  const token = (id, flags = {}) => ({ documentName: "Token", uuid: `Scene.scene.Token.${id}`, name: id,
    getFlag: (_id, key) => flags[key],
    async update(change) {
      for (const [key, value] of Object.entries(change.flags[ID])) {
        if (key.startsWith("-=")) delete flags[key.slice(2)];
        else flags[key] = value;
      }
      return this;
    } });
  const node = token("node", legacy ? { recipe: "oldRecipe", enabled: true } : {});
  const scene = { tokens: [node] };
  const rules = { ...defaultRules(), name: "Hidden Herb", revealItems: false,
    base: { items: [{ uuid: "Item.herb", quantity: 3 }], tables: [], currency: [] } };
  const state = { ...defaultState(), harvests: 2, failures: 1, locked: true, lastOutcome: "failure" };
  const record = (id, name, flags) => ({ id, name, getFlag: (_id, key) => flags[key] });
  const records = [record("oldRecipe", "Herb", { rules }), record("oldState", node.uuid, { state }),
    record("unused", "Unused", { rules: defaultRules() }), record("orphan", "Scene.gone.Token.gone", { state })];
  let deleted = 0;
  const pack = {
    async getDocuments() { events.push("read-pack"); return records; },
    async deleteCompendium() { events.push("delete-pack"); deleted++; game.packs.delete("world.harvester-scavenger-data"); }
  };
  const settings = {
    get: (_id, key) => structuredClone(values.get(key)),
    async set(_id, key, value) {
      events.push(`save:${key}`);
      writes.push(structuredClone(value));
      values.set(key, structuredClone(value));
      return structuredClone(value);
    }
  };
  globalThis.foundry = { utils: { cleanHTML: value => value, deepClone: structuredClone, randomID: () => `recipe${++serial}` } };
  globalThis.game = { user: { isGM: true }, users: { activeGM: { id: "gm", isSelf: true } }, settings,
    actors: [], scenes: [scene], packs: new Map(legacy ? [["world.harvester-scavenger-data", pack]] : []) };
  globalThis.ui = { notifications: { warn: message => notices.push(message) } };
  setStorageTransport(undefined);
  return { node, scene, token, rules, state, records, pack, values, writes, events, notices, settings,
    data: () => values.get(STORAGE), deleted: () => deleted };
}

test("migration preserves referenced rules and progress, verifies storage, then deletes the old compendium", async () => {
  const h = harness({ legacy: true });
  await Promise.all([initializeStorage(), initializeStorage(), readHarvest(h.node)]);
  assert.match(h.data().legacyDigest, /^[a-f0-9]{32}$/);
  assert.deepEqual(h.data(), { version: 1, recipes: { oldRecipe: h.rules }, states: { [h.node.uuid]: h.state }, legacyDigest: h.data().legacyDigest });
  assert.deepEqual(h.events, ["read-pack", `save:${STORAGE}`, "read-pack", "delete-pack"]);
  assert.equal(h.deleted(), 1);
  assert.equal(h.node.getFlag(ID, "recipe"), "oldRecipe");
  assert.deepEqual((await readHarvest(h.node)).state, h.state);
  assert.equal(game.packs.size, 0);
});

test("migration keeps defaults, actor templates, copied tokens and off-scene progress", async () => {
  const h = harness({ legacy: true });
  h.values.set(DEFAULT_RECIPE, "defaults");
  const template = h.token("prototype", { recipe: "template" });
  game.actors.push({ documentName: "Actor", prototypeToken: template });
  const copied = h.token("copy", { recipe: "oldRecipe" });
  game.scenes.push({ tokens: [copied] });
  h.records.push({ id: "defaults", getFlag: (_id, key) => key === "rules" ? defaultRules() : undefined },
    { id: "template", getFlag: (_id, key) => key === "rules" ? h.rules : undefined });
  await initializeStorage();
  assert.deepEqual(Object.keys(h.data().recipes).sort(), ["defaults", "oldRecipe", "template"]);
  assert.equal((await readHarvest(copied)).rules.name, h.rules.name);
  assert.equal((await readHarvest(game.actors[0])).rules.name, h.rules.name);
  assert.deepEqual((await readHarvest()).rules, defaultRules());
});

for (const failure of ["read", "save", "verify", "missing"]) {
  test(`a failed migration keeps the source compendium (${failure})`, async () => {
    const h = harness({ legacy: true });
    if (failure === "read") h.pack.getDocuments = async () => { throw new Error("Disk unavailable"); };
    if (failure === "save") h.settings.set = async () => { throw new Error("Disk unavailable"); };
    if (failure === "verify") h.settings.set = async () => ({});
    if (failure === "missing") h.records.shift();
    await assert.rejects(initializeStorage());
    assert.equal(h.deleted(), 0);
    assert.equal(game.packs.size, 1);
  });
}

test("migration preserves corrupt values for validation and allows explicit progress repair", async () => {
  const h = harness({ legacy: true });
  h.state.harvests = -1;
  await initializeStorage();
  assert.equal(h.data().states[h.node.uuid].harvests, -1);
  await assert.rejects(readHarvest(h.node), /invalid/);
  await resetProgress(h.node);
  assert.deepEqual((await readHarvest(h.node)).state, defaultState());
  assert.equal(h.deleted(), 1);
});

test("failed legacy cleanup retries on the next load without overwriting newer progress", async () => {
  const h = harness({ legacy: true });
  const remove = h.pack.deleteCompendium;
  h.pack.deleteCompendium = async () => { throw new Error("Deletion unavailable"); };
  const warn = console.warn;
  console.warn = () => {};
  try { await initializeStorage(); } finally { console.warn = warn; }
  assert.equal(h.notices.length, 1);
  const next = { ...h.state, harvests: 3 };
  await writeState(h.node, next);
  h.pack.deleteCompendium = remove;
  game.settings = { ...h.settings }; // A reconnect creates a new settings service.
  await initializeStorage();
  assert.deepEqual((await readHarvest(h.node)).state, next);
  assert.equal(h.events.filter(event => event === "read-pack").length, 3);
  assert.equal(h.deleted(), 1);
});

test("fresh worlds save without creating documents or packs, and repeated saves do not accumulate recipes", async () => {
  const h = harness();
  await initializeStorage();
  assert.equal(h.writes.length, 0);
  for (let count = 0; count < 10; count++) await saveRules(h.node, { ...h.rules, dc: 10 + count });
  assert.equal(Object.keys(h.data().recipes).length, 1);
  assert.equal((await readHarvest(h.node)).rules.dc, 19);
  assert.equal(game.packs.size, 0);
});

test("shared recipes survive edits and are removed only after their final reference is removed", async () => {
  const h = harness({ legacy: true });
  const copied = h.token("copy", { recipe: "oldRecipe" });
  h.scene.tokens.push(copied);
  await initializeStorage();
  await saveRules(h.node, { ...h.rules, name: "New Herb" });
  assert.equal(Object.keys(h.data().recipes).length, 2);
  assert.equal((await readHarvest(copied)).rules.name, "Hidden Herb");
  await removeHarvest(copied);
  assert.equal(Object.keys(h.data().recipes).length, 1);
  await removeHarvest(h.node);
  assert.deepEqual(h.data(), { version: 1, recipes: {}, states: {}, legacyDigest: h.data().legacyDigest });
});

test("concurrent saves and state writes on different nodes preserve every update", async () => {
  const h = harness();
  const nodes = Array.from({ length: 10 }, (_, index) => h.token(`node${index}`));
  h.scene.tokens.push(...nodes);
  const save = h.settings.set;
  h.settings.set = async (...args) => { await new Promise(resolve => setImmediate(resolve)); return save(...args); };
  await Promise.all(nodes.map((node, index) => saveRules(node, { ...h.rules, dc: index + 1 })));
  await Promise.all(nodes.map((node, index) => writeState(node, { ...defaultState(), harvests: index + 1 })));
  for (const [index, node] of nodes.entries()) {
    const saved = await readHarvest(node);
    assert.equal(saved.rules.dc, index + 1);
    assert.equal(saved.state.harvests, index + 1);
  }
});

test("failed configuration updates preserve the old recipe and remove the abandoned replacement", async () => {
  const h = harness();
  await saveRules(h.node, h.rules);
  h.node.update = async () => { throw new Error("Token update prevented"); };
  await assert.rejects(saveRules(h.node, { ...h.rules, dc: 20 }), /prevented/);
  assert.equal(Object.keys(h.data().recipes).length, 1);
  assert.equal((await readHarvest(h.node)).rules.dc, h.rules.dc);
});

test("world defaults and actor templates retain inheritance, disable/remove and replacement behavior", async () => {
  const h = harness();
  await saveRules(null, h.rules);
  assert.equal((await readHarvest(h.node)).rules.name, h.rules.name);
  assert.equal((await readHarvest(h.node)).enabled, false);
  const prototype = h.token("prototype");
  const actor = { documentName: "Actor", prototypeToken: prototype };
  game.actors.push(actor);
  await saveRules(actor, { ...h.rules, defeatedOnly: true, lootMode: true }, { enabled: false });
  assert.equal((await readHarvest(actor)).enabled, false);
  assert.equal(prototype.getFlag(ID, "defeatedOnly"), true);
  assert.equal(prototype.getFlag(ID, "lootMode"), true);
  await removeHarvest(actor);
  assert.equal((await readHarvest(actor)).rules.defeatedOnly, false);
  await removeHarvest(null);
  assert.deepEqual((await readHarvest()).rules, defaultRules());
  assert.deepEqual(h.data().recipes, {});
});

test("a vetoed default reference change is reported without replacing existing defaults", async () => {
  const h = harness();
  await saveRules(null, h.rules);
  const save = h.settings.set;
  h.settings.set = async (id, key, value) => key === DEFAULT_RECIPE ? h.values.get(key) : save(id, key, value);
  await assert.rejects(saveRules(null, { ...h.rules, dc: 20 }), /defaults/);
  assert.equal((await readHarvest()).rules.dc, h.rules.dc);
  assert.equal(Object.keys(h.data().recipes).length, 1);
});

test("reset repairs corrupt progress; deletion cleans orphan progress and recipes", async () => {
  const h = harness();
  await saveRules(h.node, h.rules);
  h.data().states[h.node.uuid] = { ...defaultState(), harvests: -1 };
  await assert.rejects(readHarvest(h.node), /invalid/);
  await resetProgress(h.node);
  assert.deepEqual((await readHarvest(h.node)).state, defaultState());
  const before = h.writes.length;
  await resetProgress(h.node);
  assert.equal(h.writes.length, before);
  h.scene.tokens.length = 0;
  await cleanDeletedHarvest(h.node);
  assert.deepEqual(h.data(), { version: 1, recipes: {}, states: {} });
});

test("player storage access is rejected and secondary GMs route operations through the active GM", async () => {
  const h = harness();
  game.user.isGM = false;
  await assert.rejects(readHarvest(h.node), /Only a GM/);
  await assert.rejects(saveRules(h.node, h.rules), /Only a GM/);
  game.user.isGM = true;
  game.users.activeGM.isSelf = false;
  const calls = [];
  setStorageTransport(async (...args) => { calls.push(args); return "remote result"; });
  assert.equal(await readHarvest(h.node), "remote result");
  await saveRules(h.node, h.rules);
  assert.deepEqual(calls.map(([action, uuid]) => [action, uuid]), [["read", h.node.uuid], ["save", h.node.uuid]]);
  assert.equal(h.writes.length, 0);
});

for (const value of [null, [], { recipes: { existing: {} } }, { version: 1, recipes: [], states: {} },
  { version: 2, recipes: {}, states: {} }, JSON.parse('{"version":1,"recipes":{"__proto__":{}},"states":{}}')]) {
  test(`invalid or unversioned storage is preserved instead of being overwritten (${JSON.stringify(value)})`, async () => {
    const h = harness({ legacy: true });
    h.values.set(STORAGE, value);
    await assert.rejects(saveRules(h.node, h.rules));
    assert.deepEqual(h.data(), value);
    assert.equal(h.writes.length, 0);
    assert.equal(h.deleted(), 0);
  });
}

test("incomplete world collections cannot trigger pruning or migration cleanup", async () => {
  const h = harness({ legacy: true });
  game.scenes = undefined;
  await assert.rejects(initializeStorage(), /not ready/);
  assert.equal(h.writes.length, 0);
  assert.equal(h.deleted(), 0);
});

test("queued storage mutations stop if this client loses GM authority", async () => {
  const h = harness();
  const save = saveRules(h.node, h.rules);
  game.users.activeGM.isSelf = false;
  await assert.rejects(save, /active GM changed/);
  assert.equal(h.writes.length, 0);
  assert.equal(h.node.getFlag(ID, "recipe"), undefined);
});

test("losing authority during migration cannot persist data or delete the compendium", async () => {
  const h = harness({ legacy: true });
  h.pack.getDocuments = async () => { game.users.activeGM.isSelf = false; return h.records; };
  await assert.rejects(initializeStorage(), /active GM changed/);
  assert.equal(h.writes.length, 0);
  assert.equal(h.deleted(), 0);
});

test("a GM handoff after a recipe write prevents pointer changes and leaves recoverable data", async () => {
  const h = harness();
  const save = h.settings.set;
  h.settings.set = async (...args) => { const result = await save(...args); game.users.activeGM.isSelf = false; return result; };
  await assert.rejects(saveRules(h.node, h.rules), /active GM changed/);
  assert.equal(h.node.getFlag(ID, "recipe"), undefined);
  assert.equal(h.writes.length, 1);
  game.users.activeGM.isSelf = true;
  game.settings = { ...h.settings, set: save };
  await initializeStorage();
  assert.deepEqual(h.data().recipes, {});
});

test("migration keeps the source when it changes between import and cleanup", async () => {
  const h = harness({ legacy: true });
  const save = h.settings.set;
  h.settings.set = async (...args) => { const result = await save(...args); h.rules.dc = 20; return result; };
  const warn = console.warn; console.warn = () => {};
  try { await initializeStorage(); } finally { console.warn = warn; }
  assert.equal(h.deleted(), 0);
  assert.equal(h.notices.length, 1);
  assert.equal((await readHarvest(h.node)).rules.dc, 12);
  assert.equal(h.rules.dc, 20);
});

test("migration refuses unrelated journal content and conflicting progress records", async () => {
  for (const extra of [
    { id: "unrelated", name: "Notes", getFlag: () => undefined },
    { id: "withPages", name: "Notes", pages: { size: 1 }, getFlag: (_id, key) => key === "rules" ? defaultRules() : undefined },
    { id: "conflicting", name: "Scene.scene.Token.node", getFlag: (_id, key) => key === "state" ? defaultState() : undefined }
  ]) {
    const h = harness({ legacy: true });
    h.records.push(extra);
    await assert.rejects(initializeStorage(), /unrelated|conflicting/);
    assert.equal(h.writes.length, 0);
    assert.equal(h.deleted(), 0);
  }
});

test("state writes compare expected progress within the storage queue", async () => {
  const h = harness();
  await saveRules(h.node, h.rules);
  const options = { expected: defaultState(), recipe: h.node.getFlag(ID, "recipe") };
  const next = { ...defaultState(), harvests: 1 };
  const results = await Promise.allSettled([writeState(h.node, next, options), writeState(h.node, next, options)]);
  assert.equal(results.filter(result => result.status === "fulfilled").length, 1);
  assert.equal(results.filter(result => result.status === "rejected").length, 1);
  assert.equal((await readHarvest(h.node)).state.harvests, 1);
});

test("recipe allocation has a bounded failure when the ID generator collides", async () => {
  const h = harness();
  await saveRules(h.node, h.rules);
  foundry.utils.randomID = () => h.node.getFlag(ID, "recipe");
  const before = h.writes.length;
  await assert.rejects(saveRules(h.node, h.rules), /unique harvest recipe ID/);
  assert.equal(h.writes.length, before);
});

test("unsafe JSON is rejected before a storage write can silently change it", async () => {
  const h = harness();
  h.values.set(STORAGE, { version: 1, recipes: {}, states: {}, unexpected: NaN });
  await assert.rejects(saveRules(h.node, h.rules), /invalid JSON/);
  assert.equal(Number.isNaN(h.data().unexpected), true);
  assert.equal(h.writes.length, 0);
});

test("descriptions pass through Foundry's sanitizer when saving and reading legacy rules", async () => {
  const h = harness();
  const unsafe = '<p>Herbs</p><script>unsafe()</script>';
  const clean = '<p>Herbs</p>';
  foundry.utils.cleanHTML = html => { assert.equal(html, unsafe); return clean; };
  await saveRules(h.node, { ...h.rules, description: unsafe });
  assert.equal(Object.values(h.data().recipes)[0].description, clean);
  Object.values(h.data().recipes)[0].description = unsafe;
  assert.equal((await readHarvest(h.node)).rules.description, clean);
});

test("null progress requires an explicit reset instead of silently restoring harvest attempts", async () => {
  const h = harness();
  await saveRules(h.node, h.rules);
  h.data().states[h.node.uuid] = null;
  await assert.rejects(readHarvest(h.node), /invalid/);
  await resetProgress(h.node);
  assert.deepEqual((await readHarvest(h.node)).state, defaultState());
});

test("read results cannot mutate the underlying rules or progress", async () => {
  const h = harness();
  await saveRules(h.node, h.rules);
  await writeState(h.node, { ...defaultState(), harvests: 1 });
  const result = await readHarvest(h.node);
  result.rules.base.items[0].quantity = 999;
  result.state.harvests = 0;
  const next = await readHarvest(h.node);
  assert.equal(next.rules.base.items[0].quantity, 3);
  assert.equal(next.state.harvests, 1);
});

