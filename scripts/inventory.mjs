// Reward quantities describe units to grant, independently of a source stack's size.
// This service runs on the active GM under the authority layer's per-actor queue.
import { stableStringify } from "./data.mjs";

export class InventoryError extends Error {}

function mechanicalFlags(flags = {}) {
  const result = foundry.utils.deepClone(flags ?? {});
  // Provenance and sheet choices do not change what an item does. Foundry and
  // D&D add these fields when an item is copied out of a compendium.
  for (const [scope, keys] of [["core", ["sourceId", "sheetClass"]], ["dnd5e", ["sourceId"]]]) {
    if (!result[scope]) continue;
    for (const key of keys) delete result[scope][key];
    if (!Object.keys(result[scope]).length) delete result[scope];
  }
  return result;
}

const itemOrigins = (data, item) => [item.uuid, data._stats?.compendiumSource, data._stats?.duplicateSource,
  data.flags?.core?.sourceId, data.flags?.dnd5e?.sourceId].filter(value => typeof value === "string" && value);

function replaceItemOrigin(value, origins, replacement) {
  if (typeof value !== "string") return value;
  const uuid = origins.find(uuid => value === uuid || value.startsWith(`${uuid}.`));
  return uuid ? `${replacement}${value.slice(uuid.length)}` : value;
}

function mapEffectOrigins(effects, map) {
  for (const effect of effects) {
    if (Object.hasOwn(effect, "origin")) effect.origin = map(effect.origin);
    if (effect.system?.origin) {
      for (const key of ["item", "activity"]) if (Object.hasOwn(effect.system.origin, key)) {
        effect.system.origin[key] = map(effect.system.origin[key]);
      }
    }
  }
}

function stackKey(data, item) {
  if (!Number.isFinite(data.system?.quantity) || data.type === "container") return null;
  const system = foundry.utils.deepClone(data.system);
  delete system.quantity;
  delete system.equipped;
  delete system.attuned;
  if (Object.hasOwn(system, "identifier") && !system.identifier && item.identifier) system.identifier = item.identifier;
  system.container ??= null;
  const effectIds = new Map();
  const activityIds = new Map();
  const self = itemOrigins(data, item);
  const ownReference = value => {
    const reference = replaceItemOrigin(value, self, "$item");
    if (reference === value) return value;
    return reference.replace(/\.(ActiveEffect|Activity)\.([\w-]+)/g, (match, type, id) =>
      (type === "ActiveEffect" ? effectIds : activityIds).has(id)
        ? `.${type}.${(type === "ActiveEffect" ? effectIds : activityIds).get(id)}` : match);
  };
  const embedded = document => {
    const result = foundry.utils.deepClone(document);
    for (const key of ["_id", "_stats", "sort"]) delete result[key];
    result.flags = mechanicalFlags(result.flags);
    return result;
  };
  const effects = (data.effects ?? []).map((effect, index) => {
    if (effect._id) effectIds.set(effect._id, `effect:${index}`);
    const result = embedded(effect);
    if (result.transfer && !result.duration?.seconds && !result.duration?.rounds && !result.duration?.turns) {
      delete result.start;
      if (result.duration) for (const key of ["startTime", "startRound", "startTurn", "combat"]) delete result.duration[key];
    }
    return result;
  });
  if (system.activities) {
    const activities = Object.entries(system.activities).map(([id, activity]) => ({ id: activity._id ?? id, data: embedded(activity) }));
    const references = (activity, mapEffect, mapActivity) => {
      for (const effect of activity.effects ?? []) if (effect._id) effect._id = mapEffect(effect._id);
      for (const target of activity.consumption?.targets ?? []) {
        if (target.type === "activityUses") target.target = mapActivity(target.target);
      }
    };
    const identity = activity => {
      const basis = foundry.utils.deepClone(activity.data);
      references(basis, id => effectIds.get(id) ?? id, id => id === activity.id ? "$self" : activities.some(a => a.id === id) ? "$activity" : id);
      return stableStringify(basis);
    };
    for (const activity of activities) activity.key = identity(activity);
    const ambiguous = new Set(activities.map(activity => activity.key)).size !== activities.length;
    activities.sort((a, b) => (ambiguous ? a.id : a.key).localeCompare(ambiguous ? b.id : b.key));
    // Ambiguous graphs keep their original IDs. Being conservative here avoids
    // treating different inter-activity consumption rules as the same item.
    activities.forEach((activity, index) => activityIds.set(activity.id, ambiguous ? activity.id : `activity:${index}`));
    system.activities = activities.map(activity => {
      if (ambiguous) activity.data._id = activity.id;
      references(activity.data, id => effectIds.get(id) ?? id, id => activityIds.get(id) ?? id);
      return activity.data;
    });
  }
  mapEffectOrigins(effects, ownReference);
  return stableStringify({ name: data.name, type: data.type, system, effects, flags: mechanicalFlags(data.flags) });
}

export function validateDelivery(rewards) {
  if (!Array.isArray(rewards) || rewards.length > 500) throw new InventoryError("Use at most 500 distinct item rewards per attempt.");
  let documents = 0;
  for (const entry of rewards) {
    const { item, quantity } = entry ?? {};
    if (typeof item?.toObject !== "function" || !Number.isSafeInteger(quantity) || quantity < 1) throw new InventoryError("Invalid inventory reward quantity.");
    if (!Number.isFinite(item.system?.quantity) || (item.type ?? item.toObject?.().type) === "container") documents += quantity;
    else documents++;
    if (documents > 500) throw new InventoryError("A harvest attempt cannot create more than 500 inventory documents.");
  }
}

const plans = new WeakMap();

/** Build and validate every inventory write before consuming a harvest attempt. */
export function prepareInventory(rewards, actor) {
  validateDelivery(rewards);
  const stacks = new Map();
  for (const item of rewards.length ? actor.items : []) {
    const key = stackKey(item.toObject(), item);
    if (key && !stacks.has(key)) stacks.set(key, { id: item.id, quantity: item.system.quantity });
  }
  const before = new Map([...stacks].map(([key, stack]) => [key, { ...stack }]));
  const required = new Map();
  const updates = new Map();
  const creates = [];
  const receipts = [];
  for (const { item, quantity } of rewards) {
    const data = item.toObject();
    for (const field of ["_id", "folder", "sort", "ownership"]) delete data[field];
    if (Object.hasOwn(data.system ?? {}, "container")) data.system.container = null;
    const key = stackKey(data, item);
    if (item.uuid) {
      const origins = itemOrigins(data, item);
      mapEffectOrigins(data.effects ?? [], value => replaceItemOrigin(value, origins, item.uuid));
      data._stats ??= {};
      data._stats.duplicateSource = item.uuid;
    }
    if (key && !required.has(key)) required.set(key, before.get(key) ?? null);
    const stack = key ? stacks.get(key) : null;
    let target;
    if (stack) {
      if (!Number.isSafeInteger(stack.quantity) || stack.quantity < 0) {
        throw new InventoryError("An existing inventory stack has an invalid quantity.");
      }
      stack.quantity += quantity;
      if (!Number.isSafeInteger(stack.quantity)) throw new InventoryError("The inventory quantity exceeds Foundry’s numeric range.");
      if (stack.id) updates.set(stack.id, { _id: stack.id, "system.quantity": stack.quantity });
      else stack.data.system.quantity = stack.quantity;
      target = stack;
    } else if (key) {
      data.system.quantity = quantity;
      target = { data, quantity, index: creates.length };
      stacks.set(key, target);
      creates.push(data);
    } else {
      // Features, spells and containers need separate documents, rather than a
      // synthetic quantity field which their data model may discard.
      target = { index: creates.length, multiple: quantity > 1 };
      for (let unit = 0; unit < quantity; unit++) {
        const copy = foundry.utils.deepClone(data);
        if (Number.isFinite(copy.system?.quantity)) copy.system.quantity = 1;
        creates.push(copy);
      }
    }
    receipts.push({ name: data.name, img: data.img, quantity, type: data.type, target });
  }
  const plan = Object.freeze({});
  plans.set(plan, { actor, updates, creates, receipts, required });
  return plan;
}

/** A plan is bound to one recipient and may be applied only once, even after a failed write. */
export async function applyInventory(plan, actor, interactionId) {
  const prepared = plans.get(plan);
  if (!prepared || prepared.actor !== actor) throw new InventoryError("The inventory delivery plan is invalid or has already been used.");
  plans.delete(plan);
  const { updates, creates, receipts, required } = prepared;
  if (required.size) {
    const current = new Map();
    for (const item of actor.items) {
      const key = stackKey(item.toObject(), item);
      if (required.has(key) && !current.has(key)) current.set(key, { id: item.id, quantity: item.system.quantity });
    }
    for (const [key, expected] of required) {
      const actual = current.get(key) ?? null;
      if (stableStringify(actual) !== stableStringify(expected)) {
        throw new InventoryError("The recipient's inventory changed before delivery. Review reward delivery.");
      }
    }
  }
  const options = { harvestInteractionId: interactionId };
  if (updates.size) {
    const changed = await actor.updateEmbeddedDocuments("Item", [...updates.values()], options);
    if (!Array.isArray(changed) || changed.length !== updates.size || new Set(changed.map(item => item?.id)).size !== updates.size
      || changed.some(item => !item?.id || !updates.has(item.id)) || [...updates.values()].some(update =>
      actor.items.get(update._id)?.system.quantity !== update["system.quantity"])) {
      throw new InventoryError("An inventory stack update was prevented. Review reward delivery.");
    }
  }
  const created = creates.length ? await actor.createEmbeddedDocuments("Item", creates, options) : [];
  if (!Array.isArray(created) || created.length !== creates.length || new Set(created.map(item => item?.id)).size !== creates.length
    || created.some((document, index) => !document?.id || actor.items.get(document.id) !== document
      || document.toObject().name !== creates[index].name || document.toObject().type !== creates[index].type
      || Number.isFinite(creates[index].system?.quantity) && document.system.quantity !== creates[index].system.quantity)) {
    throw new InventoryError("An inventory item creation was prevented or changed. Review reward delivery.");
  }
  const grouped = new Map();
  for (const { target, type, ...receipt } of receipts) {
    const key = JSON.stringify([type, receipt.name, receipt.img]);
    const prior = grouped.get(key);
    if (prior) {
      prior.quantity += receipt.quantity;
      delete prior.uuid;
    } else {
      const document = target.id ? actor.items.get(target.id) : created[target.index];
      grouped.set(key, { ...receipt, uuid: target.multiple ? undefined : document?.uuid });
    }
  }
  return [...grouped.values()];
}

export async function grantInventory(rewards, actor, interactionId) {
  // Retain the direct-delivery API used by integrations and the Foundry harness.
  return applyInventory(prepareInventory(rewards, actor), actor, interactionId);
}
