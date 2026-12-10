import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { PWA_WORKER_RULES, PWA_WORKER_RULES_MEMBER } from '../src/lib/pwa-worker-rules.js';
import { TURN_COMPLETION_RULES, TC_TRACKED_RUN } from '../src/lib/turn-completion-rules.js';
import { createHash } from 'node:crypto';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdtempSync, readdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { resolvePythonCommand } from '../src/lib/python.js';

// PWA_WORKER_RULES pins: the TURN_COMPLETION_RULES / TC_TRACKED_RUN constants are
// single-sourced; the PA_META envelope bullet carries one adapted lane clause.

const pwaBullets = PWA_WORKER_RULES.split('\n').filter((l) => l.startsWith('- '));

const ADAPTED_BULLET_PREFIX = '- Machine actions ride the PA_META envelope:';

// The standing routing-preference bullet (SPEC §2.16, F29, routing-policy
// wave WP-RP19). The full text is pinned here.
const ROUTING_PREFERENCE_BULLET =
  '- Standing routing preferences: when the operator states a lasting preference about which assistants to use, run `pa routing-policy append --task <task_id>` (app task) or `pa routing-policy append --topic <chatId>_<threadId>` (chat). It records their own words; never write the policy text yourself.';

// The free-execution-stack rule (operator directive 2026-10-21, WP6 of the
// unified-lean-resumes wave). Framework/infra code changes run on the free
// stack whatever surface triggered them — lane workers run outside the repo,
// so the repo CLAUDE.md never reaches them; the prompt must carry the rule.
const FREE_STACK_BULLET =
  '- Code changes to the PA framework or infrastructure (anything under `<repo>/pa/` or `<repo>/projects/`, skills, scripts), whatever surface asked for them, run on the free execution stack: you orchestrate and verify, you do not hand-edit the code or spawn paid builder subagents. Write one self-contained brief per job under `${PA_PROFILE_ROOT}/plans/<date>-<topic>-briefs/` (the profile root is the `profile=` path on the `roots:` line of `pa doctor`; with `mode=single` it is this checkout, whose `plans/` git ignores) (absolute paths, exact gate commands, a running REPORT file that ends with one `VERDICT:` line), launch it detached, preferably with the launcher `powershell -NoProfile -File <repo>/pa/scripts/free-stack/launch-lane.ps1 -Briefs <dir> -Queue <queue-file> -Label <short-label> -LaneTaskId <the voice task id this work belongs to>` (each lane milestone then posts a plain progress update into that task\'s thread, and a reboot or crash is relaunched into the same task); a direct `BRIEFS_DIR=<dir> bash <repo>/pa/scripts/free-stack/lane.sh <queue-file>` run (on Windows use Git Bash, never WSL `bash`; pass `LANE_TASK_ID=<the voice task id this work belongs to>` on that line) registers itself for relaunch too, register a `watch_job` on the REPORT file, and check the real diff and gates yourself before reporting. When the lane writes an ESCALATE line for a brief (every free candidate rate-limited or down across all rounds), fall back to the regular global waterfall — the orchestrating session owns that fallback itself.';

// Named-entity lookup rule (RG-prompt, 2026-10-28). Apostrophe-free by rule.
const NAMED_ENTITY_BULLET =
  '- Named people, companies and accounts: before drafting to, about or acting for one, look it up. Run `pa recall "<name>" --json` with no --thread (it then searches every topic, past decisions and the Ecosystem KB; also try spelling variants of a transcribed name) and read the Ecosystem KB file People & Contacts.md. You may infer or guess who or what a name refers to from context, but match that guess against what the KB and recall say, and SURFACE any mismatch or unresolved doubt in your reply instead of silently picking one.';

// Turn-completion rules (answer-completeness 2026-10-30): the four
// TURN_COMPLETION_RULES bullets and the tracked-run wording (TC_TRACKED_RUN,
// which replaces the retired 2026-10-29 live-run bullet) are SINGLE-SOURCED in
// pa/src/lib/turn-completion-rules.ts — PWA_WORKER_RULES spreads/inserts the
// constants and never restates the text. The parity greps below read literal
// bullet text and cannot see an imported constant, so the source-level spread
// is pinned here instead.

// Tracked-run wrapper (brief 05, 2026-10-29): pa run-tracked writes registry
// rows that the close seam and completion arm read.
const TRACKED_RUN_BULLET =
  '- Launch any background work through `pa run-tracked --task <vi-id> -- <command...>` — the close seam and the completion wake only see tracked runs in the async-work registry, so an untracked launch is the one launch that can strand silently and never wake the conversation when it finishes.';

describe('PWA_WORKER_RULES turn-completion rules (single source)', () => {
  it('carries every TURN_COMPLETION_RULES bullet verbatim as its own line', () => {
    const lines = PWA_WORKER_RULES.split('\n');
    for (const bullet of TURN_COMPLETION_RULES) {
      assert.ok(
        lines.includes(bullet),
        `PWA_WORKER_RULES must carry the turn-completion bullet verbatim: ${bullet.slice(4, 60)}…`,
      );
    }
  });

  it('carries TC_TRACKED_RUN verbatim and the old live-run bullet is retired', () => {
    assert.ok(
      PWA_WORKER_RULES.split('\n').includes(TC_TRACKED_RUN),
      'PWA_WORKER_RULES must carry TC_TRACKED_RUN verbatim as its own line',
    );
    assert.ok(
      !PWA_WORKER_RULES.includes('A turn with a live background run is NOT done'),
      'the retired live-run bullet must be gone from PWA_WORKER_RULES',
    );
  });
});

describe('PWA_WORKER_RULES tracked-run rule', () => {
  it('carries the full tracked-run bullet verbatim as its own line', () => {
    assert.ok(
      PWA_WORKER_RULES.split('\n').includes(TRACKED_RUN_BULLET),
      'PWA_WORKER_RULES must carry the tracked-run bullet verbatim',
    );
  });
});

describe('PWA_WORKER_RULES named-entity rule', () => {
  it('carries the full named-entity bullet, apostrophe-free, as its own line', () => {
    assert.ok(PWA_WORKER_RULES.split('\n').includes(NAMED_ENTITY_BULLET), 'PWA_WORKER_RULES must carry the named-entity bullet verbatim');
    assert.ok(!NAMED_ENTITY_BULLET.includes("'"), 'the bullet must contain no apostrophe');
  });
});

describe('PWA_WORKER_RULES adapted and omitted bullets', () => {
  it('the adapted envelope bullet reads the frozen PWA lane clause', () => {
    const adapted = pwaBullets.find((b) => b.startsWith(ADAPTED_BULLET_PREFIX));
    assert.ok(adapted, 'the PA_META envelope bullet is missing');
    assert.ok(
      adapted!.includes('A PWA lane accepts question, watch_job, kb_note and run_skill'),
      'lane clause does not name the frozen PWA vocabulary',
    );
    // The rejected lane verbs never appear as accepted vocabulary.
    assert.ok(!adapted!.includes('a task lane accepts'), 'stale task-lane clause leaked');
    assert.ok(!adapted!.includes('a thread lane accepts'), 'stale thread-lane clause leaked');
  });

  it('the two Telegram-formatting bullets are absent', () => {
    assert.ok(!PWA_WORKER_RULES.includes('Telegram output: write standard Markdown'));
    assert.ok(!PWA_WORKER_RULES.includes('LaTeX/math syntax'));
  });

  it('the pa notify NEVER-Bot-API rule survives verbatim (still true on PWA lanes)', () => {
    assert.ok(PWA_WORKER_RULES.includes('NEVER call the Telegram Bot API directly — no api.telegram.org calls, no sendMessage, no bot-token fetches'));
  });

  // Check-before-redo standard (2026-09-27, incident vi-df5b56f7470a): a PWA
  // lane worker must run check_routed_work.py before declaring routed work
  // never ran or queueing a redo, and never write the ledger with raw SQL.
  // Twin of the CHECK_ROUTED_WORK_BULLET pin in context.test.ts.
  it('carries the check-before-redo bullet verbatim', () => {
    assert.ok(
      PWA_WORKER_RULES.includes(
        '- Before stating that routed voice-inbox work did not run, or queueing a redo, run `python3 <repo>/projects/voice-inbox/scripts/check_routed_work.py --task <task_id> || python <repo>/projects/voice-inbox/scripts/check_routed_work.py --task <task_id>` — only a `"ran": "no"` verdict permits a redo; `"yes"` or `"unknown"` means the work already happened or the evidence is unclear, so read the evidence list instead of redoing it. Never write the voice-inbox ledger with raw SQL — task_complete.py (including `--replace-routing-receipt`) is the only writer; if it refuses, report the refusal instead of working around it.',
      ),
      'PWA_WORKER_RULES must carry the check-before-redo bullet verbatim',
    );
  });

  it('carries the standing routing-preference bullet verbatim', () => {
    assert.ok(
      PWA_WORKER_RULES.includes(ROUTING_PREFERENCE_BULLET),
      'PWA_WORKER_RULES must carry the standing routing-preference bullet verbatim',
    );
  });

  it('carries the free-execution-stack bullet verbatim as a line', () => {
    const pwaLines = PWA_WORKER_RULES.split('\n');
    assert.ok(
      pwaLines.includes(FREE_STACK_BULLET),
      'PWA_WORKER_RULES must carry the free-execution-stack bullet verbatim as its own line',
    );
  });

  // Progress-fulltext wave (2026-10-18, operator request): the progress
  // bullet's step guidance must instruct the FULL plain-language update —
  // workers self-truncated to obey the old "<short plain-language phrase>"
  // placeholder, and the full narration was lost.
  it('the progress bullet instructs the full plain-language update, never an ellipsis', () => {
    const bullet = pwaBullets.find((b) => b.startsWith('- Post a progress update'));
    assert.ok(bullet, 'the progress bullet is missing');
    assert.equal(
      bullet.includes('short plain-language phrase'), false,
      'the old truncating placeholder must be gone',
    );
    assert.ok(
      bullet.includes('1-3 sentences in plain, non-technical terms'),
      'the step text must be instructed as the full plain-language update',
    );
    assert.ok(
      bullet.includes('never end it with an ellipsis'),
      'the rule must forbid ending the step text in an ellipsis',
    );
    assert.ok(
      bullet.includes('Planning, Building or Verifying'),
      'the phase-word prefix guidance must survive',
    );
  });

  // Operator-commands standing default (2026-11-12 worker-surface unification):
  // the execute-in-turn / queue-only-detached default replaced the bare
  // "Queue follow-up work:" pointer in the worker rules.
  it('carries the execute-in-turn queue default verbatim', () => {
    const phrase = 'Asked-for work runs IN THAT TURN; queue only operator-asked background work: `pa topic-task add <chatId>_<threadId> --title "<t>" --prompt "<p>"';
    assert.ok(
      PWA_WORKER_RULES.includes(phrase),
      'PWA_WORKER_RULES must carry the execute-in-turn queue default verbatim',
    );
    assert.ok(
      !PWA_WORKER_RULES.includes('Queue follow-up work:'),
      'the retired bare queue pointer must be gone from PWA_WORKER_RULES',
    );
  });
});

// Member variant (member-tenant-leak wave WP-4, 2026-11-18): PWA_WORKER_RULES_MEMBER
// is PWA_WORKER_RULES with ONLY the recall bullet replaced — a member-lane worker
// never reads the operator's notes, Ecosystem KB or personal memory/profile
// (2026-11-23 KB-exposure fix; `pa recall` is out of bounds too). Every other
// bullet stays byte-equal.
const MEMBER_RECALL_BULLET =
  '- Named people, companies and accounts: use what this account has been told in its own conversations, the family’s shared notes in the folder named by the PA_COMMON_SPACE_DIR environment variable (read only), and this account’s own notes in the folder named by PA_MEMBER_SPACE_DIR. The operator’s notes, knowledge base and memory are out of bounds for this account; if you need a fact you do not have, ask the person through the task input question action.';

const MEMBER_BOUNDARY_BULLET =
  '- This account\u2019s boundary: work only with what belongs to this account \u2014 its own conversations, its own browser profile and the tabs in it, its own notes folder and its own devices. Never read, drive, screenshot, stream or message anything that belongs to another account (the operator\u2019s or another family member\u2019s): their browser profiles, windows, tabs and cookies, their conversations, files, notifications and devices. Check this before every action that touches the browser, a file or a message; when you cannot confirm something is this account\u2019s own, do not touch it and tell the person what you could not do.';
const MEMBER_BROWSER_BULLET =
  '- Browser: this account has its own profile inside the shared assistant browser. Before your first browser action run `pa browser ensure` (add `--open <https address>` to open a page in a new tab of this profile); it opens this account\u2019s profile window and prints, as JSON, the tabs that belong to it (targetId, url, title). The browser tools join this session 1-3 rounds after start, so call `WaitForMcpServers` first when you need them. The same browser also holds other accounts\u2019 windows: whenever a browser tool takes `url_match`, pass the address of one of this account\u2019s tabs from that list; never open a new tab from the browser tools (use `pa browser ensure --open <https address>` instead); never open file: pages or local addresses; and before each browser action re-check that the page is still on the list \u2014 run `pa browser ensure` again to refresh it, and stop the browser work if the page is not there';
const MEMBER_SCREENCAST_BULLET =
  '- To let the person watch the page you are working on (a payment, a sign-in, a code entry, or anything they want to see), run `node <repo>/projects/voice-inbox/scripts/screencast_bridge.mjs --task <task_id> --target-id <targetId>` in the background with the targetId of this account\u2019s tab from `pa browser ensure`, and continue your turn; it streams only that tab into this conversation. Stop it (kill the process) when they no longer need to watch. Never stream a tab that is not on this account\u2019s list.';
const MEMBER_NOTIFY_WATCH_BULLET =
  '- Notifications and watches: `pa ping --title "<short title>" --body "<one plain sentence>"` sends a notification to this account\u2019s own devices only \u2014 use it when something needs the person\u2019s attention and there is nothing to answer (anything you need the person to answer still goes through the question action). `pa watch add --origin-task <task_id> --desc "<what you are waiting for>" --type <file_exists|file_gone|file_newer_than|file_contains|process_gone> [--path <file>] [--pattern <re>] [--pid <n>] [--deadline <duration such as 2h>]` registers a check that reports back into this conversation; a watched file must sit inside this account\u2019s own notes folder (named by PA_MEMBER_SPACE_DIR), so have a background job write its output there when you want to watch it.';

// Member deny-by-default (2026-11-23): member workers may run only these repo
// scripts and no `pa` subcommand, so the member rules may teach nothing else.
const MEMBER_ALLOWED_SCRIPTS = new Set([
  'task_complete.py', 'task_telemetry.py', 'task_input.py', 'task_request.py',
  'check_routed_work.py', 'condition_resume.py', 'screencast_bridge.mjs',
]);

describe('PWA_WORKER_RULES_MEMBER command set', () => {
  it('teaches exactly the four member pa commands', () => {
    const hits = new Set(PWA_WORKER_RULES_MEMBER.match(/\bpa [a-z][\w-]*/g) ?? []);
    assert.deepEqual(hits, new Set(['pa browser', 'pa ping', 'pa watch', 'pa run-tracked']));
  });

  it('mentions no script outside the member allowlist, no browser/screencast/lane tooling', () => {
    const scripts = PWA_WORKER_RULES_MEMBER.match(/[\w-]+\.(?:py|mjs|ps1|sh|js)\b/g) ?? [];
    for (const sc of scripts) assert.ok(MEMBER_ALLOWED_SCRIPTS.has(sc), `script not on the member allowlist: ${sc}`);
    for (const banned of ['launch-lane', 'lane.sh', 'wingman_do', 'Playwright', 'pa recall', 'pa notify', 'pa topic-task', 'task_blocker_ask']) {
      assert.ok(!PWA_WORKER_RULES_MEMBER.includes(banned), `member rules must not mention ${banned}`);
    }
  });

  it('names no PA_META action a member lane refuses, and teaches no screenshot step', () => {
    for (const banned of ['watch_job', 'run_skill', '--screenshot', 'screenshot it']) {
      assert.ok(!PWA_WORKER_RULES_MEMBER.includes(banned), `member rules must not mention ${banned}`);
    }
    const meta = PWA_WORKER_RULES_MEMBER.split('\n').find((l) => l.startsWith('- Machine actions ride the PA_META envelope:'));
    assert.ok(meta && meta.includes('accepts only the question and kb_note actions'), 'member PA_META bullet must name exactly the two accepted actions');
    assert.ok(meta.includes('{"type":"kb_note","domain":"...","note":"..."}'), 'member PA_META bullet must give the kb_note shape');
    assert.ok(meta.includes('saved to this account\u2019s own notes, never another account\u2019s'), 'member PA_META bullet must say where the note lands');
    // The blocker escalation is a browser step and its script REQUIRES
    // --screenshot: members have no browser, so the bullet is gone entirely.
    assert.ok(!PWA_WORKER_RULES_MEMBER.includes('task_blocker_ask.py'), 'member rules must not teach the browser blocker escalation');
  });

  it('keeps the allowed-script bullets and the four member capability bullets', () => {
    const lines = PWA_WORKER_RULES_MEMBER.split('\n');
    assert.ok(lines.includes(MEMBER_BOUNDARY_BULLET));
    assert.ok(lines.includes(MEMBER_BROWSER_BULLET));
    assert.ok(lines.includes(MEMBER_SCREENCAST_BULLET));
    assert.ok(lines.includes(MEMBER_NOTIFY_WATCH_BULLET));
    for (const sc of ['task_telemetry.py', 'check_routed_work.py', 'condition_resume.py', 'task_complete.py']) {
      assert.ok(PWA_WORKER_RULES_MEMBER.includes(sc), `member rules must still teach ${sc}`);
    }
  });
});

describe('PWA_WORKER_RULES_MEMBER (member-tenant variant)', () => {
  it('exists as an export', () => {
    assert.ok(typeof PWA_WORKER_RULES_MEMBER === 'string' && PWA_WORKER_RULES_MEMBER.length > 0,
      'PWA_WORKER_RULES_MEMBER must be exported as a non-empty string');
  });

  it('carries the member recall bullet: KB pointer, no recall command', () => {
    assert.ok(PWA_WORKER_RULES_MEMBER!.split('\n').includes(MEMBER_RECALL_BULLET),
      'PWA_WORKER_RULES_MEMBER must carry the member recall bullet verbatim as its own line');
    assert.ok(MEMBER_RECALL_BULLET.includes('out of bounds for this account'),
      'the member bullet must carry the out-of-bounds line');
    // WP-4 (2026-11-26): the member recall path names the reach folders the
    // brain-turn dispatch stamps — shared notes (read only) and her own space.
    assert.ok(PWA_WORKER_RULES_MEMBER.includes('PA_COMMON_SPACE_DIR'),
      'the member rules must name the PA_COMMON_SPACE_DIR shared-notes folder');
    assert.ok(PWA_WORKER_RULES_MEMBER.includes('PA_MEMBER_SPACE_DIR'),
      'the member rules must name the PA_MEMBER_SPACE_DIR own-notes folder');
    for (const banned of ['People & Contacts', 'Ecosystem KB', 'Demo Repos/notes', 'notes/']) {
      assert.ok(!PWA_WORKER_RULES_MEMBER!.includes(banned),
        `the member rules must not reference ${banned}`);
    }
    assert.ok(PWA_WORKER_RULES.includes('People & Contacts.md'), 'operator rules keep the KB pointer');
    assert.ok(!PWA_WORKER_RULES_MEMBER!.includes('Run `pa recall'),
      'the member rules must contain no recall command');
    assert.ok(!PWA_WORKER_RULES_MEMBER!.includes('past decisions and the Ecosystem KB'),
      'the operator recall bullet text must be gone from the member rules');
  });

  it('differs from the operator rules only by the recall swap and the seven dropped dead-command bullets', () => {
    const operatorLines = PWA_WORKER_RULES.split('\n');
    const memberLines = PWA_WORKER_RULES_MEMBER!.split('\n');
    const memberSet = new Set(memberLines);
    const operatorSet = new Set(operatorLines);
    // Every member line is either an operator line verbatim or one of the seven
    // member-only prefixes (recall bullet + six new member-only lines).
    const memberOnly = memberLines.filter((l) => !operatorSet.has(l));
    const memberOnlyPrefixes = [
      '- Named people, companies and accounts:',
      '- This account\u2019s boundary:',
      '- Browser: this account',
      '- To let the person watch',
      '- Notifications and watches:',
      '- Machine actions ride the PA_META envelope:',
      '- You-tag scoping:',
    ];
    assert.equal(memberOnly.length, memberOnlyPrefixes.length, 'exactly the seven member-only lines');
    for (const pre of memberOnlyPrefixes) {
      assert.equal(memberOnly.filter((l) => l.startsWith(pre)).length, 1, `one member-only line opens with ${pre}`);
    }
    // Every dropped operator line is one that teaches a dead command.
    const dropped = operatorLines.filter((l) => !memberSet.has(l));
    for (const l of dropped) {
      assert.ok(
        /\bpa [a-z]/.test(l) || /screencast_bridge|launch-lane|lane\.sh|Playwright|npm (run|test)|^- Shared working tree/.test(l) || l.startsWith('- Named people') || l.startsWith('- Machine actions ride') || l.startsWith('- You-tag scoping:') || l.startsWith('- If a page blocks'),
        `a dropped bullet must teach a dead command: ${l.slice(0, 60)}`,
      );
    }
  });

  it('still carries the turn-completion bullets verbatim', () => {
    const lines = PWA_WORKER_RULES_MEMBER!.split('\n');
    for (const bullet of TURN_COMPLETION_RULES) {
      assert.ok(lines.includes(bullet),
        `PWA_WORKER_RULES_MEMBER must carry the turn-completion bullet verbatim: ${bullet.slice(4, 60)}…`);
    }
    assert.ok(lines.includes(TC_TRACKED_RUN),
      'members run tracked background jobs: TC_TRACKED_RUN is present');
  });

  it('leaves the operator rules untouched (recall bullet survives there)', () => {
    assert.ok(PWA_WORKER_RULES.includes('Run `pa recall'),
      'PWA_WORKER_RULES (operator) must keep its recall command');
    assert.ok(!PWA_WORKER_RULES.includes('Do NOT run pa recall'),
      'the member out-of-bounds line must not leak into the operator rules');
  });
});

// Seam pin (cli-deny verifier, 2026-11-23): the member rules are the PRODUCER
// of command lines; the tenant-read-guard hook and each script's own argument
// parser are their CONSUMERS. A taught line the hook refuses, or one the
// script's parser rejects (the removed blocker bullet omitted a REQUIRED
// --screenshot), is a dead command even when both sides' own suites are green.
describe('PWA_WORKER_RULES_MEMBER seam: every taught command line is runnable by a member', () => {
  const repo = resolve(__dirname, '..', '..', '..');
  const repoFwd = repo.split('\\').join('/');
  const hook = join(repo, 'pa', 'scripts', 'hooks', 'tenant-read-guard.py');
  // Spans that START with an interpreter (a looser `...py...` match pairs a
  // closing backtick with the next opening one). `<repo>` is filled QUOTED,
  // as a worker must type it for a path with a space — an unquoted fill
  // re-splits the path outside the repo and both halves pass vacuously.
  const taught = [...PWA_WORKER_RULES_MEMBER.matchAll(/`(python3? [^`]*\.py\b[^`]*)`/g)]
    .map((m) => m[1].split(' || ')[0]
      .replace(/<repo>(\S*)/g, (_s, tail: string) => `"${repoFwd}${tail}"`)
      .replace(/<task_id>/g, 'vi-a1b2c3d4e5f6')
      .replace(/<minutes>/g, '30')
      .replace(/<[^>]+>/g, 'x'));

  const tokens = (cmd: string): string[] =>
    [...cmd.matchAll(/"([^"]*)"|(\S+)/g)].map((m) => (m[1] !== undefined ? m[1] : m[2]));

  it('the member rules teach the allowlisted command lines', () => {
    const scripts = taught.map((c) => tokens(c)[1].split('\\').join('/').split('/').pop());
    assert.deepEqual([...new Set(scripts)].sort(), ['check_routed_work.py', 'condition_resume.py', 'task_complete.py', 'task_telemetry.py']);
  });

  it('the member read-guard lets every taught line through, and each script parser accepts its arguments', (t) => {
    if (!existsSync(hook)) { t.skip('hook not present in this tree'); return; }
    const python = resolvePythonCommand(process.env);
    const home = mkdtempSync(join(tmpdir(), 'member-rules-seam-'));
    const env = {
      ...process.env, PA_HOME: home, PA_WORKER_TENANT_ROLE: 'member',
      PA_VOICE_INBOX_TENANT: 't-1700000000001', PA_VOICE_INBOX_TASK_IDS: 'vi-a1b2c3d4e5f6',
      PA_OPERATOR_USER_ID: '42', PYTHONUTF8: '1',
    };
    try {
      let parsed = 0;
      for (const cmd of taught) {
        const h = spawnSync(python, [hook], {
          input: JSON.stringify({ tool_name: 'Bash', tool_input: { command: cmd }, cwd: repo, session_id: 's' }),
          env, encoding: 'utf8', windowsHide: true, timeout: 60_000,
        });
        assert.equal(h.status, 0, `hook refused a taught member line: ${cmd}\n${h.stderr}`);
        const [, script, ...args] = tokens(cmd);
        if (!existsSync(script)) continue; // script absent from this tree (public mirror)
        const r = spawnSync(python, [script, ...args], { env, encoding: 'utf8', windowsHide: true, timeout: 60_000 });
        assert.doesNotMatch(r.stderr ?? '', /the following arguments are required|unrecognized arguments|invalid choice|expected one argument/,
          `the script's own parser rejects a taught member line: ${cmd}`);
        assert.doesNotMatch(r.stderr ?? '', /No such file|can't open file/, `taught script did not start: ${cmd}`);
        parsed += 1;
      }
      // Where the scripts exist (this private tree), EVERY taught line reached
      // its parser — a fill that re-split a path must not pass vacuously.
      if (existsSync(join(repo, 'projects', 'reminders', 'condition_resume.py'))) {
        assert.equal(parsed, taught.length, 'every taught line ran its script');
      }
      // Nothing under the temp home: no arm, no card, no ledger was created.
      assert.deepEqual(readdirSync(home).filter((f) => f !== 'logs'), []);
    } finally {
      rmSync(home, { recursive: true, force: true });
    }
  });

  it('the member read-guard lets every taught pa and node line through', (t) => {
    if (!existsSync(hook)) { t.skip('hook not present in this tree'); return; }
    const python = resolvePythonCommand(process.env);
    const home = mkdtempSync(join(tmpdir(), 'member-rules-seam-'));
    const env = {
      ...process.env, PA_HOME: home, PA_WORKER_TENANT_ROLE: 'member',
      PA_VOICE_INBOX_TENANT: 't-1700000000001', PA_VOICE_INBOX_TASK_IDS: 'vi-a1b2c3d4e5f6',
      PA_OPERATOR_USER_ID: '42', PYTHONUTF8: '1',
    };
    // Every `pa ...` / `node ...` span the member rules teach, minus the bare
    // `pa run-tracked` (TC_TRACKED_RUN names the command; it is not a line).
    const spans = [...PWA_WORKER_RULES_MEMBER.matchAll(/`((?:pa|node) [^`]*)`/g)]
      .map((m) => m[1])
      .filter((s) => s !== 'pa run-tracked')
      .map((s) => s
        .replace(/ \[[^\]]*\]/g, '')
        .replace(/"<[^"]*>"/g, '"x"')
        .replace(/<repo>(\S*)/g, (_s, tail: string) => `"${repoFwd}${tail}"`)
        .replace(/<task_id>|<vi-id>/g, 'vi-a1b2c3d4e5f6')
        .replace(/<[^>]+>/g, 'x'));
    try {
      for (const cmd of spans) {
        const h = spawnSync(python, [hook], {
          input: JSON.stringify({ tool_name: 'Bash', tool_input: { command: cmd }, cwd: repo, session_id: 's' }),
          env, encoding: 'utf8', windowsHide: true, timeout: 60_000,
        });
        assert.equal(h.status, 0, `hook refused a taught member line: ${cmd}\n${h.stderr}`);
      }
      const prefixes = new Set(spans.map((s) => s.split(' ').slice(0, 2).join(' ')));
      for (const p of ['pa browser', 'pa ping', 'pa watch', 'pa run-tracked']) {
        assert.ok(prefixes.has(p), `no taught line starts with ${p}`);
      }
      assert.ok(spans.some((s) => s.startsWith('node "') && s.includes('screencast_bridge.mjs')),
        'one taught line starts with node " and runs screencast_bridge.mjs');
    } finally {
      rmSync(home, { recursive: true, force: true });
    }
  });

  it('the hook refuses pa notify --topic-thread 5 (NC-G1)', (t) => {
    if (!existsSync(hook)) { t.skip('hook not present in this tree'); return; }
    const python = resolvePythonCommand(process.env);
    const h = spawnSync(python, [hook], {
      input: JSON.stringify({ tool_name: 'Bash', tool_input: { command: 'pa notify --topic-thread 5' }, cwd: repo, session_id: 's' }),
      env: { ...process.env, PA_WORKER_TENANT_ROLE: 'member', PA_VOICE_INBOX_TENANT: 't-1700000000001', PA_VOICE_INBOX_TASK_IDS: 'vi-a1b2c3d4e5f6', PA_OPERATOR_USER_ID: '42', PYTHONUTF8: '1' },
      encoding: 'utf8', windowsHide: true, timeout: 60_000,
    });
    assert.equal(h.status, 2, 'hook must refuse pa notify --topic-thread 5 for members');
  });
});

// Operator byte-identity pin (spec §2.11, F11): the built PWA_WORKER_RULES
// sha256 must match the pinned value for the member capabilities wave (re-pinned on the Mac trunk after its operator-rules change in 04b8833). Re-pinned 2026-12-06 after the same-thread follow-up guidance change (operator ruling 2026-12-06). Re-pinned 2026-12-10 for the cross-profile turn bullet (operator ask 2026-12-10).
describe('PWA_WORKER_RULES operator byte-identity (member capabilities wave)', () => {
  it('has the pinned sha256 hash', () => {
    const hash = createHash('sha256').update(PWA_WORKER_RULES, 'utf8').digest('hex');
    assert.equal(hash, '467a721e99a00fa151ee2aa87f87164c8f4d7d9d9eeac233281c601f3eb34154');
  });
});

// Member accounts cannot move a request into another topic (route_task.py
// --self-reroute is refused for PA_WORKER_TENANT_ROLE=member, commit 100834f):
// the member rules must never teach a re-route / move-topic step.
describe('PWA_WORKER_RULES_MEMBER teaches no re-route', () => {
  it('contains no self-reroute, route_task, create-topic or move-to-another-topic instruction', () => {
    for (const banned of ['self-reroute', '--self-reroute', 'route_task', '--create-topic', '--continues']) {
      assert.ok(!PWA_WORKER_RULES_MEMBER.includes(banned), `member rules must not mention ${banned}`);
    }
    const instruction = /\bre-?rout(e|ing)\b|wrong topic|(move|file|send|hand)\b[^.\n]{0,40}\b(to|into)\b[^.\n]{0,20}\banother (topic|lane|conversation)/i;
    for (const line of PWA_WORKER_RULES_MEMBER.split('\n')) {
      assert.ok(!instruction.test(line), `member rules teach a re-route/move-topic step: ${line.slice(0, 120)}`);
    }
  });
  it('can fail: the detector flags a known-bad sentence', () => {
    const instruction = /\bre-?rout(e|ing)\b|wrong topic|(move|file|send|hand)\b[^.\n]{0,40}\b(to|into)\b[^.\n]{0,20}\banother (topic|lane|conversation)/i;
    assert.ok(instruction.test('Wrong topic? Re-route it with route_task.py --self-reroute.'));
    assert.ok(instruction.test('move this request to another topic'));
  });
});
