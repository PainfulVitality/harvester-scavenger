/** Canonical JSON for comparisons, without changing ordinary string values. */
export function stableStringify(value) {
  const ordered = entry => Array.isArray(entry) ? entry.map(ordered)
    : isPlainObject(entry) ? Object.fromEntries(Object.keys(entry).sort().map(key => [key, ordered(entry[key])])) : entry;
  return JSON.stringify(ordered(value));
}

export function isPlainObject(value) {
  return value !== null && typeof value === "object"
    && [Object.prototype, null].includes(Object.getPrototypeOf(value));
}

/** Refuse values JSON would silently discard or change before persisting them. */
export function assertJSONData(value) {
  const ancestors = new Set();
  const visit = (entry, depth) => {
    if (entry === null || typeof entry === "string" || typeof entry === "boolean") return;
    if (typeof entry === "number" && Number.isFinite(entry)) return;
    if (depth > 64 || !Array.isArray(entry) && !isPlainObject(entry) || ancestors.has(entry)) {
      throw new Error("Harvest storage contains invalid JSON data.");
    }
    ancestors.add(entry);
    for (const child of Array.isArray(entry) ? Array.from(entry) : Object.values(entry)) visit(child, depth + 1);
    ancestors.delete(entry);
  };
  visit(value, 0);
}

/** A compact change detector, available on HTTP-hosted Foundry as well as HTTPS. */
export function dataChecksum(value) {
  const text = stableStringify(value);
  let a = 1779033703, b = 3144134277, c = 1013904242, d = 2773480762;
  for (let index = 0; index < text.length; index++) {
    const code = text.charCodeAt(index);
    a = b ^ Math.imul(a ^ code, 597399067);
    b = c ^ Math.imul(b ^ code, 2869860233);
    c = d ^ Math.imul(c ^ code, 951274213);
    d = a ^ Math.imul(d ^ code, 2716044179);
  }
  a = Math.imul(c ^ a >>> 18, 597399067);
  b = Math.imul(d ^ b >>> 22, 2869860233);
  c = Math.imul(a ^ c >>> 17, 951274213);
  d = Math.imul(b ^ d >>> 19, 2716044179);
  return [a ^ b ^ c ^ d, b ^ a, c ^ a, d ^ a].map(part => (part >>> 0).toString(16).padStart(8, "0")).join("");
}
