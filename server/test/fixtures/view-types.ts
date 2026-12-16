/** The JSON type of a value, with `null` and `array` apart from `object`. */
export function typeOf(value: unknown): string {
  return value === null ? 'null' : Array.isArray(value) ? 'array' : typeof value;
}

/** The type of each top-level field of a view: a client reads a `null` where it expects a list as a crash. */
export function viewTypes(view: object): Record<string, string> {
  return Object.fromEntries(Object.entries(view).map(([key, item]) => [key, typeOf(item)]));
}
