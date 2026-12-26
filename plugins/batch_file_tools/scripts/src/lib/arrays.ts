/** Element at an index the caller knows to be valid; throws instead of letting undefined reach file content or offsets. */
export function itemAt<T>(items: ArrayLike<T>, index: number): T {
  const item = items[index];
  if (item === undefined) throw new RangeError(`index ${index} is out of range (length ${items.length})`);
  return item;
}
