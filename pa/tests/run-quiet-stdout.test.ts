import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { runQuietStdout } from '../src/commands/verify-install.js';

// Regression pin (WP-07, 2026-10-28): runQuietStdout diverts STRING chatter to
// stderr so `--json` output stays machine-pure, but must NEVER divert binary
// chunks. Under `node --test` file-child mode (NODE_TEST_CONTEXT=child-v8) the
// child's own v8-serializer reporter streams binary frames through
// process.stdout.write; diverting one to stderr both loses the event in the
// parent's report and lands UTF-8-mangled binary in the TAP stream (the
// "Binary file matches" NUL pollution). This test's own capture shim passes
// Buffers through for the same reason — a swallow-all shim would eat this
// file's own reporter events and misreport its subtests.
describe('runQuietStdout', () => {
  it('diverts string chunks to stderr, lets binary chunks reach stdout unchanged', async () => {
    const stdoutSeen: Buffer[] = [];
    const stderrSeen: Buffer[] = [];
    const origOut = process.stdout.write.bind(process.stdout);
    const origErr = process.stderr.write.bind(process.stderr);
    (process.stdout as any).write = ((chunk: any, ...rest: any[]) => {
      const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(String(chunk));
      stdoutSeen.push(buf);
      // String chatter is safe to drop. Binary passes through — swallowing
      // reporter frames would corrupt this file's own event stream — EXCEPT
      // under `node --test` file-child mode (NODE_TEST_CONTEXT=child-v8),
      // where stdout IS the serialized reporter channel: forwarding the
      // injected binary splices raw bytes into the event stream and the
      // parent's deserializer desyncs, hanging the suite forever at
      // "TAP version 13" (proven 2026-10-31 with a minimal probe file). The
      // captures above still pin the divert-defect: a runQuietStdout that
      // diverts binary chunks lands them in stderrSeen instead of stdoutSeen,
      // and the assertions below fire either way.
      if (typeof chunk === 'string') return true;
      if (process.env.NODE_TEST_CONTEXT === 'child-v8') return true;
      return origOut(chunk, ...rest);
    }) as any;
    (process.stderr as any).write = ((chunk: any, ...rest: any[]) => {
      stderrSeen.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(String(chunk)));
      return true;
    }) as any;
    const binary = Buffer.from([0xff, 0x0f, 0x00, 0x11, 0x80, 0x7f]);
    try {
      await runQuietStdout(async () => {
        process.stdout.write('chatter line one\n');
        process.stdout.write(binary);
        process.stdout.write('chatter line two\n');
      });
    } finally {
      (process.stdout as any).write = origOut;
      (process.stderr as any).write = origErr;
    }

    // CAN-FAIL anchor: the binary chunk must have reached stdout byte-identical.
    assert.deepEqual(
      stdoutSeen.filter((b) => b.equals(binary)),
      [binary],
      'binary chunk must reach stdout untouched (diverting it is the TAP-pollution defect)',
    );
    // String chatter went to stderr, not stdout.
    const outText = Buffer.concat(stdoutSeen).toString('utf8');
    const errText = Buffer.concat(stderrSeen).toString('utf8');
    assert.equal(outText.includes('chatter'), false, 'string chatter must not reach stdout');
    assert.match(errText, /chatter line one/);
    assert.match(errText, /chatter line two/);
  });

  it('restores process.stdout.write after fn resolves and after fn throws', async () => {
    // Reference-identity against the pre-call write can never hold:
    // runQuietStdout restores via `.bind(process.stdout)`, which returns a NEW
    // function object even when nothing was diverted. Pin the restore
    // behaviorally instead — the diversion shim observed DURING fn must be
    // gone after fn resolves and after fn throws.
    let shimDuringFn: unknown;
    await runQuietStdout(async () => { shimDuringFn = process.stdout.write; });
    assert.notEqual(process.stdout.write, shimDuringFn);
    let shimDuringThrow: unknown;
    await assert.rejects(
      runQuietStdout(async () => { shimDuringThrow = process.stdout.write; throw new Error('boom'); }),
      /boom/,
    );
    assert.notEqual(process.stdout.write, shimDuringThrow);
  });
});
