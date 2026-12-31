import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { delimiter, dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, beforeEach, describe, test } from 'node:test';

const RUNNER = fileURLToPath(new URL('../run-all.sh', import.meta.url));

/** Stands in for k6: writes a summary whose only stage is far above the baseline. */
const FAKE_K6 = `#!/usr/bin/env bash
for arg in "$@"; do
    case "$arg" in SUMMARY_FILE=*) out="\${arg#SUMMARY_FILE=}" ;; esac
done
echo '{"scenario":"api-auth","profile":"smoke","metrics":{"http_req_duration{stage:token}":{"values":{"p(95)":99999}}}}' > "$out"
`;

describe('run-all.sh baseline comparison', () => {
    let dir;
    beforeEach(() => {
        dir = mkdtempSync(join(tmpdir(), 'run-all-'));
        writeFileSync(join(dir, 'k6'), FAKE_K6);
        chmodSync(join(dir, 'k6'), 0o755);
    });
    afterEach(() => rmSync(dir, { recursive: true, force: true }));

    function runSuite(args, env = {}) {
        const results = join(dir, 'results');
        const r = spawnSync('bash', [RUNNER, ...args, 'api-auth'], {
            encoding: 'utf8',
            env: {
                PATH: [dir, dirname(process.execPath), process.env.PATH].join(delimiter),
                BASE_URL: 'http://127.0.0.1:9',
                SKIP_HEALTH_CHECK: 'true',
                START_STACK: 'false',
                RESOURCE_STATS: 'false',
                SUMMARY_DIR: results,
                ...env,
            },
        });
        const compared = r.stdout.includes('p95 latency vs. baseline');
        return { ...r, compared, results };
    }

    test('a run without --external is compared', () => {
        const r = runSuite([]);
        assert.equal(r.status, 0, r.stderr);
        assert.equal(r.compared, true);
        assert.match(r.stdout, /regression/);
    });

    test('a run with --external is not compared by default', () => {
        const r = runSuite(['--external']);
        assert.equal(r.status, 0, r.stderr);
        assert.equal(r.compared, false);
        assert.match(r.stdout, /Baseline comparison skipped; set BASELINE_COMPARE=true/);
        assert.deepEqual(readdirSync(r.results).filter((f) => f.endsWith('-baseline.md')), []);
    });

    test('BASELINE_COMPARE overrides the default in both directions', () => {
        const external = runSuite(['--external'], { BASELINE_COMPARE: 'true' });
        assert.equal(external.compared, true);
        assert.equal(external.status, 0, external.stderr);
        const local = runSuite([], { BASELINE_COMPARE: 'false' });
        assert.equal(local.compared, false);
        assert.equal(local.status, 0, local.stderr);
        assert.match(local.stdout, /Baseline comparison skipped/);
    });

    test('BASELINE_ENFORCE=true compares an external target and fails on a regression', () => {
        const r = runSuite(['--external'], { BASELINE_ENFORCE: 'true' });
        assert.equal(r.compared, true);
        assert.equal(r.status, 1);
        assert.match(r.stdout, /BASELINE : p95 regression/);
    });

    test('a contradiction or an invalid value is refused before k6 runs', () => {
        const both = runSuite([], { BASELINE_COMPARE: 'false', BASELINE_ENFORCE: 'true' });
        assert.equal(both.status, 1);
        assert.match(both.stderr, /BASELINE_ENFORCE=true needs the comparison/);
        const typo = runSuite([], { BASELINE_COMPARE: 'yes' });
        assert.equal(typo.status, 1);
        assert.match(typo.stderr, /BASELINE_COMPARE must be/);
        const enforceTypo = runSuite(['--external'], { BASELINE_ENFORCE: 'TRUE' });
        assert.equal(enforceTypo.status, 1);
        assert.match(enforceTypo.stderr, /BASELINE_ENFORCE must be/);
        assert.doesNotMatch(both.stdout + typo.stdout + enforceTypo.stdout, /Scenario :/);
    });

    test('a comparison that cannot be done fails the run only when enforced', () => {
        // Any error of compare-baseline.mjs exits 2, like an unreadable baseline.
        const broken = { BASELINE_TOLERANCE: 'abc' };
        const reported = runSuite([], broken);
        assert.equal(reported.status, 0, reported.stderr);
        assert.match(reported.stdout, /baseline comparison failed \(exit 2\)/);
        const enforced = runSuite([], { ...broken, BASELINE_ENFORCE: 'true' });
        assert.equal(enforced.status, 1);
        assert.match(enforced.stdout, /BASELINE : comparison failed \(exit 2\)/);
    });

    test('without node an enforced run fails, a skipped comparison does not', () => {
        // node may share a folder with bash, so link only the tools the runner needs.
        const bin = join(dir, 'bin');
        mkdirSync(bin);
        for (const tool of ['bash', 'cat', 'date', 'dirname', 'mkdir', 'rm', 'sleep', 'tail']) {
            const folder = process.env.PATH.split(delimiter).find((p) => existsSync(join(p, tool)));
            symlinkSync(join(folder, tool), join(bin, tool));
        }
        symlinkSync(join(dir, 'k6'), join(bin, 'k6'));
        writeFileSync(join(dir, 'k6'), FAKE_K6.replace('/usr/bin/env bash', join(bin, 'bash')));

        const enforced = runSuite(['--external'], { PATH: bin, BASELINE_ENFORCE: 'true' });
        assert.equal(enforced.status, 1);
        assert.match(enforced.stdout, /needs node, failing the run/);
        assert.match(enforced.stdout, /BASELINE : comparison not possible without node/);
        const skipped = runSuite(['--external'], { PATH: bin });
        assert.equal(skipped.status, 0, skipped.stderr);
        assert.doesNotMatch(skipped.stdout, /node not found/);
    });

    test('once is never compared', () => {
        const r = runSuite(['--once'], { BASELINE_COMPARE: 'true' });
        assert.equal(r.status, 0, r.stderr);
        assert.equal(r.compared, false);
    });
});
