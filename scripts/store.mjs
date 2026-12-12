import { ID, defaultRules, defaultState, validateRules, validateState, RuleValidationError } from "./rules.mjs";
import { stableStringify, isPlainObject, assertJSONData, dataChecksum } from "./data.mjs";
import { authorityGuard } from "./runtime.mjs";

export const DEFAULT_RECIPE = "defaultRecipe";
export const STORAGE = "harvestData";
const LEGACY_PACK = "world.harvester-scavenger-data";
let storageQueue = Promise.resolve();
const initialized = new WeakSet();
let storageTransport;

export function setStorageTransport(transport) {
  storageTransport = transport;
}

// All writes share a queue: independent nodes must not overwrite one another's
// progress when updating the same compact world setting.
function withStorage(task, action, subject = null, args = []) {
  if (!game.user.isGM) return Promise.reject(new Error("Only a GM can read harvest configuration."));
  if (game.users?.activeGM && !game.users.activeGM.isSelf) {
    if (!storageTransport) return Promise.reject(new Error("The harvest service is still starting. Please try again shortly."));
    return storageTransport(action, subject?.uuid ?? null, args);
  }
  const guard = authorityGuard();
  const result = storageQueue.then(async () => {
    guard();
    const data = await initializeData(guard, action !== "read");
    guard();
    return task(data, guard);
  });
  storageQueue = result.catch(() => {});
  return result;
}

const emptyData = () => ({ version: 1, recipes: {}, states: {} });
const copy = value => foundry.utils.deepClone(value);
const savedState = (data, uuid) => Object.hasOwn(data.states, uuid) ? data.states[uuid] : defaultState();
const same = (a, b) => stableStringify(a) === stableStringify(b);

function validateData(data) {
  if (!isPlainObject(data)) throw new Error("The saved harvest data is invalid.");
  if (!Object.keys(data).length) return;
  if (data.version !== 1) throw new Error("The saved harvest storage version is missing or unsupported.");
  if (!isPlainObject(data.recipes) || !isPlainObject(data.states)
    || Object.keys(data.recipes).some(key => !/^[\w-]{1,128}$/.test(key) || ["__proto__", "prototype", "constructor"].includes(key))
    || Object.keys(data.states).some(key => !/^Scene\.[\w-]+\.Token\.[\w-]+$/.test(key))
    || data.legacyDigest !== undefined && !/^[a-f0-9]{32}$/.test(data.legacyDigest)) {
    throw new Error("The saved harvest data is invalid.");
  }
}

async function persist(data, guard) {
  guard();
  validateData(data);
  assertJSONData(data);
  const saved = await game.settings.set(ID, STORAGE, copy(data));
  guard();
  if (!same(saved, data) || !same(game.settings.get(ID, STORAGE), data)) {
    throw new Error("Could not verify the saved harvest data.");
  }
}

function references() {
  if (!game.actors?.[Symbol.iterator] || !game.scenes?.[Symbol.iterator]) {
    throw new Error("World documents are not ready. Harvest data has been kept.");
  }
  const recipes = new Set([getRecipeId()]);
  const tokens = new Set();
  for (const actor of game.actors) recipes.add(getRecipeId(actor));
  for (const scene of game.scenes) {
    if (!scene.tokens?.[Symbol.iterator]) throw new Error("Scene tokens are not ready. Harvest data has been kept.");
    for (const token of scene.tokens) {
      recipes.add(getRecipeId(token));
      tokens.add(token.uuid);
    }
  }
  recipes.delete("");
  recipes.delete(undefined);
  recipes.delete(null);
  return { recipes, tokens };
}

function prune(data) {
  const { recipes, tokens } = references();
  for (const id of Object.keys(data.recipes)) if (!recipes.has(id)) delete data.recipes[id];
  for (const uuid of Object.keys(data.states)) if (!tokens.has(uuid)) delete data.states[uuid];
}

async function legacySnapshot(pack, guard) {
  const records = await pack.getDocuments();
  guard();
  const snapshot = records.map(record => {
    const rules = record.getFlag(ID, "rules");
    const state = record.getFlag(ID, "state");
    if ((rules === undefined && state === undefined) || record.pages?.size || record.pages?.length) {
      throw new Error("The old harvest compendium contains unrelated records and has been kept.");
    }
    return { id: record.id, name: record.name ?? "",
      ...(rules !== undefined ? { rules: copy(rules) } : {}), ...(state !== undefined ? { state: copy(state) } : {}) };
  }).sort((a, b) => a.id.localeCompare(b.id));
  assertJSONData(snapshot);
  const digest = dataChecksum(snapshot);
  guard();
  return { snapshot, digest };
}

async function initializeData(guard, writable) {
  const stored = game.settings.get(ID, STORAGE);
  validateData(stored);
  // Reads return validated copies of the requested rules and state below;
  // cloning every other node is unnecessary on each appearance/window refresh.
  if (initialized.has(game.settings)) return stored.version === 1 ? writable ? copy(stored) : stored : emptyData();
  let data = copy(stored);
  // Never prune against partially loaded world collections.
  references();
  const pack = game.packs?.get(LEGACY_PACK);
  if (data.version !== 1) data = emptyData();
  let legacy;
  if (pack && !data.legacyDigest) {
    legacy = await legacySnapshot(pack, guard);
    const importedStates = new Map();
    for (const record of legacy.snapshot) {
      if (Object.hasOwn(record, "rules") && !Object.hasOwn(data.recipes, record.id)) {
        Object.defineProperty(data.recipes, record.id, { value: record.rules, enumerable: true, writable: true, configurable: true });
      }
      if (Object.hasOwn(record, "state")) {
        if (importedStates.has(record.name) && !same(importedStates.get(record.name), record.state)) {
          throw new Error("The old harvest compendium contains conflicting progress records and has been kept.");
        }
        importedStates.set(record.name, record.state);
      }
    }
    for (const [uuid, state] of importedStates) if (!Object.hasOwn(data.states, uuid)) {
      Object.defineProperty(data.states, uuid, { value: state, enumerable: true, writable: true, configurable: true });
    }
    prune(data);
    for (const id of references().recipes) {
      if (!Object.hasOwn(data.recipes, id)) throw new Error("A saved harvest configuration is missing from the old compendium.");
    }
    data.legacyDigest = legacy.digest;
    await persist(data, guard);
  }
  if (pack) {
    // Re-read after saving. Only remove the exact source whose import completed;
    // changes to the old pack must never be silently discarded during cleanup.
    try {
      const current = await legacySnapshot(pack, guard);
      if (current.digest !== data.legacyDigest || !same(game.settings.get(ID, STORAGE), data)) {
        throw new Error("The old harvest compendium changed after migration and has been kept.");
      }
      guard();
      await pack.deleteCompendium();
      guard();
      if (game.packs.get(LEGACY_PACK) === pack) throw new Error("The old compendium deletion was prevented.");
    } catch (error) {
      guard();
      console.warn(`${ID} | Harvest data migrated, but the old compendium could not be removed`, error);
      ui.notifications.warn("Harvest data migrated. The old data compendium was kept because cleanup could not be verified; cleanup will retry on the next GM load.");
    }
  }
  const before = stableStringify(data);
  prune(data);
  if (before !== stableStringify(data)) await persist(data, guard);
  initialized.add(game.settings);
  return data;
}

export function initializeStorage() {
  return withStorage(() => {}, "initialize");
}

export function isHarvest(subject) {
  return Boolean(subject && getRecipeId(subject) && recipeDocument(subject)?.getFlag(ID, "enabled") !== false);
}

export function requiresDefeat(subject) {
  return Boolean(recipeDocument(subject)?.getFlag(ID, "defeatedOnly"));
}

export function usesLootWording(subject) {
  const saved = recipeDocument(subject)?.getFlag(ID, "lootMode");
  return saved === undefined ? requiresDefeat(subject) : Boolean(saved);
}

export function isDefeated(subject) {
  const actor = subject?.documentName === "Actor" ? subject : subject?.actor;
  const hp = actor?.system?.attributes?.hp?.value;
  return typeof hp === "number" && Number.isFinite(hp) && hp <= 0;
}

export function canInteractHarvest(subject) {
  return isHarvest(subject) && (!requiresDefeat(subject) || isDefeated(subject));
}

function recipeDocument(subject) {
  return subject?.documentName === "Actor" ? subject.prototypeToken : subject;
}

export function getRecipeId(subject) {
  return subject ? recipeDocument(subject)?.getFlag(ID, "recipe") : game.settings.get(ID, DEFAULT_RECIPE);
}

function readData(subject, data) {
  const id = getRecipeId(subject);
  if (!id) {
    const rules = subject ? readData(null, data).rules : defaultRules();
    return { rules, state: defaultState(), enabled: false };
  }
  const rules = Object.hasOwn(data.recipes, id) ? data.recipes[id] : null;
  if (!rules) throw new Error("The saved harvest configuration is missing.");
  const validated = validateRules(rules);
  validated.description = foundry.utils.cleanHTML(validated.description);
  return { rules: validated, state: validateState(savedState(data, subject?.uuid)),
    recipe: id, enabled: isHarvest(subject) };
}

export function readHarvest(subject = null) {
  return withStorage(data => readData(subject, data), "read", subject);
}

async function setRecipeId(subject, id, enabled, rules, guard) {
  guard();
  if (!subject) {
    await game.settings.set(ID, DEFAULT_RECIPE, id);
    guard();
    if (getRecipeId() !== id) throw new Error("Could not update the harvest defaults.");
    return;
  }
  const document = recipeDocument(subject);
  const flags = id ? { recipe: id, enabled, defeatedOnly: Boolean(rules.defeatedOnly), lootMode: Boolean(rules.lootMode) }
    : { "-=recipe": null, "-=enabled": null, "-=defeatedOnly": null, "-=lootMode": null };
  const updated = await document.update({ flags: { [ID]: flags } });
  guard();
  if (!updated || (getRecipeId(subject) ?? "") !== id) throw new Error("Could not update the harvest configuration.");
}

export async function saveRules(subject, rules, { enabled = true } = {}) {
  rules = validateRules(rules);
  rules.description = foundry.utils.cleanHTML(rules.description);
  if (typeof enabled !== "boolean") throw new Error("The harvest enabled setting must be true or false.");
  return withStorage(async (data, guard) => {
    let id;
    for (let attempt = 0; attempt < 20; attempt++) {
      const candidate = foundry.utils.randomID();
      if (!Object.hasOwn(data.recipes, candidate)) { id = candidate; break; }
    }
    if (!id) throw new Error("Could not allocate a unique harvest recipe ID.");
    data.recipes[id] = rules;
    await persist(data, guard);
    try {
      await setRecipeId(subject, id, enabled, rules, guard);
    } catch (error) {
      guard();
      if (getRecipeId(subject) !== id) {
        delete data.recipes[id];
        await persist(data, guard);
      }
      throw error;
    }
    const before = JSON.stringify(data);
    // Saving settings ends the special unlock, even if Free Harvest stays selected.
    if (subject?.documentName === "Token" && data.states[subject.uuid]?.freeLoot) {
      delete data.states[subject.uuid].freeLoot;
    }
    prune(data);
    if (before !== JSON.stringify(data)) await persist(data, guard);
  }, "save", subject, [rules, { enabled }]);
}

export function removeHarvest(subject) {
  return withStorage(async (data, guard) => {
    if (!getRecipeId(subject)) return;
    await setRecipeId(subject, "", false, {}, guard);
    if (subject?.documentName === "Token") delete data.states[subject.uuid];
    prune(data);
    await persist(data, guard);
  }, "remove", subject);
}

export function cleanDeletedHarvest(subject) {
  return withStorage(async (data, guard) => {
    const before = JSON.stringify(data);
    if (subject?.documentName === "Token") delete data.states[subject.uuid];
    prune(data);
    if (before !== JSON.stringify(data)) await persist(data, guard);
  }, "clean", subject).catch(error => {
    console.warn(`${ID} | Could not clean unused harvest data`, error);
  });
}

export async function writeState(token, state, { expected, recipe } = {}) {
  state = validateState(state);
  if (token?.documentName !== "Token" || !/^Scene\.[\w-]+\.Token\.[\w-]+$/.test(token.uuid)) {
    throw new Error("Harvest progress requires a world token.");
  }
  return withStorage(async (data, guard) => {
    if (expected !== undefined && (!same(validateState(savedState(data, token.uuid)), validateState(expected))
      || getRecipeId(token) !== recipe || !isHarvest(token))) {
      throw new RuleValidationError("The GM changed this harvest. Please try again.");
    }
    if (same(savedState(data, token.uuid), state)) return;
    data.states[token.uuid] = state;
    await persist(data, guard);
  }, "state", token, [state, { ...(expected !== undefined ? { expected, recipe } : {}) }]);
}

/** A GM's explicit reset can repair corrupt progress without trusting that progress. */
export function resetProgress(token) {
  return writeState(token, defaultState());
}
