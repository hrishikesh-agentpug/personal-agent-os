import './test-env-guard.js';
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { writeFileSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createTempPaHome, cleanup } from './helpers.js';
import {
  scheduledTaskName,
  deriveScheduledTaskName,
  relayPollerTaskName,
  parseWhoamiUserCsv,
  classifyTaskOwnership,
  taskLogonType,
  taskPrincipalUserId,
  decideCatchupRegistration,
} from '../src/scheduler.js';
import { readTaskSuffixSync } from '../src/lib/profiles.js';

const H = join(tmpdir(), 'fow-home', '.pa');
const O = join(tmpdir(), 'fow-other', '.pa');
const SID_ALICE = 'S-1-5-21-1000000001-1000000002-1000000003-1001';
const SID_BOB = 'S-1-5-21-1000000001-1000000002-1000000003-1002';

function taskXml(userId: string | null, logonType: string | null): string {
  const principal = [
    userId === null ? '' : `      <UserId>${userId}</UserId>\r\n`,
    logonType === null ? '' : `      <LogonType>${logonType}</LogonType>\r\n`,
  ].join('');
  return (
    '<?xml version="1.0" encoding="UTF-16"?>\r\n' +
    '<Task version="1.2" xmlns="http://schemas.microsoft.com/windows/2004/02/mit/task">\r\n' +
    '  <Principals>\r\n' +
    '    <Principal id="Author">\r\n' +
    principal +
    '      <RunLevel>LeastPrivilege</RunLevel>\r\n' +
    '    </Principal>\r\n' +
    '  </Principals>\r\n' +
    '</Task>\r\n'
  );
}

function tmpConfig(content: string | null): { path: string; done: () => void } {
  const dir = mkdtempSync(join(tmpdir(), 'fow-cfg-'));
  const path = join(dir, 'config.yaml');
  if (content !== null) writeFileSync(path, content, 'utf8');
  return { path, done: () => rmSync(dir, { recursive: true, force: true }) };
}

describe('scheduledTaskName instance suffix (family own-account wave)', () => {
  it('T1 operator case (default home, no suffix) keeps the bare name', () => {
    const saved = process.env.PA_HOME;
    try {
      assert.equal(deriveScheduledTaskName('PA-Catchup', H, H, null), 'PA-Catchup');
    } finally {
      if (saved === undefined) delete process.env.PA_HOME; else process.env.PA_HOME = saved;
    }
  });

  it('T2 suffix on the default home appends -family1', () => {
    const saved = process.env.PA_HOME;
    try {
      assert.equal(deriveScheduledTaskName('PA-Catchup', H, H, 'family1'), 'PA-Catchup-family1');
      assert.equal(deriveScheduledTaskName('PA-VoiceInbox-Server', H, H, 'family1'), 'PA-VoiceInbox-Server-family1');
    } finally {
      if (saved === undefined) delete process.env.PA_HOME; else process.env.PA_HOME = saved;
    }
  });

  it('T3 non-default home hashes, suffix goes after the hash', () => {
    const saved = process.env.PA_HOME;
    try {
      const hashed = deriveScheduledTaskName('PA-Catchup', O, H, null);
      assert.match(hashed, /^PA-Catchup-[0-9a-f]{8}$/);
      assert.equal(deriveScheduledTaskName('PA-Catchup', O, H, 'family1'), hashed + '-family1');
    } finally {
      if (saved === undefined) delete process.env.PA_HOME; else process.env.PA_HOME = saved;
    }
  });

  it('T4 readTaskSuffixSync is tolerant and independent of profile.name', () => {
    const saved = process.env.PA_HOME;
    try {
      const missing = tmpConfig(null);
      try { assert.equal(readTaskSuffixSync(missing.path), null); } finally { missing.done(); }
      const cases: Array<[string, string | null]> = [
        ['profile:\n  name: "x"\n', null],
        ['profile:\n  task_suffix: family1\n', 'family1'],
        ['profile:\n  task_suffix: "Bad Suffix!"\n', null],
        ['profile:\n  task_suffix: 42\n', null],
        ['profile: [', null],
      ];
      for (const [yaml, expected] of cases) {
        const c = tmpConfig(yaml);
        try { assert.equal(readTaskSuffixSync(c.path), expected, JSON.stringify(yaml)); } finally { c.done(); }
      }
    } finally {
      if (saved === undefined) delete process.env.PA_HOME; else process.env.PA_HOME = saved;
    }
  });

  it('T5 scheduledTaskName and relayPollerTaskName read the suffix from PA_HOME config', async () => {
    const saved = process.env.PA_HOME;
    const dir = await createTempPaHome();
    try {
      const a = scheduledTaskName('PA-Catchup');
      assert.match(a, /^PA-Catchup-[0-9a-f]{8}$/);
      assert.equal(relayPollerTaskName(), 'PA-VoiceInbox-RelayPoller');
      writeFileSync(join(dir, 'config.yaml'), 'profile:\n  task_suffix: family1\n', 'utf8');
      assert.equal(scheduledTaskName('PA-Catchup'), a + '-family1');
      assert.equal(relayPollerTaskName(), 'PA-VoiceInbox-RelayPoller-family1');
    } finally {
      await cleanup(dir);
      if (saved === undefined) delete process.env.PA_HOME; else process.env.PA_HOME = saved;
    }
  });

  it('T6 parseWhoamiUserCsv reads whoami.exe csv and rejects the GNU shape', () => {
    const saved = process.env.PA_HOME;
    try {
      assert.deepEqual(
        parseWhoamiUserCsv(`"host-1\\alice","${SID_ALICE}"\r\n`),
        { qualifiedName: 'host-1\\alice', sid: SID_ALICE },
      );
      assert.deepEqual(parseWhoamiUserCsv('alice\n'), { qualifiedName: null, sid: null });
      assert.deepEqual(parseWhoamiUserCsv(''), { qualifiedName: null, sid: null });
    } finally {
      if (saved === undefined) delete process.env.PA_HOME; else process.env.PA_HOME = saved;
    }
  });

  it('T7 classifyTaskOwnership', () => {
    const saved = process.env.PA_HOME;
    try {
      const alice = { sid: SID_ALICE, username: 'alice' };
      const bob = { sid: SID_BOB, username: 'bob' };
      assert.equal(classifyTaskOwnership(null, alice), 'absent');
      assert.equal(classifyTaskOwnership('', alice), 'absent');
      assert.equal(classifyTaskOwnership(taskXml(SID_ALICE, 'InteractiveToken'), alice), 'same-account');
      assert.equal(classifyTaskOwnership(taskXml(SID_ALICE, 'InteractiveToken'), bob), 'other-account');
      assert.equal(classifyTaskOwnership(taskXml(SID_ALICE, 'InteractiveToken'), { sid: null, username: 'alice' }), 'unknown');
      assert.equal(classifyTaskOwnership(taskXml('HOST-1\\Alice', 'Password'), alice), 'same-account');
      assert.equal(classifyTaskOwnership(taskXml('HOST-1\\bob', 'Password'), alice), 'other-account');
      assert.equal(classifyTaskOwnership(taskXml(null, 'InteractiveToken'), alice), 'unknown');
    } finally {
      if (saved === undefined) delete process.env.PA_HOME; else process.env.PA_HOME = saved;
    }
  });

  it('T8 taskLogonType and taskPrincipalUserId read the principal', () => {
    const saved = process.env.PA_HOME;
    try {
      assert.equal(taskLogonType(taskXml(SID_ALICE, 'InteractiveToken')), 'InteractiveToken');
      assert.equal(taskLogonType(taskXml(SID_ALICE, 'Password')), 'Password');
      assert.equal(taskPrincipalUserId(taskXml(SID_ALICE, 'Password')), SID_ALICE);
    } finally {
      if (saved === undefined) delete process.env.PA_HOME; else process.env.PA_HOME = saved;
    }
  });

  it('T9 decideCatchupRegistration full table', () => {
    const saved = process.env.PA_HOME;
    try {
      assert.equal(decideCatchupRegistration('absent', null), 'register');
      assert.equal(decideCatchupRegistration('same-account', 'InteractiveToken'), 'register');
      assert.equal(decideCatchupRegistration('same-account', 'Password'), 'keep-background');
      assert.equal(decideCatchupRegistration('same-account', null), 'register');
      for (const lt of [null, 'InteractiveToken', 'Password']) {
        assert.equal(decideCatchupRegistration('other-account', lt), 'refuse');
        assert.equal(decideCatchupRegistration('unknown', lt), 'refuse');
      }
    } finally {
      if (saved === undefined) delete process.env.PA_HOME; else process.env.PA_HOME = saved;
    }
  });
});
