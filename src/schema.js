// A small JSON Schema checker for tool arguments. It covers the keywords WorkMate's own tool
// schemas use (type, properties, required, additionalProperties, enum, items, minItems, maxItems);
// keywords it does not know are ignored, so connector schemas are checked as far as they go.

const typeOf = (v) => (v === null ? "null" : Array.isArray(v) ? "array" : Number.isInteger(v) ? "integer" : typeof v);
const matches = (want, v) => {
  const t = typeOf(v);
  return want === t || (want === "number" && t === "integer");
};

/** Return the first problem with `value` against `schema` as a string, or null when it fits. */
export function schemaProblem(schema, value, at = "arguments") {
  if (!schema || typeof schema !== "object") return null;
  if (schema.type) {
    const types = Array.isArray(schema.type) ? schema.type : [schema.type];
    if (!types.some((t) => matches(t, value))) return `${at} must be ${types.join(" or ")}, got ${typeOf(value)}`;
  }
  if (schema.enum && !schema.enum.some((e) => e === value)) return `${at} must be one of ${schema.enum.map((e) => JSON.stringify(e)).join(", ")}`;
  if (typeOf(value) === "object") {
    const props = schema.properties || {};
    for (const k of schema.required || []) if (value[k] === undefined) return `${at}.${k} is required`;
    for (const [k, v] of Object.entries(value)) {
      if (props[k]) {
        const p = schemaProblem(props[k], v, `${at}.${k}`);
        if (p) return p;
      } else if (schema.additionalProperties === false) {
        return `${at}.${k} is not a known argument (known: ${Object.keys(props).join(", ") || "none"})`;
      } else if (schema.additionalProperties && typeof schema.additionalProperties === "object") {
        const p = schemaProblem(schema.additionalProperties, v, `${at}.${k}`);
        if (p) return p;
      }
    }
  }
  if (Array.isArray(value)) {
    if (schema.minItems !== undefined && value.length < schema.minItems) return `${at} needs at least ${schema.minItems} item(s)`;
    if (schema.maxItems !== undefined && value.length > schema.maxItems) return `${at} allows at most ${schema.maxItems} item(s)`;
    if (schema.items) {
      for (let i = 0; i < value.length; i++) {
        const p = schemaProblem(schema.items, value[i], `${at}[${i}]`);
        if (p) return p;
      }
    }
  }
  return null;
}
