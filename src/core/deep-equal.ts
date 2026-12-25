/** Compare the fields of JSON-shaped data. Object key insertion order and
 * undefined optional properties carry no meaning across a JSON boundary. */
export function deepJsonEqual(left: unknown, right: unknown): boolean {
  if (left === right) return true;
  if (left === null || right === null || typeof left !== 'object' || typeof right !== 'object') return false;

  if (Array.isArray(left) || Array.isArray(right)) {
    if (!Array.isArray(left) || !Array.isArray(right) || left.length !== right.length) return false;
    for (let index = 0; index < left.length; index++) {
      if (!deepJsonEqual(left[index], right[index])) return false;
    }
    return true;
  }

  const leftPrototype = Object.getPrototypeOf(left);
  const rightPrototype = Object.getPrototypeOf(right);
  if ((leftPrototype !== Object.prototype && leftPrototype !== null)
    || (rightPrototype !== Object.prototype && rightPrototype !== null)) return false;

  const a = left as Record<string, unknown>;
  const b = right as Record<string, unknown>;
  for (const key of Object.keys(a)) {
    const rightValue = Object.prototype.propertyIsEnumerable.call(b, key) ? b[key] : undefined;
    if (!deepJsonEqual(a[key], rightValue)) return false;
  }
  for (const key of Object.keys(b)) {
    if (b[key] !== undefined && !Object.prototype.propertyIsEnumerable.call(a, key)) return false;
  }
  return true;
}
