import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { repoRootFromModule } from '../src/lib/git-root.js';

// Dynamic import (runtime, not static) so these tests compile and load against
// UNCHANGED scheduler.ts: execWithSpawnRetry is not exported there yet, so the
// named binding is undefined — yielding a clean runtime assertion failure (RED)
// rather than a build-breaking TS2305. After the export is added, the same file
// turns GREEN.
async function loadScheduler(): Promise<any> {
  return import('../src/scheduler.js');
}

describe('execWithSpawnRetry (EPERM resilience)', () => {
  it('spawn EPERM on first two attempts then success — resolves, exec called 3x', async () => {
    const { execWithSpawnRetry } = await loadScheduler();
    assert.ok(typeof execWithSpawnRetry === 'function', 'execWithSpawnRetry must be exported from scheduler.ts');

    let calls = 0;
    const mockExec = async (_cmd: string) => {
      calls++;
      if (calls < 3) {
        const err: any = new Error('spawn EPERM');
        err.code = 'EPERM';
        throw err;
      }
      return { stdout: 'registered', stderr: '' };
    };

    const result = await execWithSpawnRetry('schtasks /create', { attempts: 3, delayMs: 0, execFn: mockExec });
    assert.equal(result.stdout, 'registered');
    assert.equal(calls, 3);
  });

  it('non-spawn error (Access is denied) — rejects immediately, exec called once', async () => {
    const { execWithSpawnRetry } = await loadScheduler();
    assert.ok(typeof execWithSpawnRetry === 'function', 'execWithSpawnRetry must be exported from scheduler.ts');

    let calls = 0;
    const mockExec = async (_cmd: string) => {
      calls++;
      const err: any = new Error('ERROR: Access is denied');
      err.code = 'EACCES';
      throw err;
    };

    await assert.rejects(
      () => execWithSpawnRetry('schtasks /create', { attempts: 3, delayMs: 0, execFn: mockExec }),
      (err: any) => {
        assert.ok(/ERROR: Access is denied/.test(err.message), 'should propagate the non-spawn error');
        assert.equal(calls, 1, 'non-spawn error must not retry');
        return true;
      },
    );
  });

  it('EPERM on all attempts — rejects after `attempts` tries, exec called attempts times', async () => {
    const { execWithSpawnRetry } = await loadScheduler();
    assert.ok(typeof execWithSpawnRetry === 'function', 'execWithSpawnRetry must be exported from scheduler.ts');

    let calls = 0;
    const mockExec = async (_cmd: string) => {
      calls++;
      const err: any = new Error('spawn EPERM');
      err.code = 'EPERM';
      throw err;
    };

    await assert.rejects(
      () => execWithSpawnRetry('schtasks /create', { attempts: 3, delayMs: 0, execFn: mockExec }),
      /spawn EPERM/,
    );
    assert.equal(calls, 3);
  });

  it('spawn EBUSY on first attempt then success — resolves, exec called 2x', async () => {
    const { execWithSpawnRetry } = await loadScheduler();
    assert.ok(typeof execWithSpawnRetry === 'function', 'execWithSpawnRetry must be exported from scheduler.ts');

    let calls = 0;
    const mockExec = async (_cmd: string) => {
      calls++;
      if (calls < 2) {
        const err: any = new Error('spawn EBUSY resource busy');
        err.code = 'EBUSY';
        throw err;
      }
      return { stdout: 'ok', stderr: '' };
    };

    const result = await execWithSpawnRetry('schtasks /create', { attempts: 3, delayMs: 0, execFn: mockExec });
    assert.equal(result.stdout, 'ok');
    assert.equal(calls, 2);
  });
});

describe('registerTask command sequence (source inspection)', () => {
  it('no longer uses schtasks /delete — single /create with /f', async () => {
    const repoRoot = await repoRootFromModule(__filename);
    const src = readFileSync(`${repoRoot}/pa/src/scheduler.ts`, 'utf8');

    const rtStart = src.indexOf('const registerTask');
    assert.ok(rtStart >= 0, 'registerTask should be defined in scheduler.ts');
    const rtEnd = src.indexOf('const taskExists', rtStart);
    assert.ok(rtEnd > rtStart, 'taskExists should follow registerTask');
    const registerTaskSrc = src.slice(rtStart, rtEnd);

    // Dropping /delete: /create /f overwrites in place, eliminating the gap
    // where a failed /delete leaves the task missing.
    assert.equal(
      registerTaskSrc.includes('schtasks /delete'),
      false,
      'registerTask must NOT call schtasks /delete — /create /f overwrites in place',
    );
    // Must route the /create through the EPERM-retry helper.
    assert.ok(
      registerTaskSrc.includes('execWithSpawnRetry'),
      'registerTask must use execWithSpawnRetry for the /create call',
    );
    // 2026-10-25 bisect: `wscript ...vbs` on the schtasks.exe command line
    // EPERMs under AV when the parent is node.exe — registerTask must build the
    // task via /create /xml (action inside the file, not on the command line)
    // and must NOT carry a wscript /tr action on the exec line.
    assert.ok(
      registerTaskSrc.includes('schtasksCreateXmlLine'),
      'registerTask must register via schtasksCreateXmlLine (/create /xml)',
    );
    assert.ok(
      registerTaskSrc.includes('buildCatchupTaskXml'),
      'registerTask must generate the task XML via buildCatchupTaskXml',
    );
    const execArg = registerTaskSrc.match(/execWithSpawnRetry\(([^)]*)\)/)?.[1] ?? '';
    assert.equal(
      execArg.includes('schtasksCreateLine'),
      false,
      'the /create line fed to exec must be the /xml form — /tr wscript on the command line EPERMs under AV',
    );
  });

  it('buildCatchupTaskXml emits the /sc minute /mo 1-equivalent TimeTrigger + wscript exec', async () => {
    const { buildCatchupTaskXml } = await loadScheduler();
    assert.ok(typeof buildCatchupTaskXml === 'function', 'buildCatchupTaskXml must be exported from scheduler.ts');
    const xml = buildCatchupTaskXml('PA-Catchup', 'C:\\Users\\user\\.pa\\run-catchup-hidden.vbs');
    assert.match(xml, /<TimeTrigger>[\s\S]*?<Interval>PT1M<\/Interval>[\s\S]*?<\/TimeTrigger>/,
      'XML must carry the minutely PT1M repetition (schtasks /sc minute /mo 1 equivalent)');
    assert.match(xml, /<Command>wscript\.exe<\/Command>/, 'XML exec must run wscript.exe');
    assert.ok(xml.includes('C:\\Users\\user\\.pa\\run-catchup-hidden.vbs'), 'XML must carry the launcher path');
    assert.match(xml, /<URI>\\PA-Catchup<\/URI>/, 'XML must name the task');
  });
});
