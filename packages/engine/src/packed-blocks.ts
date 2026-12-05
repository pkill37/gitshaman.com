export function packedBlockRange(value: unknown): [number, number] {
  if (
    !Array.isArray(value) ||
    value.length !== 2 ||
    !value.every((item) => Number.isSafeInteger(item) && item >= 0) ||
    !Number.isSafeInteger(value[0] + value[1])
  )
    throw new Error('Invalid packed block range');
  return value as [number, number];
}
