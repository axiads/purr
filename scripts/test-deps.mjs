// Guard test for the project scope rule (implementation design, section 0):
// purr keeps ZERO runtime dependencies; everything is written from scratch
// with Node built-ins, and SQLite is deliberately rejected (a native module
// would break single-binary packaging). A `dependencies` field reappearing in
// package.json must fail this suite.
//
// Usage: node scripts/test-deps.mjs
//
// The guard has a positive control: the same detection must catch a fake
// package.json WITH a dependencies field, otherwise the check below would
// pass forever by matching nothing.
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

const scriptDir = fileURLToPath(new URL('.', import.meta.url));
let failures = 0;
const check = (name, ok, detail = '') => {
  console.log(`${ok ? 'PASS' : 'FAIL'} ${name}${detail ? ' :: ' + detail : ''}`);
  if (!ok) failures++;
};

function runtimeDeps(pkg) {
  const deps = pkg.dependencies;
  if (!deps || typeof deps !== 'object') return [];
  return Object.keys(deps);
}

// positive control: the detection must flag a fake package that HAS dependencies
const fake = { name: 'x', dependencies: { sqlite3: '^5.0.0', leftpad: '*' } };
check('guard: positive control - a dependencies field IS detected in a fake package', runtimeDeps(fake).length === 2, JSON.stringify(runtimeDeps(fake)));

const pkg = JSON.parse(readFileSync(`${scriptDir}../package.json`, 'utf8'));
const deps = runtimeDeps(pkg);
check('deps: no runtime dependencies field in package.json', deps.length === 0, JSON.stringify(deps));
check('deps: devDependencies present (build tooling only)', Object.keys(pkg.devDependencies ?? {}).length > 0, JSON.stringify(Object.keys(pkg.devDependencies ?? {})));

console.log(failures === 0 ? 'ALL_DEP_TESTS_PASSED' : `${failures} CHECK(S) FAILED`);
process.exit(failures === 0 ? 0 : 1);