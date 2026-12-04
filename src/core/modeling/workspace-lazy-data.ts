// Only getters authored by ES may be evaluated by a snapshot serializer.
const modelGetters = new WeakMap<object, Set<PropertyKey>>();

export function withWorkspaceDataGetter<T extends object>(value: T, key: keyof T): T {
  if (!Object.getOwnPropertyDescriptor(value, key)?.get) throw new Error('Expected a lazy model data field');
  const keys = modelGetters.get(value) ?? new Set<PropertyKey>();
  keys.add(key);
  modelGetters.set(value, keys);
  return value;
}
export function isWorkspaceDataGetter(value: object, key: PropertyKey): boolean {
  return modelGetters.get(value)?.has(key) === true;
}
