/**
 * 15 seeded bugs for the code eval set (T5.5, PRD).
 * The template ships the CORRECT source; materialize() overwrites one
 * file with `buggy` so exactly one test fails — the agent must fix it.
 */
export const BUGS = [
  {
    "id": "code-01",
    "file": "src/slugify.mjs",
    "buggy": "export function slugify(s) {\n  return s.toLowerCase().replace(/[^a-z0-9]+/g, \"-\");\n}\n",
    "prompt": "In the mini-app, slugify leaves stray dashes around the result and mishandles surrounding whitespace. Fix src/slugify.mjs so the whole test suite passes."
  },
  {
    "id": "code-02",
    "file": "src/clamp.mjs",
    "buggy": "export function clamp(v, min, max) {\n  return Math.max(max, Math.min(min, v));\n}\n",
    "prompt": "clamp returns nonsense for values inside the range (it reports the maximum instead). Fix src/clamp.mjs so the suite passes."
  },
  {
    "id": "code-03",
    "file": "src/formatDate.mjs",
    "buggy": "const MONTHS = [\"Jan\", \"Feb\", \"Mar\", \"Apr\", \"May\", \"Jun\",\n  \"Jul\", \"Aug\", \"Sep\", \"Oct\", \"Nov\", \"Dec\"];\n\nexport function formatDate(d) {\n  return `${MONTHS[d.getMonth() + 1]} ${d.getDate()} ${d.getFullYear()}`;\n}\n",
    "prompt": "formatDate prints the wrong month name (off by one, and December breaks entirely). Fix src/formatDate.mjs so the suite passes."
  },
  {
    "id": "code-04",
    "file": "src/median.mjs",
    "buggy": "export function median(nums) {\n  const s = [...nums];\n  const mid = Math.floor(s.length / 2);\n  return s.length % 2 === 0 ? (s[mid - 1] + s[mid]) / 2 : s[mid];\n}\n",
    "prompt": "median gives the wrong answer when the input is not already sorted. Fix src/median.mjs so the suite passes."
  },
  {
    "id": "code-05",
    "file": "src/capitalize.mjs",
    "buggy": "export function capitalize(s) {\n  return s[0].toUpperCase() + s.slice(1);\n}\n",
    "prompt": "capitalize crashes on empty strings. Fix src/capitalize.mjs so the suite passes."
  },
  {
    "id": "code-06",
    "file": "src/retry.mjs",
    "buggy": "export async function retry(fn, max) {\n  let attempts = 0;\n  let last;\n  while (attempts <= max) {\n    attempts += 1;\n    try {\n      return fn();\n    } catch (err) {\n      last = err;\n    }\n  }\n  throw last;\n}\n",
    "prompt": "retry attempts one time too many before giving up. Fix src/retry.mjs so the suite passes."
  },
  {
    "id": "code-07",
    "file": "src/isEmail.mjs",
    "buggy": "export function isEmail(s) {\n  return /^[^\\s@]+@[^\\s@]+$/.test(s);\n}\n",
    "prompt": "isEmail accepts addresses with no dot in the domain (a@b). Fix src/isEmail.mjs so the suite passes."
  },
  {
    "id": "code-08",
    "file": "src/chunk.mjs",
    "buggy": "export function chunk(arr, n) {\n  const out = [];\n  for (let i = 0; i < arr.length; i += n) {\n    out.push(arr.slice(i + 1, i + n));\n  }\n  return out;\n}\n",
    "prompt": "chunk drops elements from each group. Fix src/chunk.mjs so the suite passes."
  },
  {
    "id": "code-09",
    "file": "src/sumBy.mjs",
    "buggy": "export function sumBy(items) {\n  return items.reduce((acc, it) => acc + it, 0);\n}\n",
    "prompt": "sumBy returns NaN for lists of objects. Fix src/sumBy.mjs so the suite passes."
  },
  {
    "id": "code-10",
    "file": "src/unique.mjs",
    "buggy": "export function unique(arr) {\n  const out = [];\n  for (const x of arr) {\n    if (out.length === 0 || out[out.length - 1] !== x) out.push(x);\n  }\n  return out;\n}\n",
    "prompt": "unique only removes back-to-back duplicates, so repeats spaced apart survive. Fix src/unique.mjs so the suite passes."
  },
  {
    "id": "code-11",
    "file": "src/parseQuery.mjs",
    "buggy": "export function parseQuery(qs) {\n  const out = {};\n  for (const pair of qs.split(\"&\")) {\n    if (!pair) continue;\n    const eq = pair.indexOf(\"=\");\n    const k = eq === -1 ? pair : pair.slice(0, eq);\n    const v = eq === -1 ? \"\" : pair.slice(eq + 1);\n    out[k] = v;\n  }\n  return out;\n}\n",
    "prompt": "parseQuery leaves percent-encoding in values (hello%20world instead of hello world). Fix src/parseQuery.mjs so the suite passes."
  },
  {
    "id": "code-12",
    "file": "src/fib.mjs",
    "buggy": "export function fib(n) {\n  let a = 1;\n  let b = 1;\n  for (let i = 0; i < n; i++) {\n    const t = a + b;\n    a = b;\n    b = t;\n  }\n  return a;\n}\n",
    "prompt": "fib is shifted: fib(0) should be 0 but returns 1, and later values drift. Fix src/fib.mjs so the suite passes."
  },
  {
    "id": "code-13",
    "file": "src/pad.mjs",
    "buggy": "export function pad(n, width) {\n  return String(n).padStart(width - 1, \"0\");\n}\n",
    "prompt": "pad produces one character short of the requested width. Fix src/pad.mjs so the suite passes."
  },
  {
    "id": "code-14",
    "file": "src/range.mjs",
    "buggy": "export function range(a, b) {\n  const out = [];\n  for (let i = a; i <= b; i++) out.push(i);\n  return out;\n}\n",
    "prompt": "range includes the end value it should exclude (range(1,4) returns four numbers). Fix src/range.mjs so the suite passes."
  },
  {
    "id": "code-15",
    "file": "src/titleCase.mjs",
    "buggy": "export function titleCase(s) {\n  return s\n    .split(\" \")\n    .map((w) => w[0].toUpperCase() + w.slice(1))\n    .join(\" \");\n}\n",
    "prompt": "titleCase keeps the original mixed casing and extra spaces. Fix src/titleCase.mjs so the suite passes."
  }
];
