export async function retry(fn, max) {
  let attempts = 0;
  let last;
  while (attempts < max) {
    attempts += 1;
    try {
      return fn();
    } catch (err) {
      last = err;
    }
  }
  throw last;
}
