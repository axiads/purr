#!/usr/bin/env node
// The fast unit gates, in one list: every unit script of the repository, run
// one after the other from the repository root. Not the long runtime suite
// (`npm run test:runtime`). Used by the release workflow on Linux and by hand.
// Several gates drive the Linux Electron binary hidden over CDP, so on a
// headless Linux machine run this under a virtual display (xvfb-run -a).
//
// Usage: node scripts/run-unit-gates.mjs [--list] [--retry-failed] [--skip-ui]
// --skip-ui: leave out the gates that drive the Electron UI over CDP (UI_GATES
// below). The release workflow uses it: those gates are timing-sensitive on
// shared CI runners and run locally, with the runtime suite, before every
// export; the packaged app is still boot-tested in CI.
// --jobs N (owner 2026-12-17: the gates took 5-8 minutes one by one): run N
// gates at a time; the Electron UI gates at most --ui-jobs M at a time
// (default 2) since they are timing-sensitive. A chained gate (a && b, e.g.
// make-fixtures before the parsers) runs first, alone, since others read what
// it writes. Without --jobs the run stays one gate after the other.
// --retry-failed: a failed gate runs once more (the release workflow uses it:
// the Electron-driven UI gates can miss a beat on slower CI runners); a gate
// that fails twice still fails the run, and every retry is printed.
import { spawn, spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { join } from 'node:path';

const root = join(fileURLToPath(new URL('.', import.meta.url)), '..');

export const UNIT_GATES = [
  'node scripts/check-boundaries.mjs',
  'node scripts/make-fixtures.mjs && node scripts/test-parsers.mjs',
  'node scripts/test-guards.mjs',
  'node scripts/test-audit-zone1.mjs',
  'node scripts/test-continuity.mjs',
  'node scripts/test-long-coding.mjs',
  'node scripts/test-long-coding.mjs --ui',
  'node scripts/test-rich-render.mjs',
  'node scripts/test-native-charts-files.mjs',
  'node scripts/test-highlight.mjs',
  'node scripts/test-extensions.mjs',
  'node scripts/test-deps.mjs',
  'node scripts/test-provider-auth.mjs',
  'node scripts/test-provider-presets.mjs',
  'node scripts/test-packaging.mjs',
  'node scripts/test-settings-popover.mjs',
  'node scripts/test-model-settings.mjs',
  'node scripts/test-message-history.mjs',
  'node scripts/test-projects.mjs',
  'node scripts/test-projects-ui.mjs',
  'node scripts/test-memory.mjs',
  'node scripts/test-memory-ui.mjs',
  'node scripts/test-shell-edit.mjs',
  'node scripts/test-code-tools.mjs',
  'node scripts/test-agent-core.mjs',
  'node scripts/test-explorer.mjs',
  'node scripts/test-pdf-preview.mjs',
  'node scripts/test-ux-batch2.mjs',
  'node scripts/test-fetch-url.mjs',
  'node scripts/test-web-research.mjs',
  // row 80: no silent hangs (stream deadlines, phase events, Stop, steer)
  'node scripts/test-no-silent-hangs.mjs',
  'node scripts/test-model-config.mjs',
  // row 84: the login item and the model search, main side only
  'node scripts/test-settings-backend.mjs',
  'node scripts/test-setup.mjs',
  'node scripts/test-installer-recommend.mjs',
  'node scripts/test-engine-tuning.mjs',
  'node scripts/test-speed-estimates.mjs',
  'node scripts/test-optimize.mjs',
  // row 82: the engines manager shows what is really installed
  'node scripts/test-engines-truth.mjs',
  // row 86 + owner 2026-12-17: Strata's inventory, start by run config, delete plan
  'node scripts/test-strata-inventory.mjs',
  // owner 2026-12-17: the Strata/Basalt offload Optimize
  'node scripts/test-optimize-offload.mjs',
  'node scripts/test-setup-ui.mjs',
  'node scripts/test-setup-progress.mjs',
  'node scripts/test-dropdown.mjs',
  'node scripts/test-runtime-harness.mjs',
  'node scripts/test-sidebar-width.mjs',
  'node scripts/test-ux-batch3-layout.mjs',
  'node scripts/test-ui-polish.mjs',
  'node scripts/test-ux-fixes.mjs',
  'node scripts/test-agent-quality.mjs',
  'node scripts/test-audit-zone2.mjs',
  'node scripts/test-audit-zone3.mjs',
  'node scripts/test-audit-zone4.mjs',
  'node scripts/test-ux-batch4-a.mjs',
  'node scripts/test-owner-decisions.mjs',
  'node scripts/test-owner-batch-2.mjs',
  'node scripts/test-ux-batch5-b.mjs',
  'node scripts/test-secrets-main-only.mjs',
  'node scripts/test-approvals.mjs',
  'node scripts/test-models-dir-gate.mjs',
  'node scripts/test-agent-everywhere.mjs',
  'node scripts/test-update-check.mjs',
  'node scripts/test-cloud-model-picks.mjs',
  'node scripts/test-cross-platform.mjs',
  // row 85: the bug hunt regressions (fetch_url SSRF, Stop, installs, store)
  'node scripts/test-bug-hunt-85.mjs',
];

/** The gates that launch the Electron binary and drive its UI over CDP. */
export const UI_GATES = [
  'node scripts/test-long-coding.mjs --ui',
  'node scripts/test-settings-popover.mjs',
  'node scripts/test-model-settings.mjs',
  'node scripts/test-message-history.mjs',
  'node scripts/test-projects-ui.mjs',
  'node scripts/test-memory-ui.mjs',
  'node scripts/test-setup-ui.mjs',
  'node scripts/test-dropdown.mjs',
  'node scripts/test-sidebar-width.mjs',
  'node scripts/test-ui-polish.mjs',
];

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  if (process.argv.includes('--list')) {
    console.log(UNIT_GATES.join('\n'));
    process.exit(0);
  }
  const retryFailed = process.argv.includes('--retry-failed');
  const failed = [];
  const runGate = (gate) => {
    // each step is a plain `node scripts/x.mjs`, optionally chained with &&
    let ok = true;
    for (const step of gate.split('&&').map((s) => s.trim())) {
      const [cmd, ...args] = step.split(/\s+/);
      const r = spawnSync(cmd === 'node' ? process.execPath : cmd, args, { cwd: root, stdio: ['ignore', 'pipe', 'pipe'], encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 });
      if (r.status !== 0) {
        ok = false;
        process.stdout.write(r.stdout ?? '');
        process.stderr.write(r.stderr ?? '');
        break;
      }
    }
    return ok;
  };
  const gates = process.argv.includes('--skip-ui') ? UNIT_GATES.filter((g) => !UI_GATES.includes(g)) : UNIT_GATES;
  if (gates.length !== UNIT_GATES.length) console.log(`skipping ${UNIT_GATES.length - gates.length} UI gates (--skip-ui)`);
  const argAfter = (flag) => {
    const i = process.argv.indexOf(flag);
    const n = i >= 0 ? Number(process.argv[i + 1]) : NaN;
    return Number.isInteger(n) && n > 0 ? n : null;
  };
  const jobs = argAfter('--jobs') ?? 1;
  const uiJobs = argAfter('--ui-jobs') ?? 2;
  const runStart = Date.now();
  if (jobs <= 1) {
    for (const gate of gates) {
      let started = Date.now();
      let ok = runGate(gate);
      if (!ok && retryFailed) {
        console.log(`RETRY ${gate} (failed once, running it again)`);
        started = Date.now();
        ok = runGate(gate);
      }
      console.log(`${ok ? 'PASS' : 'FAIL'} ${gate} (${((Date.now() - started) / 1000).toFixed(1)} s)`);
      if (!ok) failed.push(gate);
    }
  } else {
    // one gate as a child process; its output is held and printed whole when
    // it ends, so parallel gates never interleave their lines
    const runGateAsync = (gate) => new Promise((resolve) => {
      const steps = gate.split('&&').map((x) => x.trim());
      let out = '';
      const next = (i) => {
        if (i >= steps.length) return resolve({ ok: true, out });
        const [cmd, ...args] = steps[i].split(/\s+/);
        const child = spawn(cmd === 'node' ? process.execPath : cmd, args, { cwd: root, stdio: ['ignore', 'pipe', 'pipe'] });
        child.stdout.on('data', (d) => { out += d; });
        child.stderr.on('data', (d) => { out += d; });
        child.on('close', (code) => (code === 0 ? next(i + 1) : resolve({ ok: false, out })));
        child.on('error', (e) => resolve({ ok: false, out: `${out}${e.message}\n` }));
      };
      next(0);
    });
    const finish = async (gate) => {
      let started = Date.now();
      let r = await runGateAsync(gate);
      if (!r.ok && retryFailed) {
        console.log(`RETRY ${gate} (failed once, running it again)`);
        started = Date.now();
        r = await runGateAsync(gate);
      }
      if (!r.ok) process.stdout.write(r.out);
      console.log(`${r.ok ? 'PASS' : 'FAIL'} ${gate} (${((Date.now() - started) / 1000).toFixed(1)} s)`);
      if (!r.ok) failed.push(gate);
    };
    // chained gates first, alone (make-fixtures writes what others read)
    for (const gate of gates.filter((g) => g.includes('&&'))) await finish(gate);
    const queue = gates.filter((g) => !g.includes('&&'));
    let running = 0;
    let runningUi = 0;
    await new Promise((resolveAll) => {
      const pump = () => {
        if (queue.length === 0 && running === 0) return resolveAll();
        while (running < jobs && queue.length > 0) {
          const i = queue.findIndex((g) => !UI_GATES.includes(g) || runningUi < uiJobs);
          if (i < 0) break;
          const gate = queue.splice(i, 1)[0];
          const ui = UI_GATES.includes(gate);
          running++;
          if (ui) runningUi++;
          void finish(gate).then(() => {
            running--;
            if (ui) runningUi--;
            pump();
          });
        }
      };
      pump();
    });
  }
  console.log(`(${gates.length} gates in ${((Date.now() - runStart) / 1000).toFixed(0)} s, ${jobs > 1 ? `${jobs} at a time, UI ${uiJobs}` : 'one at a time'})`);
  console.log(failed.length === 0 ? `ALL_UNIT_GATES_PASSED (${gates.length})` : `${failed.length} UNIT GATE(S) FAILED: ${failed.join(', ')}`);
  process.exit(failed.length === 0 ? 0 : 1);
}
