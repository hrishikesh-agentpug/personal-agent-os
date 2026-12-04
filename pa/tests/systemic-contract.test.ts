// Operational switch kept on purpose (operator 2026-12-01): self_improver.systemic.enabled. Only rollout safety switches are retired.
import './test-env-guard.js';
import { describe, it, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm, writeFile } from 'fs/promises';
import { join } from 'path';
import { tmpdir } from 'os';
import { isReportOnlyPath, isSafeRepoRelPath } from '../src/lib/report-only-paths.js';
import {
  computeDetectorWindow, consecutiveNights, readSystemicState, SYSTEMIC_STATE_FILE,
} from '../src/lib/systemic-state.js';
import { resolveSystemicConfig, DEFAULT_SYSTEMIC_CONFIG } from '../src/lib/systemic-types.js';
import { parseSelfImprover } from '../src/config.js';

describe('systemic-contract (the 2026-09-28 systemic-failure spec, §5.2)', () => {
  describe('isReportOnlyPath', () => {
    it('classifies bot-core, security-boundary and data-migration paths', () => {
      assert.equal(isReportOnlyPath('projects/telegram-bot/src/main.ts'), 'bot-core');
      assert.equal(isReportOnlyPath('projects/telegram-bot/src/dispatch.ts'), 'bot-core');
      assert.equal(isReportOnlyPath('pa\\src\\lib\\notify.ts'), 'bot-core');
      assert.equal(isReportOnlyPath('pa/src/lib/auth/store.ts'), 'security-boundary');
      assert.equal(isReportOnlyPath('projects/voice-inbox/src/ledger.ts'), 'data-migration');
      assert.equal(isReportOnlyPath('projects/x/scripts/migrate_v2.py'), 'data-migration');
      assert.equal(isReportOnlyPath('pa/src/lib/maintenance/jobs/voice-inbox-fallback.ts'), null);
      assert.equal(isReportOnlyPath('pa/src/lib/foo/bar.ts', ['pa/src/lib/foo/']), 'configured');
    });
  });

  describe('isSafeRepoRelPath', () => {
    it('rejects traversal, absolute and drive paths', () => {
      assert.equal(isSafeRepoRelPath('pa/src/lib/foo.ts'), true);
      assert.equal(isSafeRepoRelPath('../pa/src/lib/foo.ts'), false);
      assert.equal(isSafeRepoRelPath('pa/src/../lib/foo.ts'), false);
      assert.equal(isSafeRepoRelPath('/etc/passwd'), false);
      assert.equal(isSafeRepoRelPath('C:/Windows/system32'), false);
      assert.equal(isSafeRepoRelPath(undefined), false);
      assert.equal(isSafeRepoRelPath(null), false);
      assert.equal(isSafeRepoRelPath(42), false);
    });
  });

  describe('computeDetectorWindow', () => {
    const NOW = Date.parse('2026-09-28T12:00:00.000Z');
    const H = 3_600_000;

    it('covers the gap since the last sent report, clamped to 24h..72h', () => {
      const cfg = DEFAULT_SYSTEMIC_CONFIG;
      const w1 = computeDetectorWindow(NOW, new Date(NOW - 31.5 * H).toISOString(), cfg);
      assert.equal(w1.sinceMs, NOW - 31.5 * H);
      assert.equal(w1.untilMs, NOW);

      const w2 = computeDetectorWindow(NOW, new Date(NOW - 2 * H).toISOString(), cfg);
      assert.equal(w2.sinceMs, NOW - 24 * H);

      const w3 = computeDetectorWindow(NOW, new Date(NOW - 100 * H).toISOString(), cfg);
      assert.equal(w3.sinceMs, NOW - 72 * H);

      const w4 = computeDetectorWindow(NOW, undefined, cfg);
      assert.equal(w4.sinceMs, NOW - 24 * H);
    });
  });

  describe('consecutiveNights', () => {
    it('counts contiguous local dates ending today', () => {
      assert.equal(consecutiveNights(['2026-09-26', '2026-09-27', '2026-09-28'], '2026-09-28'), 3);
      assert.equal(consecutiveNights(['2026-09-25', '2026-09-27', '2026-09-28'], '2026-09-28'), 2);
      assert.equal(consecutiveNights(['2026-09-27'], '2026-09-28'), 0);
      assert.equal(consecutiveNights([], '2026-09-28'), 0);
    });
  });

  describe('readSystemicState', () => {
    let tempDir: string;
    beforeEach(async () => { tempDir = await mkdtemp(join(tmpdir(), 'pa-systemic-state-test-')); });
    afterEach(async () => { await rm(tempDir, { recursive: true, force: true }); });

    it('missing file ⇒ empty, not corrupt', async () => {
      const { state, corrupt } = await readSystemicState(tempDir);
      assert.equal(corrupt, false);
      assert.deepStrictEqual(state.families, {});
      assert.deepStrictEqual(state.clusters, {});
    });

    it('flags a corrupt file and never throws', async () => {
      await writeFile(join(tempDir, SYSTEMIC_STATE_FILE), 'not json', 'utf8');
      const { state, corrupt } = await readSystemicState(tempDir);
      assert.equal(corrupt, true);
      assert.deepStrictEqual(state.families, {});
    });

    it('a wrong version flags corrupt', async () => {
      await writeFile(join(tempDir, SYSTEMIC_STATE_FILE), JSON.stringify({ version: 2, families: {}, clusters: {} }), 'utf8');
      const { corrupt } = await readSystemicState(tempDir);
      assert.equal(corrupt, true);
    });

    it('a non-object top level flags corrupt', async () => {
      await writeFile(join(tempDir, SYSTEMIC_STATE_FILE), JSON.stringify([1, 2, 3]), 'utf8');
      const { corrupt } = await readSystemicState(tempDir);
      assert.equal(corrupt, true);
    });
  });

  describe('parseSelfImprover', () => {
    it('accepts valid keys and warns-and-skips invalid ones', () => {
      const originalWarn = console.warn;
      const warnings: string[] = [];
      console.warn = (msg: string) => { warnings.push(msg); };
      try {
        const parsed = parseSelfImprover({
          systemic: {
            enabled: true,
            window_hours: 12,
            max_catchup_hours: 48,
            auto_apply_families: ['good-family', 'bad family!'],
            report_only_paths: ['pa/src/lib/foo.ts', '../escape'],
            complaints: { file_after_hours: 36, lookback_days: 5 },
            backlog: { max_per_night: 3 },
            dlq_tail_bytes: 1048576,
            detector_budget_ms: 5000,
          },
        });
        assert.ok(parsed?.systemic);
        assert.equal(parsed!.systemic!.enabled, true);
        assert.equal(parsed!.systemic!.windowHours, 12);
        assert.equal(parsed!.systemic!.maxCatchupHours, 48);
        assert.deepStrictEqual(parsed!.systemic!.autoApplyFamilies, ['good-family']);
        assert.deepStrictEqual(parsed!.systemic!.reportOnlyPaths, ['pa/src/lib/foo.ts']);
        assert.equal(parsed!.systemic!.complaints?.fileAfterHours, 36);
        assert.equal(parsed!.systemic!.complaints?.lookbackDays, 5);
        assert.equal(parsed!.systemic!.backlogMaxPerNight, 3);
        assert.equal(parsed!.systemic!.dlqTailBytes, 1048576);
        assert.equal(parsed!.systemic!.detectorBudgetMs, 5000);
        assert.ok(warnings.some((w) => w.includes('auto_apply_families')));
        assert.ok(warnings.some((w) => w.includes('report_only_paths')));
      } finally {
        console.warn = originalWarn;
      }
    });

    it('absent/empty ⇒ undefined', () => {
      assert.equal(parseSelfImprover(undefined), undefined);
      assert.equal(parseSelfImprover({}), undefined);
      assert.equal(parseSelfImprover({ systemic: {} }), undefined);
    });

    it('an out-of-range scalar warns and falls back to the default', () => {
      const originalWarn = console.warn;
      const warnings: string[] = [];
      console.warn = (msg: string) => { warnings.push(msg); };
      try {
        const parsed = parseSelfImprover({ systemic: { window_hours: 999 } });
        assert.equal(parsed, undefined);
        assert.ok(warnings.some((w) => w.includes('window_hours')));
      } finally {
        console.warn = originalWarn;
      }
    });
  });

  describe('resolveSystemicConfig', () => {
    it('fills defaults and lifts max_catchup_hours to window_hours', () => {
      const cfg = resolveSystemicConfig({ windowHours: 48, maxCatchupHours: 24 });
      assert.equal(cfg.windowHours, 48);
      assert.equal(cfg.maxCatchupHours, 48);
      assert.equal(cfg.enabled, DEFAULT_SYSTEMIC_CONFIG.enabled);
      assert.equal(cfg.backlogMaxPerNight, DEFAULT_SYSTEMIC_CONFIG.backlogMaxPerNight);
    });

    it('undefined input resolves to the defaults', () => {
      const cfg = resolveSystemicConfig();
      assert.deepStrictEqual(cfg, DEFAULT_SYSTEMIC_CONFIG);
    });
  });
});
