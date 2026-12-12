import test from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { grantInventory, prepareInventory, applyInventory } from "../scripts/inventory.mjs";
import { gridDistance, inRange } from "../scripts/interaction.mjs";
import { renderRewardPreview } from "../scripts/preview.mjs";
import { collectRewards, revealedItem, rewardPreview } from "../scripts/rewards.mjs";

const clone = structuredClone;
globalThis.foundry = { utils: { deepClone: clone }, applications: { api: { ApplicationV2: class {} } } };
globalThis.CONST = { DOCUMENT_OWNERSHIP_LEVELS: { NONE: 0, LIMITED: 1, OBSERVER: 2, OWNER: 3 } };
const source = (overrides = {}) => ({ _id: "source", name: "Herb", type: "loot", img: "herb.png",
  system: { quantity: 40, container: null, description: { value: "Fresh" } }, effects: [], ...overrides });
const doc = (data, id = data._id) => ({ id, uuid: `Actor.recipient.Item.${id}`, system: data.system,
  toObject: () => clone(data) });
function recipient(data = []) {
  const items = data.map(d => doc(clone(d)));
  items.get = id => items.find(item => item.id === id);
  return { items, updates: [], creates: [],
    async updateEmbeddedDocuments(type, updates, options) {
      assert.equal(type, "Item");
      this.updates.push({ updates, options });
      return updates.map(update => {
        const item = items.get(update._id);
        item.system.quantity = update["system.quantity"];
        return item;
      });
    },
    async createEmbeddedDocuments(type, data, options) {
      assert.equal(type, "Item");
      this.creates.push({ data, options });
      return data.map(d => { const item = doc(clone(d), `new${items.length}`); items.push(item); return item; });
    }
  };
}

test("native delivery uses reward units, updates matching stacks and preserves source data", async () => {
  const data = source();
  const actor = recipient([source({ _id: "existing", system: { ...data.system, quantity: 3 } })]);
  const receipt = await grantInventory([{ item: doc(data), quantity: 4 }], actor, "attempt");
  assert.equal(actor.items[0].system.quantity, 7);
  assert.equal(actor.creates.length, 0);
  assert.deepEqual(receipt, [{ name: "Herb", img: "herb.png", quantity: 4, uuid: "Actor.recipient.Item.existing" }]);
  assert.equal(actor.updates[0].options.harvestInteractionId, "attempt");
  assert.equal(data.system.quantity, 40);
});

test("compendium provenance, sheet selection and artwork differences do not split identical inventory items", async () => {
  const data = source({ flags: { dnd5e: { sourceId: "Compendium.dnd5e.items.Item.herb" } } });
  const actor = recipient([source({ _id: "existing", img: "custom-herb.webp", flags: {
    core: { sourceId: "Compendium.dnd5e.items.Item.herb", sheetClass: "custom.Sheet" }
  }, _stats: { compendiumSource: "Compendium.dnd5e.items.Item.herb", modifiedTime: 123 },
    system: { ...data.system, quantity: 3 } })]);
  await grantInventory([{ item: doc(data), quantity: 4 }], actor);
  assert.equal(actor.items.length, 1);
  assert.equal(actor.items[0].system.quantity, 7);
  assert.equal(actor.creates.length, 0);
});

test("equipped and attuned items receive additional units without changing their inventory state", async () => {
  const data = source({ system: { ...source().system, equipped: false, attuned: false, attunement: "required" } });
  const actor = recipient([source({ _id: "existing", system: { ...data.system, quantity: 2, equipped: true, attuned: true } })]);
  await grantInventory([{ item: doc(data), quantity: 3 }], actor);
  assert.equal(actor.items.length, 1);
  assert.equal(actor.items[0].system.quantity, 5);
  assert.equal(actor.items[0].system.equipped, true);
  assert.equal(actor.items[0].system.attuned, true);
});

test("D&D's generated identifier does not split a copied compendium item", async () => {
  const data = source({ system: { ...source().system, identifier: "" } });
  const reward = { ...doc(data), identifier: "herb" };
  const actor = recipient([source({ _id: "existing", system: { ...data.system, identifier: "herb", quantity: 3 } })]);
  await grantInventory([{ item: reward, quantity: 2 }], actor);
  assert.equal(actor.items.length, 1);
  assert.equal(actor.items[0].system.quantity, 5);
});

test("permanent effect timestamps do not split stacks; active timers are kept separate", async () => {
  for (const seconds of [null, 60]) {
    const data = source({ effects: [{ _id: "effect", name: "Remedy", transfer: true, duration: { seconds }, start: { time: 0 } }] });
    const existing = structuredClone(data);
    existing._id = "existing";
    existing.effects[0].start.time = 100;
    const actor = recipient([existing]);
    await grantInventory([{ item: doc(data), quantity: 2 }], actor);
    assert.equal(actor.items.length, seconds ? 2 : 1);
  }
});

test("copied effects and activities match despite regenerated IDs and self-referencing origins", async () => {
  const data = (id, effectId, activityId) => source({ _id: id,
    effects: [{ _id: effectId, origin: `Actor.recipient.Item.${id}`, name: "Herbal Remedy", transfer: true,
      changes: [{ key: "system.bonuses.abilities.save", value: "1", mode: 2 }] }],
    system: { ...source().system, activities: { [activityId]: { _id: activityId, type: "heal", effects: [{ _id: effectId }],
      consumption: { targets: [{ target: activityId, type: "activityUses", value: "1" }] } } } } });
  const reward = data("source", "sourceEffect", "sourceActivity");
  const inventory = data("existing", "existingEffect", "existingActivity");
  inventory.effects[0]._stats = { compendiumSource: "Compendium.items.herb.ActiveEffect.sourceEffect" };
  const actor = recipient([inventory]);
  await grantInventory([{ item: doc(reward), quantity: 2 }], actor);
  assert.equal(actor.items.length, 1);
  assert.equal(actor.items[0].system.quantity, 42);
  assert.equal(reward.effects[0]._id, "sourceEffect");
  assert.equal(inventory.effects[0]._id, "existingEffect");
});

test("changed mechanics, charges, identification and meaningful flags keep distinct stacks", async () => {
  const data = source({ system: { ...source().system, identified: true, rarity: "common",
    attunement: "", uses: { spent: 0, max: "3" } }, flags: { custom: { variant: "normal" } } });
  const variants = [
    { ...data, system: { ...data.system, rarity: "rare" } },
    { ...data, system: { ...data.system, attunement: "required" } },
    { ...data, system: { ...data.system, identified: false } },
    { ...data, system: { ...data.system, uses: { spent: 1, max: "3" } } },
    { ...data, flags: { custom: { variant: "enchanted" } } },
    { ...data, effects: [{ name: "Enchantment", changes: [{ key: "system.bonus", value: "2" }] }] }
  ];
  for (const variant of variants) {
    const actor = recipient([{ ...variant, _id: "existing" }]);
    await grantInventory([{ item: doc(data), quantity: 2 }], actor);
    assert.equal(actor.items.length, 2);
    assert.equal(actor.items[1].system.quantity, 2);
  }
});

test("repeated compendium deliveries reuse one stack and reject quantity overflow before writes", async () => {
  const data = source({ flags: { core: { sourceId: "Compendium.items.herb" } } });
  const actor = recipient();
  await grantInventory([{ item: doc(data), quantity: 2 }], actor);
  await grantInventory([{ item: doc(data), quantity: 3 }], actor);
  assert.equal(actor.items.length, 1);
  assert.equal(actor.items[0].system.quantity, 5);
  const full = recipient([source({ _id: "existing", system: { ...data.system, quantity: Number.MAX_SAFE_INTEGER } })]);
  await assert.rejects(grantInventory([{ item: doc(data), quantity: 1 }], full), /numeric range/);
  assert.equal(full.updates.length, 0);
  assert.equal(full.creates.length, 0);
});

test("new reward stacks coalesce within a delivery and discard source document placement", async () => {
  const data = source({ folder: "folder", ownership: { player: 3 }, system: { ...source().system, container: "old-bag" } });
  const actor = recipient();
  await grantInventory([{ item: doc(data), quantity: 2 }, { item: doc(data), quantity: 3 }], actor);
  assert.equal(actor.items.length, 1);
  assert.equal(actor.items[0].system.quantity, 5);
  const created = actor.creates[0].data[0];
  assert.equal(created.system.container, null);
  for (const key of ["_id", "folder", "ownership"]) assert.equal(Object.hasOwn(created, key), false);
  assert.equal(data.system.container, "old-bag");
});

test("ordinary descriptions and flags are not rewritten as embedded document references", async () => {
  for (const flags of [false, true]) {
    const data = (id, effectId) => source({ _id: id, effects: [{ _id: effectId, name: "Effect" }],
      ...(flags ? { flags: { custom: { label: `Actor.recipient.Item.${id}` } } }
        : { system: { ...source().system, description: { value: effectId } } }) });
    const actor = recipient([data("existing", "existingEffect")]);
    await grantInventory([{ item: doc(data("source", "sourceEffect")), quantity: 2 }], actor);
    assert.equal(actor.items.length, 2);
  }
});

test("foreign effect origins remain distinct even when their IDs resemble owned effects", async () => {
  const data = (id, effectId) => source({ _id: id, effects: [{ _id: effectId, name: "Effect",
    origin: `Actor.other.Item.foreign.ActiveEffect.${effectId}` }] });
  const actor = recipient([data("existing", "existingEffect")]);
  await grantInventory([{ item: doc(data("source", "sourceEffect")), quantity: 2 }], actor);
  assert.equal(actor.items.length, 2);
});

test("activity insertion order and regenerated IDs do not split equivalent item mechanics", async () => {
  const data = (id, reverse) => {
    const activities = [
      [`${id}Heal`, { _id: `${id}Heal`, name: "Heal", type: "heal", consumption: { targets: [{ type: "activityUses", target: `${id}Heal`, value: "1" }] } }],
      [`${id}Save`, { _id: `${id}Save`, name: "Save", type: "save", consumption: { targets: [{ type: "activityUses", target: `${id}Heal`, value: "2" }] } }]
    ];
    return source({ _id: id, system: { ...source().system, activities: Object.fromEntries(reverse ? activities.reverse() : activities) } });
  };
  const actor = recipient([data("existing", true)]);
  await grantInventory([{ item: doc(data("source", false)), quantity: 2 }], actor);
  assert.equal(actor.items.length, 1);
});

test("delivery plans are read-only, recipient-bound and cannot be replayed", async () => {
  const actor = recipient();
  const plan = prepareInventory([{ item: doc(source()), quantity: 2 }], actor);
  assert.equal(actor.items.length, 0);
  assert.equal(actor.creates.length, 0);
  await assert.rejects(applyInventory(plan, recipient(), "wrong-recipient"), /invalid/);
  await applyInventory(plan, actor, "first");
  await assert.rejects(applyInventory(plan, actor, "retry"), /already been used/);
  assert.equal(actor.items.length, 1);
  assert.equal(actor.items[0].system.quantity, 2);
});

test("inventory changes after preflight cannot overwrite quantities or introduce duplicate stacks", async () => {
  const actor = recipient([source({ _id: "existing" })]);
  const plan = prepareInventory([{ item: doc(source()), quantity: 2 }], actor);
  actor.items[0].system.quantity = 100;
  await assert.rejects(applyInventory(plan, actor), /inventory changed/);
  assert.equal(actor.items[0].system.quantity, 100);
  assert.equal(actor.updates.length, 0);
  const empty = recipient();
  const create = prepareInventory([{ item: doc(source()), quantity: 2 }], empty);
  empty.items.push(doc(source({ _id: "added" })));
  await assert.rejects(applyInventory(create, empty), /inventory changed/);
  assert.equal(empty.creates.length, 0);
});

test("a failed inventory operation consumes its plan instead of permitting a duplicate retry", async () => {
  const actor = recipient();
  const plan = prepareInventory([{ item: doc(source()), quantity: 2 }], actor);
  actor.createEmbeddedDocuments = async () => { throw new Error("Connection lost"); };
  await assert.rejects(applyInventory(plan, actor), /Connection lost/);
  await assert.rejects(applyInventory(plan, actor), /already been used/);
});

test("items copied through several sources retain matching effect origins without changing their source", async () => {
  const ancestor = "Item.ancestor";
  const data = source({ _stats: { duplicateSource: ancestor }, effects: [{ _id: "effect", name: "Effect", origin: ancestor }] });
  const existing = structuredClone(data); existing._id = "existing";
  const actor = recipient([existing]);
  await grantInventory([{ item: doc(data), quantity: 2 }], actor);
  assert.equal(actor.items.length, 1);
  const fresh = recipient();
  await grantInventory([{ item: doc(data), quantity: 2 }], fresh);
  await grantInventory([{ item: doc(data), quantity: 3 }], fresh);
  assert.equal(fresh.items.length, 1);
  assert.equal(fresh.items[0].system.quantity, 5);
  assert.equal(data.effects[0].origin, ancestor);
  assert.equal(data._stats.duplicateSource, ancestor);
});

test("duplicate or malformed hook responses are rejected even when document counts match", async () => {
  const actor = recipient();
  const create = actor.createEmbeddedDocuments;
  actor.createEmbeddedDocuments = async (...args) => { const result = await create.apply(actor, args); return [result[0], result[0]]; };
  await assert.rejects(grantInventory([{ item: doc(source({ type: "feat", system: {} })), quantity: 2 }], actor), /prevented or changed/);
  assert.equal(actor.items.length, 2);
});

test("different mechanics and items inside containers are kept separate", async () => {
  const actor = recipient([
    source({ _id: "inside", system: { ...source().system, container: "bag" } }),
    source({ _id: "altered", system: { ...source().system, description: { value: "Changed" } } })
  ]);
  await grantInventory([{ item: doc(source()), quantity: 2 }], actor);
  assert.equal(actor.items.length, 3);
  assert.equal(actor.items[2].system.quantity, 2);
});

test("containers and items without quantity fields are delivered as distinct documents", async () => {
  for (const data of [source({ type: "container" }), source({ type: "feat", system: {} })]) {
    const actor = recipient();
    const receipts = await grantInventory([{ item: doc(data), quantity: 3 }], actor);
    assert.equal(actor.items.length, 3);
    assert.equal(new Set(actor.items.map(item => item.id)).size, 3);
    assert.equal(receipts[0].quantity, 3);
    for (const item of actor.items) assert.equal(item.system.quantity, data.type === "container" ? 1 : undefined);
  }
});

test("empty grants do nothing; invalid quantities and hook-vetoed writes report failure", async () => {
  const actor = recipient();
  assert.deepEqual(await grantInventory([], actor), []);
  for (const quantity of [0, -1, 1.5, Infinity, Number.MAX_SAFE_INTEGER + 1]) {
    await assert.rejects(grantInventory([{ item: doc(source()), quantity }], actor));
  }
  actor.createEmbeddedDocuments = async () => [];
  await assert.rejects(grantInventory([{ item: doc(source()), quantity: 2 }], actor), /prevented/);
  const stacked = recipient([source({ _id: "existing" })]);
  stacked.updateEmbeddedDocuments = async () => [];
  await assert.rejects(grantInventory([{ item: doc(source()), quantity: 2 }], stacked), /prevented/);
});

test("distance keeps edge-based behavior for overlap, adjacency, size and scene boundaries", () => {
  const scene = { id: "scene", grid: { size: 100 } };
  const token = (x, y, width = 100, height = 100) => ({ x, y, parent: scene, getSize: () => ({ width, height }) });
  const origin = token(0, 0);
  for (const [other, expected] of [[token(0, 0), 1], [token(100, 0), 1], [token(200, 0), 2],
    [token(200, 200), 2], [token(300, 0), 3], [token(-200, 0, 200), 1]]) {
    assert.equal(gridDistance(origin, other), expected);
    assert.equal(gridDistance(other, origin), expected);
  }
  assert.equal(gridDistance(origin, { ...origin, parent: { id: "other" } }), Infinity);
  assert.equal(inRange(origin, token(1000, 0), 2, { isGM: true }), true);
  assert.equal(inRange(origin, token(300, 0), 2, { isGM: false }), false);
});

test("previews isolate ownership and use only the module's setting for modern and legacy sheets", async () => {
  const data = source({ ownership: { default: 3, stranger: 3 } });
  let snapshot;
  let previewOptions;
  let renderArgs;
  globalThis.game = { user: { id: "player" }, settings: { get(namespace, key) {
    assert.equal(namespace, "harvester-scavenger"); assert.equal(key, "previewPermission"); return 2;
  } } };
  for (const modern of [true, false]) {
    const sheet = modern ? new foundry.applications.api.ApplicationV2() : { options: {} };
    sheet.render = (...args) => { renderArgs = args; };
    globalThis.CONFIG = { Item: { documentClass: class {
      constructor(data, options) { snapshot = data; previewOptions = options; this.sheet = sheet; }
    } } };
    await renderRewardPreview(data);
    assert.deepEqual(snapshot.ownership, { default: 0, player: 2 });
    assert.equal(snapshot._id, undefined);
    assert.equal(previewOptions.temporary, true);
    assert.equal(renderArgs[modern ? 0 : 1].editable, false);
    assert.equal(renderArgs[modern ? 0 : 1].submitOnChange, false);
  }
  assert.deepEqual(data.ownership, { default: 3, stranger: 3 });
  game.settings.get = () => 3; // Invalid settings never grant owner access.
  await renderRewardPreview(data);
  assert.equal(snapshot.ownership.player, 2);
  game.settings.get = () => 1;
  await renderRewardPreview(data);
  assert.equal(snapshot.ownership.player, 1);
});

test("direct and table rewards combine and multiply before native delivery", async () => {
  const herb = { ...doc(source(), "herb"), documentName: "Item" };
  const result = { id: "result", name: "Herb", documentUuid: "Item.herb", range: [1, 20] };
  const results = [result]; results.get = id => results.find(result => result.id === id);
  const table = { name: "Plants", documentName: "RollTable", results, roll: async () => ({ results }) };
  globalThis.fromUuid = async uuid => ({ "Item.herb": herb, "RollTable.plants": table })[uuid];
  const base = { items: [{ uuid: "Item.herb", quantity: 2 }], tables: [{ uuid: "RollTable.plants", quantity: 2 }] };
  const rewards = await collectRewards([base], 2);
  assert.equal(rewards[0].quantity, 8);
  const actor = recipient();
  assert.equal((await grantInventory(rewards, actor))[0].quantity, 8);
  const rules = { base, revealItems: true, revealTables: true };
  const preview = await rewardPreview(rules);
  assert.equal(preview.tables[0].results[0].previewKey, "table:0:result");
  assert.equal(await revealedItem(rules, "table:0:result"), herb);
  assert.equal(await revealedItem({ ...rules, revealTables: false }, "table:0:result"), null);
  assert.equal(await revealedItem({ ...rules, revealItems: false }, "item:0"), null);
});

test("module manifest declares its runtime files and required modules", async () => {
  const manifest = JSON.parse(await readFile(new URL("../module.json", import.meta.url)));
  assert.deepEqual(manifest.relationships.requires.map(entry => entry.id), ["lib-wrapper", "socketlib"]);
  assert.equal(manifest.relationships.systems[0].id, "dnd5e");
  for (const file of [...manifest.esmodules, ...manifest.styles]) {
    assert.ok((await readFile(new URL(`../${file}`, import.meta.url))).length, file);
  }
});
