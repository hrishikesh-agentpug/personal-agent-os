/**
 * Knowledge-base reader tests (vi-19787afc4b2e): the parser's chrome drops
 * and summary fallback, the caps (256 KB per file, 200 lines per section,
 * 60 topic docs / 20 domain docs), consolidated-DESC ordering with
 * missing-last, and fail-soft behavior on missing roots. Every test passes
 * fixture dirs through the `readKnowledgeBase(roots?)` seam — none ever
 * touch the operator's real topic brains or Ecosystem KB.
 */

import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { defaultKbRoots, readKnowledgeBase, readKnowledgeBaseFor, type KbRoots } from '../kb.js';

/** One temp KB tree per test; rmSync in a finally (the makeLedger idiom). */
function makeKbFixture(): { dir: string; roots: KbRoots; cleanup: () => void } {
  const dir = mkdtempSync(join(tmpdir(), 'voice-inbox-kb-'));
  const topicsDir = join(dir, 'topic-brains');
  const domainsDir = join(dir, 'ecosystem-kb');
  mkdirSync(topicsDir, { recursive: true });
  mkdirSync(domainsDir, { recursive: true });
  return {
    dir,
    roots: { topicsDir, domainsDir },
    cleanup: () => rmSync(dir, { recursive: true, force: true }),
  };
}

/** Write `<topicsDir>/<id>/BRAIN.md` in one call. */
function writeTopicBrain(roots: KbRoots, id: string, raw: string): void {
  mkdirSync(join(roots.topicsDir, id), { recursive: true });
  writeFileSync(join(roots.topicsDir, id, 'BRAIN.md'), raw, 'utf8');
}

/** Every section line across a doc, flattened — the chrome-drop assertions
 * run against this so a dropped line cannot hide in a later section. */
function allLines(doc: { sections: Array<{ lines: string[] }> }): string[] {
  return doc.sections.flatMap((s) => s.lines);
}

const TOPIC_BRAIN = [
  '<!-- topic-brain: consolidated=2026-09-12T22:36:09.562323+05:30 covers=2026-09-05..2026-09-12 -->',
  '',
  '# feature-changes',
  '',
  '',
  '',
  '> Summary: Terminal layout auto-restore via WezTerm + resurrect plugin',
  '',
  '## Current state',
  '',
  '- WezTerm config live; startup restore works',
  '- GPU driver crash loses only in-flight state',
  'Restore replaces the Windows Terminal workflow.',
  '',
  '## Decisions & conventions',
  '',
  '- One pane per topic workspace',
  '> A blockquote line that must be dropped.',
  '- Panes are named, never numbered',
  '',
  '## Open threads',
  '',
  '- Scrollback capture format undecided',
  '',
  '## KB pointers',
  '',
  '- See the resurrect plugin docs',
  '',
  'Other topics: see the INDEX at C:/example-checkout/topic-brains/INDEX.md',
  'Central brain: C:/example-checkout/CLAUDE.md — framework truths and routing; this file holds only this topic\'s knowledge.',
].join('\n');

const DOMAIN_FILE = [
  '> Note: living document, consolidated nightly. Do not edit by hand.',
  '',
  'Open tasks, follow-ups, and commitments from PA conversations. Organized by urgency.',
  '',
  '> **Skill instructions**: read the Urgent section before every triage pass.',
  '',
  '## Urgent / Medical',
  '',
  '<!-- LIVING SECTION -->',
  '',
  '- [KAI-001] Book the annual physical.',
  '- [KAI-002] Refill the prescription.',
  '',
  '### Entry Name',
  '',
  'Background prose under the entry heading.',
].join('\n');

describe('kb parser (vi-19787afc4b2e)', () => {
  it('topic brain: title, summary, consolidated, sections parse; chrome drops', () => {
    const f = makeKbFixture();
    try {
      writeTopicBrain(f.roots, 'id-a', TOPIC_BRAIN);
      const kb = readKnowledgeBase(f.roots);
      assert.equal(kb.topics.length, 1);
      const doc = kb.topics[0];
      assert.equal(doc.id, 'id-a');
      assert.equal(doc.title, 'feature-changes');
      assert.equal(doc.summary, 'Terminal layout auto-restore via WezTerm + resurrect plugin');
      assert.equal(doc.consolidated, '2026-09-12T22:36:09.562323+05:30');
      assert.deepEqual(
        doc.sections.map((s) => s.heading),
        ['Current state', 'Decisions & conventions', 'Open threads', 'KB pointers']
      );
      const lines = allLines(doc);
      for (const line of lines) {
        assert.ok(!line.startsWith('>'), `blockquote survived: ${line}`);
        assert.ok(!line.startsWith('<!--'), `comment survived: ${line}`);
        assert.ok(!line.includes('Other topics:'), `footer survived: ${line}`);
        assert.ok(!line.includes('Central brain:'), `footer survived: ${line}`);
      }
      // Bullet lines preserved verbatim — markers included: the PWA's kb
      // card groups consecutive '- ' runs into lists itself (inline
      // formatting is a client concern; parseKbDoc strips only ATX hashes).
      const current = doc.sections[0].lines;
      assert.deepEqual(current, [
        '- WezTerm config live; startup restore works',
        '- GPU driver crash loses only in-flight state',
        'Restore replaces the Windows Terminal workflow.',
      ]);
    } finally {
      f.cleanup();
    }
  });

  it('domain file: preamble drops, first surviving preamble line becomes summary, ATX markers strip', () => {
    const f = makeKbFixture();
    try {
      writeFileSync(join(f.roots.domainsDir, 'Action Items.md'), DOMAIN_FILE, 'utf8');
      const kb = readKnowledgeBase(f.roots);
      assert.equal(kb.domains.length, 1);
      const doc = kb.domains[0];
      assert.equal(doc.id, 'Action Items');
      // No `> Summary: ` line: the FIRST preamble line surviving the drops
      // (the blockquoted note is dropped) becomes the summary.
      assert.equal(
        doc.summary,
        'Open tasks, follow-ups, and commitments from PA conversations. Organized by urgency.'
      );
      const lines = allLines(doc);
      for (const line of lines) {
        assert.ok(!line.includes('### '), `ATX marker survived: ${line}`);
        assert.ok(!line.startsWith('#'), `ATX marker survived: ${line}`);
        assert.ok(!line.startsWith('<!--'), `comment survived: ${line}`);
      }
      // `### Entry Name` keeps its TEXT with the hashes stripped.
      assert.ok(lines.includes('Entry Name'), 'entry heading text missing');
      assert.ok(lines.includes('- [KAI-001] Book the annual physical.'));
    } finally {
      f.cleanup();
    }
  });

  it('caps: 200 lines per section', () => {
    const f = makeKbFixture();
    try {
      const lines: string[] = [];
      for (let i = 0; i < 250; i++) lines.push(`- line ${i}`);
      writeFileSync(
        join(f.roots.domainsDir, 'big.md'),
        ['## Big', '', ...lines].join('\n'),
        'utf8'
      );
      const kb = readKnowledgeBase(f.roots);
      assert.equal(kb.domains.length, 1);
      assert.deepEqual(kb.domains[0].sections.map((s) => s.lines.length), [200]);
      assert.equal(kb.domains[0].sections[0].lines[0], '- line 0');
      assert.equal(kb.domains[0].sections[0].lines[199], '- line 199');
    } finally {
      f.cleanup();
    }
  });

  it('caps: 60 topic docs, consolidated DESC, missing-consolidated last', () => {
    const f = makeKbFixture();
    try {
      const pad = (n: number) => String(n).padStart(2, '0');
      // Dirs 0..59 carry consolidated stamps where a LARGER dir index means
      // an OLDER timestamp; dirs 60/61 carry none (sort last, then cut).
      for (let k = 0; k < 62; k++) {
        const stamp =
          k < 60
            ? `<!-- topic-brain: consolidated=2026-09-12T17:00:${pad(59 - k)}Z -->`
            : '';
        writeTopicBrain(
          f.roots,
          `topic-${pad(k)}`,
          ['# title', stamp, '> Summary: s', '', '## One', '', '- a'].filter(Boolean).join('\n')
        );
      }
      const kb = readKnowledgeBase(f.roots);
      assert.equal(kb.topics.length, 60);
      const first = kb.topics[0];
      assert.equal(first.id, 'topic-00');
      assert.equal(first.consolidated, '2026-09-12T17:00:59Z'); // newest
      for (let i = 1; i < kb.topics.length; i++) {
        const prev = kb.topics[i - 1].consolidated ?? '';
        const cur = kb.topics[i].consolidated ?? '';
        assert.ok(prev >= cur, `order broken at ${i}: ${prev} < ${cur}`);
      }
      // The two missing-consolidated docs sorted last and were cut.
      assert.ok(!kb.topics.some((d) => d.id === 'topic-60'));
      assert.ok(!kb.topics.some((d) => d.id === 'topic-61'));
      assert.ok(kb.topics.every((d) => d.consolidated !== null));
    } finally {
      f.cleanup();
    }
  });

  it('caps: 20 domain docs, title ASC', () => {
    const f = makeKbFixture();
    try {
      const pad = (n: number) => String(n).padStart(2, '0');
      for (let k = 1; k <= 21; k++) {
        writeFileSync(
          join(f.roots.domainsDir, `doc-${pad(k)}.md`),
          `# Doc ${pad(k)}\n\nIntro line ${k}.\n`,
          'utf8'
        );
      }
      const kb = readKnowledgeBase(f.roots);
      assert.equal(kb.domains.length, 20);
      assert.equal(kb.domains[0].title, 'Doc 01');
      assert.equal(kb.domains[19].title, 'Doc 20');
      assert.ok(!kb.domains.some((d) => d.title === 'Doc 21'));
    } finally {
      f.cleanup();
    }
  });

  it('missing root dirs yield empty lists, never a throw', () => {
    const f = makeKbFixture();
    try {
      const kb = readKnowledgeBase({
        topicsDir: join(f.dir, 'nope-topics'),
        domainsDir: join(f.dir, 'nope-domains'),
      });
      assert.deepEqual(kb, { topics: [], domains: [] });
    } finally {
      f.cleanup();
    }
  });

  it('skips topic dirs without BRAIN.md, non-md files, and files over 256 KB', () => {
    const f = makeKbFixture();
    try {
      // A topic dir with no BRAIN.md — skipped entirely.
      mkdirSync(join(f.roots.topicsDir, 'no-brain'), { recursive: true });
      writeFileSync(join(f.roots.topicsDir, 'no-brain', 'README.md'), 'not a brain', 'utf8');
      // A valid topic dir for the control.
      writeTopicBrain(f.roots, 'real-topic', '# real\n\n> Summary: real summary\n');
      // A non-md file in domains — skipped.
      writeFileSync(join(f.roots.domainsDir, 'notes.txt'), 'plain notes', 'utf8');
      // A 257 KB .md file — skipped (over the 256 KB cap).
      writeFileSync(join(f.roots.domainsDir, 'huge.md'), 'x'.repeat(257 * 1024), 'utf8');
      // An under-cap domain file for the control.
      writeFileSync(join(f.roots.domainsDir, 'small.md'), '# Small\n\nSmall domain note.\n', 'utf8');

      const kb = readKnowledgeBase(f.roots);
      assert.deepEqual(kb.topics.map((d) => d.id), ['real-topic']);
      assert.equal(kb.topics[0].summary, 'real summary');
      assert.deepEqual(kb.domains.map((d) => d.id), ['small']);
    } finally {
      f.cleanup();
    }
  });

  it('a doc with zero sections is kept', () => {
    const f = makeKbFixture();
    try {
      writeTopicBrain(f.roots, 'bare', '# name\n\n> Summary: nothing to section yet\n');
      const kb = readKnowledgeBase(f.roots);
      assert.equal(kb.topics.length, 1);
      assert.equal(kb.topics[0].title, 'name');
      assert.equal(kb.topics[0].summary, 'nothing to section yet');
      assert.deepEqual(kb.topics[0].sections, []);
    } finally {
      f.cleanup();
    }
  });

  it('folded-into topics are excluded while a live one is kept', () => {
    const f = makeKbFixture();
    try {
      writeTopicBrain(
        f.roots,
        'folded-a',
        '<!-- topic-brain: consolidated=2026-09-12T10:00:00Z folded-into=live-b -->\n\n# folded-a\n\n> Summary: retired\n'
      );
      writeTopicBrain(
        f.roots,
        'live-b',
        '<!-- topic-brain: consolidated=2026-09-12T09:00:00Z -->\n\n# live-b\n\n> Summary: still live\n'
      );
      const kb = readKnowledgeBase(f.roots);
      assert.deepEqual(kb.topics.map((d) => d.id), ['live-b']);
    } finally {
      f.cleanup();
    }
  });

  it('folded topics do not count toward the KB_TOPICS_MAX cap', () => {
    const f = makeKbFixture();
    try {
      const pad = (n: number) => String(n).padStart(2, '0');
      // 60 live topics (fills the cap exactly) + 5 folded topics that must
      // NOT displace any of the 60 live ones.
      for (let k = 0; k < 60; k++) {
        writeTopicBrain(
          f.roots,
          `live-${pad(k)}`,
          `<!-- topic-brain: consolidated=2026-09-12T17:00:${pad(59 - k)}Z -->\n\n# live-${pad(k)}\n\n> Summary: s\n`
        );
      }
      for (let k = 0; k < 5; k++) {
        writeTopicBrain(
          f.roots,
          `folded-${pad(k)}`,
          `<!-- topic-brain: consolidated=2026-09-12T18:00:${pad(k)}Z folded-into=live-00 -->\n\n# folded-${pad(k)}\n\n> Summary: retired\n`
        );
      }
      const kb = readKnowledgeBase(f.roots);
      assert.equal(kb.topics.length, 60);
      assert.ok(kb.topics.every((d) => !d.id.startsWith('folded-')));
      assert.ok(kb.topics.some((d) => d.id === 'live-59'));
    } finally {
      f.cleanup();
    }
  });

  it('title falls back to the first `# ` line anywhere when no preamble title exists, and that line is not emitted as a section line', () => {
    const f = makeKbFixture();
    try {
      const raw = [
        '<!-- topic-brain: consolidated=2026-09-12T10:00:00Z -->',
        '',
        '## Absorbed from X',
        '',
        '- some absorbed content',
        '',
        '# Shopping',
        '',
        '## Current state',
        '',
        '- buy milk',
      ].join('\n');
      writeTopicBrain(f.roots, 'shop-id', raw);
      const kb = readKnowledgeBase(f.roots);
      assert.equal(kb.topics.length, 1);
      const doc = kb.topics[0];
      assert.equal(doc.title, 'Shopping');
      const lines = allLines(doc);
      assert.ok(!lines.includes('Shopping'), 'title line leaked into a section');
      assert.ok(!lines.some((l) => l.includes('# Shopping')), 'raw title line leaked into a section');
    } finally {
      f.cleanup();
    }
  });

  it('title falls back to the dir id when no `# ` line exists anywhere', () => {
    const f = makeKbFixture();
    try {
      writeTopicBrain(f.roots, 'no-title-id', '## Section only\n\n- content\n');
      const kb = readKnowledgeBase(f.roots);
      assert.equal(kb.topics.length, 1);
      assert.equal(kb.topics[0].title, 'no-title-id');
    } finally {
      f.cleanup();
    }
  });
});

describe('defaultKbRoots has no operator-path fallback (AI-264)', () => {
  it('unset PA_KB_SOURCES_PATH yields no domains dir that exists; set value rides dirname()', () => {
    // PA_HOME must be pinned to a secrets-less temp dir too: with env unset
    // defaultKbRoots falls back to <PA_HOME>/secrets.env (kbSourcesFromSecrets),
    // so a live deployment's key would otherwise leak into this assertion.
    const home = mkdtempSync(join(tmpdir(), 'kb-home-'));
    const prev = process.env.PA_KB_SOURCES_PATH;
    const prevHome = process.env.PA_HOME;
    try {
      delete process.env.PA_KB_SOURCES_PATH;
      process.env.PA_HOME = home;
      const roots = defaultKbRoots();
      assert.equal(roots.domainsDir, '');
      assert.doesNotMatch(roots.domainsDir, /Demo Repos|Ecosystem KB/);
      assert.deepEqual(readKnowledgeBase({ topicsDir: join(tmpdir(), 'kb-none-' + process.pid), domainsDir: roots.domainsDir }).domains, []);
      process.env.PA_KB_SOURCES_PATH = join(tmpdir(), 'somekb', 'Sources.md');
      assert.equal(defaultKbRoots().domainsDir, join(tmpdir(), 'somekb'));
    } finally {
      if (prev === undefined) delete process.env.PA_KB_SOURCES_PATH; else process.env.PA_KB_SOURCES_PATH = prev;
      if (prevHome === undefined) delete process.env.PA_HOME; else process.env.PA_HOME = prevHome;
      rmSync(home, { recursive: true, force: true });
    }
  });
});

describe('defaultKbRoots reads PA_KB_SOURCES_PATH from secrets.env when env is unset', () => {
  function withEnv(home: string | undefined, kb: string | undefined, fn: () => void): void {
    const pk = process.env.PA_KB_SOURCES_PATH;
    const ph = process.env.PA_HOME;
    try {
      if (kb === undefined) delete process.env.PA_KB_SOURCES_PATH; else process.env.PA_KB_SOURCES_PATH = kb;
      if (home === undefined) delete process.env.PA_HOME; else process.env.PA_HOME = home;
      fn();
    } finally {
      if (pk === undefined) delete process.env.PA_KB_SOURCES_PATH; else process.env.PA_KB_SOURCES_PATH = pk;
      if (ph === undefined) delete process.env.PA_HOME; else process.env.PA_HOME = ph;
    }
  }

  it('env set => env wins over secrets.env', () => {
    const home = mkdtempSync(join(tmpdir(), 'kb-home-'));
    try {
      writeFileSync(join(home, 'secrets.env'), `PA_KB_SOURCES_PATH=${join(tmpdir(), 'fromsecrets', 'Sources.md')}
`);
      withEnv(home, join(tmpdir(), 'fromenv', 'Sources.md'), () => {
        assert.equal(defaultKbRoots().domainsDir, join(tmpdir(), 'fromenv'));
      });
    } finally {
      rmSync(home, { recursive: true, force: true });
    }
  });

  it('env unset + secrets.env key (quoted) => dirname of it', () => {
    const home = mkdtempSync(join(tmpdir(), 'kb-home-'));
    try {
      writeFileSync(join(home, 'secrets.env'), `# c
OTHER=x
PA_KB_SOURCES_PATH="${join(tmpdir(), 'fromsecrets', 'Sources.md')}"
`);
      withEnv(home, undefined, () => {
        assert.equal(defaultKbRoots().domainsDir, join(tmpdir(), 'fromsecrets'));
      });
    } finally {
      rmSync(home, { recursive: true, force: true });
    }
  });

  it('neither => empty string (fail-open), missing file or missing key', () => {
    const home = mkdtempSync(join(tmpdir(), 'kb-home-'));
    try {
      withEnv(home, undefined, () => assert.equal(defaultKbRoots().domainsDir, ''));
      writeFileSync(join(home, 'secrets.env'), `OTHER=x
`);
      withEnv(home, undefined, () => assert.equal(defaultKbRoots().domainsDir, ''));
    } finally {
      rmSync(home, { recursive: true, force: true });
    }
  });

  it('spacesRoot resolves via the pa knowledge-spaces resolver under PA_HOME (WP-11 §3.7)', () => {
    const home = mkdtempSync(join(tmpdir(), 'kb-home-'));
    const pk = process.env.PA_KB_SOURCES_PATH;
    const ph = process.env.PA_HOME;
    try {
      delete process.env.PA_KB_SOURCES_PATH;
      process.env.PA_HOME = home;
      // Indexed read: pre-edit KbRoots carries no spacesRoot — the assertion
      // reds on undefined, then greens once defaultKbRoots resolves it.
      const spacesRoot = (defaultKbRoots() as unknown as Record<string, unknown>)['spacesRoot'];
      assert.equal(spacesRoot, join(home, 'spaces'));
    } finally {
      if (pk === undefined) delete process.env.PA_KB_SOURCES_PATH; else process.env.PA_KB_SOURCES_PATH = pk;
      if (ph === undefined) delete process.env.PA_HOME; else process.env.PA_HOME = ph;
      rmSync(home, { recursive: true, force: true });
    }
  });
});

// --- WP-11 §3.7 viewer views (readKnowledgeBaseFor) ----------------------------------

describe('readKnowledgeBaseFor views (WP-11 §3.7)', () => {
  function makeViewFixture(): { dir: string; topicsDir: string; domainsDir: string; cleanup: () => void } {
    const dir = mkdtempSync(join(tmpdir(), 'voice-inbox-kb-view-'));
    const topicsDir = join(dir, 'topic-brains');
    const domainsDir = join(dir, 'ecosystem-kb');
    mkdirSync(topicsDir, { recursive: true });
    mkdirSync(domainsDir, { recursive: true });
    return { dir, topicsDir, domainsDir, cleanup: () => rmSync(dir, { recursive: true, force: true }) };
  }
  function brain(topicsDir: string, id: string, title: string): void {
    mkdirSync(join(topicsDir, id), { recursive: true });
    writeFileSync(join(topicsDir, id, 'BRAIN.md'), `# ${title}\n\n## Notes\n- ${title} body`, 'utf8');
  }
  function domainDoc(dir: string, name: string, body: string): void {
    writeFileSync(join(dir, `${name}.md`), `# ${name}\n\n${body}`, 'utf8');
  }
  const OPERATOR = { role: 'operator', tenant_id: 't-operator' };
  const MEMBER = { role: 'member', tenant_id: 't-200' };

  it('operator topics exclude member (`.t-`) and unknown-shape (`.bak`) dirs; domains unchanged (C20)', () => {
    const f = makeViewFixture();
    try {
      brain(f.topicsDir, '0_1', 'OP ONE');
      brain(f.topicsDir, '0_9.t-200', 'MEMBER BRAIN');
      brain(f.topicsDir, '0_9.bak', 'BAK JUNK');
      domainDoc(f.domainsDir, 'Shared', 'shared ecosystem line');
      const kb = readKnowledgeBaseFor({ topicsDir: f.topicsDir, domainsDir: f.domainsDir }, OPERATOR);
      assert.deepEqual(kb.topics.map((d) => d.id), ['0_1'], 'member and unknown-shape dirs are excluded fail-closed');
      assert.deepEqual(kb.domains.map((d) => d.id), ['Shared']);
    } finally {
      f.cleanup();
    }
  });

  it('with only operator-shaped dirs the operator view is byte-identical to readKnowledgeBase', () => {
    const f = makeViewFixture();
    try {
      brain(f.topicsDir, '0_1', 'OP ONE');
      brain(f.topicsDir, '-1001234567890_2002', 'OP TELEGRAM BRAIN');
      domainDoc(f.domainsDir, 'Doc', 'a doc');
      const roots: KbRoots = { topicsDir: f.topicsDir, domainsDir: f.domainsDir };
      assert.deepEqual(readKnowledgeBaseFor(roots, OPERATOR), readKnowledgeBase(roots));
    } finally {
      f.cleanup();
    }
  });

  it('member domains become common + own halves (common//own/ ids, Your notes titles); never another member', () => {
    const f = makeViewFixture();
    try {
      brain(f.topicsDir, '0_1', 'OP ONE');
      brain(f.topicsDir, '0_9.t-200', 'MEMBER BRAIN');
      const spacesRoot = join(f.dir, 'spaces');
      mkdirSync(join(spacesRoot, 'common'), { recursive: true });
      mkdirSync(join(spacesRoot, 'members', 't-200'), { recursive: true });
      mkdirSync(join(spacesRoot, 'members', 't-999'), { recursive: true });
      domainDoc(join(spacesRoot, 'common'), 'COMMON-FAMILY-PHONE', 'Shared family landline.');
      domainDoc(join(spacesRoot, 'members', 't-200'), 'MEMBER-B-NOTE', 'Her private note.');
      domainDoc(join(spacesRoot, 'members', 't-999'), 'MEMBER-A-NOTE', 'Other member secret.');
      const kb = readKnowledgeBaseFor(
        { topicsDir: f.topicsDir, domainsDir: f.domainsDir, spacesRoot } as KbRoots,
        MEMBER
      );
      assert.deepEqual(
        kb.domains.map((d) => d.id),
        ['common/COMMON-FAMILY-PHONE', 'own/MEMBER-B-NOTE'],
        'common half first with common/ ids, then her own half with own/ ids'
      );
      assert.equal(kb.domains[0].title, 'COMMON-FAMILY-PHONE', 'common-half titles pass through');
      assert.equal(kb.domains[1].title, 'Your notes: MEMBER-B-NOTE', 'own-half titles read "Your notes: …"');
      const raw = JSON.stringify(kb);
      assert.ok(!raw.includes('MEMBER-A-NOTE'), 'never another member’s space doc');
      assert.ok(!raw.includes('t-999'), 'never another member’s space path');
      // The member topics arm is unchanged: only her exactly-suffixed lane brains.
      assert.deepEqual(kb.topics.map((d) => d.id), ['0_9.t-200']);

      // Operator contrast on the SAME roots: the spaces tree never rides the
      // operator domains arm, and the member brain dirs stay filtered out.
      const op = readKnowledgeBaseFor(
        { topicsDir: f.topicsDir, domainsDir: f.domainsDir, spacesRoot } as KbRoots,
        OPERATOR
      );
      assert.deepEqual(op.topics.map((d) => d.id), ['0_1']);
      assert.deepEqual(op.domains.map((d) => d.id), []);
    } finally {
      f.cleanup();
    }
  });

  it("spacesRoot '' ⇒ both member domain halves are []", () => {
    const f = makeViewFixture();
    try {
      brain(f.topicsDir, '0_9.t-200', 'MEMBER BRAIN');
      const kb = readKnowledgeBaseFor(
        { topicsDir: f.topicsDir, domainsDir: f.domainsDir, spacesRoot: '' } as KbRoots,
        MEMBER
      );
      assert.deepEqual(kb.domains, []);
      assert.deepEqual(kb.topics.map((d) => d.id), ['0_9.t-200']);
    } finally {
      f.cleanup();
    }
  });
});
