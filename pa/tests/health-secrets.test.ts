import { describe, it, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { createTempPaHome, createTempSecrets, cleanup } from './helpers.js';
import { checkSecrets } from '../src/commands/health.js';

let tempDir: string;

beforeEach(async () => {
  tempDir = await createTempPaHome();
});

afterEach(async () => {
  await cleanup(tempDir);
});

describe('checkSecrets (pa health) — post-excision matrix (WP-06)', () => {
  it('reports FAIL when secrets.env does not exist', async () => {
    const result = await checkSecrets();
    assert.equal(result.status, 'FAIL');
    assert.match(result.detail, /not found/);
    // Post-excision: the ONLY required key is the operator principal.
    assert.match(result.detail, /PA_OPERATOR_USER_ID/);
    assert.doesNotMatch(result.detail, /TELEGRAM/);
  });

  it('reports FAIL (not a false-positive OK) for a scaffold with commented placeholder lines only', async () => {
    // Mirrors the scaffold shape: key names only ever appear inside comment
    // lines, never as real assignments. The old substring check
    // (`content.includes('KEY=')`) matched this comment text and reported OK
    // on a totally unconfigured install — loadSecrets' real parser must not.
    const scaffold = [
      '# KEY=VALUE pairs injected into worker environment.',
      '#',
      '# Minimum required keys:',
      '#   PA_OPERATOR_USER_ID=<your operator principal id>',
      '',
    ].join('\n');
    await createTempSecrets(tempDir, scaffold);
    const result = await checkSecrets();
    assert.equal(result.status, 'FAIL', 'a totally unconfigured scaffold must not report OK');
    assert.match(result.detail, /PA_OPERATOR_USER_ID/);
    assert.doesNotMatch(result.detail, /TELEGRAM/);
  });

  it('reports OK when the principal has a real value in secrets.env only', async () => {
    await createTempSecrets(tempDir, 'PA_OPERATOR_USER_ID=555000111\n');
    const result = await checkSecrets();
    assert.equal(result.status, 'OK');
    assert.equal(result.detail, 'required keys present');
  });

  it('reports OK for a quoted value (matches loadSecrets\' own quote-stripping)', async () => {
    await createTempSecrets(tempDir, 'PA_OPERATOR_USER_ID="555000111"\n');
    const result = await checkSecrets();
    assert.equal(result.status, 'OK');
  });

  it('reports FAIL when the only key is present-but-empty (the falsy-assignment class)', async () => {
    await createTempSecrets(tempDir, 'PA_OPERATOR_USER_ID=\n');
    const result = await checkSecrets();
    assert.equal(result.status, 'FAIL');
    assert.match(result.detail.split('Fix:')[0], /PA_OPERATOR_USER_ID/);
  });

  it('secrets.env unreadable but the principal in the environment ⇒ OK-with-note', async () => {
    const prev = process.env.PA_OPERATOR_USER_ID;
    process.env.PA_OPERATOR_USER_ID = '555000222';
    try {
      // Point PA_HOME at a dir with NO secrets.env (the createTempPaHome home
      // has none until createTempSecrets runs) — the env-only resolution arm.
      const result = await checkSecrets();
      assert.equal(result.status, 'OK');
      assert.match(result.detail, /environment/);
    } finally {
      if (prev === undefined) delete process.env.PA_OPERATOR_USER_ID;
      else process.env.PA_OPERATOR_USER_ID = prev;
    }
  });
});
