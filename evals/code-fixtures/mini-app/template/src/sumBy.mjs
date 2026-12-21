export function sumBy(items) {
  return items.reduce((acc, it) => acc + it.value, 0);
}
