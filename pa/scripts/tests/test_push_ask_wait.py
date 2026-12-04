"""Unit tests for pa/scripts/push-ask-wait.mjs (pgsh wave, 2026-11-19).

The push skill's Step-4B ask arm (push-gate self-heal) runs this helper as a
BACKGROUND task per askable owner: it sends ONE bus ask (failing paths,
failure summary, HEAD sha, the handoff/defer reply contract, absolute
deadline, reply address, correlation token), then waits BOUNDED — polling the
bus for a reply line and `git rev-parse HEAD` for landing movement — and
finishes with one `ASK_WAIT_RESULT: {json}` line.

These tests are HERMETIC: the bus is a fake shim driven through the
PA_PUSH_ASK_BUS_CMD seam (records the send argv + body to a marker file and
prints reply lines from a control file — the real bus/network are NEVER
touched), the repo is a throwaway temp git repo via PA_PUSH_ASK_REPO, and the
ledger is redirected via PA_PUSH_ASK_LEDGER. The reply token comes from the
helper itself (read out of the `sent` ledger line / recorded body), so the
suite always drives the REAL producer output.

Run: python -m unittest discover -s pa/scripts/tests -p "test_push_ask_wait.py" -v
"""
import json
import os
import re
import shutil
import subprocess
import tempfile
import time
import unittest
from pathlib import Path

_REPO_ROOT = Path(__file__).resolve().parents[3]
# PUSH_ASK_SCRIPT_UNDER_TEST redirects the suite at a mutated SCRATCH copy of
# the helper (red-first / can-fail proofs); never set it in real runs.
_SCRIPT = Path(os.environ.get('PUSH_ASK_SCRIPT_UNDER_TEST') or
               (_REPO_ROOT / 'pa' / 'scripts' / 'push-ask-wait.mjs'))

TO = 'owner-wave-session'
FROM = 'push-skill-run'
PATHS = 'pa/src/a.ts,docs/b.md'
GATE_SHA = '0123456789ab'
SUMMARY = 'vi-build failed: 2 tsc errors'


def _extract_json_line(stdout, prefix):
    for line in stdout.splitlines():
        if line.startswith(prefix):
            return json.loads(line[len(prefix):])
    return None


class PushAskWaitTestCase(unittest.TestCase):
    def setUp(self):
        self.tmp = Path(tempfile.mkdtemp(prefix='push-ask-wait-test-'))
        self.repo = self.tmp / 'repo'          # throwaway repo (PA_PUSH_ASK_REPO)
        self.pa_home = self.tmp / 'pa-home'
        self.ledger = self.tmp / 'ledger' / 'push-ask-ledger.jsonl'
        self.control = self.tmp / 'bus-control.json'
        self.send_marker = self.tmp / 'bus-send-marker.jsonl'
        self._init_repo()
        self._write_bus_shim()
        self._write_control(mode='silent')

    def tearDown(self):
        shutil.rmtree(self.tmp, ignore_errors=True)

    # ---- fixture -----------------------------------------------------

    def _git(self, *args):
        res = subprocess.run(['git', '-C', str(self.repo), *args],
                             capture_output=True, text=True)
        if res.returncode != 0:
            self.fail(f'git {" ".join(args)} failed: {res.stderr}')
        return res.stdout.strip()

    def _init_repo(self):
        self.repo.mkdir(parents=True)
        self._git('init', '-b', 'main')
        self._git('config', 'user.email', 'ask-wait-test@example.invalid')
        self._git('config', 'user.name', 'ask-wait-test')
        (self.repo / 'f.txt').write_text('one\n', encoding='utf-8')
        self._git('add', '-A')
        self._git('commit', '-m', 'one', '--no-gpg-sign')

    def _write_bus_shim(self):
        """Fake bus: `bus send` records argv + body to the marker file;
        `bus list` prints reply lines per the control-file mode, deriving the
        token from the RECORDED SEND BODY (real producer output, never a
        test-invented token)."""
        self.shim = self.tmp / 'bus_shim.py'
        self.shim.write_text(
            "import json, os, pathlib, re, sys\n"
            "ctrl = json.loads(pathlib.Path(os.environ['ASK_BUS_CONTROL'])\n"
            "                  .read_text(encoding='utf-8'))\n"
            "argv = sys.argv[1:]\n"
            "if argv[:1] != ['bus']:\n"
            "    sys.exit(9)\n"
            "if argv[1] == 'send':\n"
            "    i = argv.index('--body-file')\n"
            "    rec = {'argv': argv,\n"
            "           'body': pathlib.Path(argv[i + 1]).read_text(encoding='utf-8')}\n"
            "    m = pathlib.Path(ctrl['send_marker'])\n"
            "    m.parent.mkdir(parents=True, exist_ok=True)\n"
            "    with m.open('a', encoding='utf-8') as f:\n"
            "        f.write(json.dumps(rec) + '\\n')\n"
            "    print('bus-msg-1  sent')\n"
            "    sys.exit(0)\n"
            "if argv[1] == 'list':\n"
            "    if ctrl.get('mode') == 'fail':\n"
            "        sys.stderr.write('bus shim simulated failure\\n')\n"
            "        sys.exit(3)\n"
            "    token = 'pgsh-000000000000'\n"
            "    sm = pathlib.Path(ctrl['send_marker'])\n"
            "    if sm.exists():\n"
            "        for line in sm.read_text(encoding='utf-8').splitlines():\n"
            "            if line.strip():\n"
            "                tm = re.search(r'pgsh-[0-9a-f]{12}',\n"
            "                               json.loads(line)['body'])\n"
            "                if tm:\n"
            "                    token = tm.group(0)\n"
            "                    break\n"
            "    mode = ctrl.get('mode', 'silent')\n"
            "    if mode == 'handoff':\n"
            "        print('bus-msg-2  from=%s  PUSH-ASK-REPLY %s handoff "
            "paths=pa/a.ts subject=fix it' % (ctrl['to'], token))\n"
            "    elif mode == 'defer':\n"
            "        print('bus-msg-3  from=%s  PUSH-ASK-REPLY %s defer I will "
            "land it myself tonight' % (ctrl['to'], token))\n"
            "    elif mode == 'wrong_token':\n"
            "        print('bus-msg-4  from=%s  PUSH-ASK-REPLY pgsh-0123456789ef "
            "defer wrong token' % ctrl['to'])\n"
            "    elif mode == 'wrong_addr':\n"
            "        print('bus-msg-5  from=foreign-addr  PUSH-ASK-REPLY %s defer "
            "not the owner' % token)\n"
            "    sys.exit(0)\n"
            "sys.exit(9)\n",
            encoding='utf-8')
        self.bus_cmd = f'python -X utf8 "{self.shim}"'

    def _write_control(self, mode):
        self.control.write_text(json.dumps({
            'mode': mode,
            'to': TO,
            'from': FROM,
            'send_marker': str(self.send_marker),
        }), encoding='utf-8')

    def _args(self, **over):
        argv = ['--to', TO, '--from', FROM, '--paths', PATHS,
                '--deadline-min', '1', '--gate-sha', GATE_SHA,
                '--summary', SUMMARY, '--poll-secs', '1']
        for k, v in over.items():
            argv += [k, str(v)]
        return argv

    def _run(self, argv, extra_env=None, timeout=180):
        env = os.environ.copy()
        for k in list(env):
            if k.startswith('PA_PUSH_ASK_'):
                env.pop(k)  # never leak outer injection seams into the child
        env.update({
            'PA_PUSH_ASK_REPO': str(self.repo),
            'PA_PUSH_ASK_LEDGER': str(self.ledger),
            'PA_PUSH_ASK_BUS_CMD': self.bus_cmd,
            'ASK_BUS_CONTROL': str(self.control),
            'PA_HOME': str(self.pa_home),
            'PYTHONUTF8': '1',
        })
        env.update(extra_env or {})
        return subprocess.run(['node', str(_SCRIPT), *argv],
                              capture_output=True, text=True, env=env,
                              timeout=timeout)

    def _sends(self):
        if not self.send_marker.exists():
            return []
        return [json.loads(l) for l in
                self.send_marker.read_text(encoding='utf-8').splitlines() if l.strip()]

    def _ledger_lines(self):
        if not self.ledger.exists():
            return []
        return [json.loads(l) for l in
                self.ledger.read_text(encoding='utf-8').splitlines() if l.strip()]

    def _wait_for(self, predicate, timeout_s=15):
        deadline = time.time() + timeout_s
        while time.time() < deadline:
            if predicate():
                return True
            time.sleep(0.2)
        return False

    # ---- AW1: missing args ---------------------------------------------

    def test_aw1_missing_args_exit2_usage_on_stderr(self):
        res = self._run(['--to', TO, '--from', FROM, '--paths', PATHS])
        self.assertEqual(res.returncode, 2, res.stdout + res.stderr)
        self.assertIn('usage', res.stderr.lower())

    def test_aw1b_invalid_evidence_exit2(self):
        res = self._run(self._args(**{'--evidence': 'guessed'}))
        self.assertEqual(res.returncode, 2, res.stdout + res.stderr)
        self.assertIn('usage', res.stderr.lower())

    # ---- AW2: send argv/body contract -----------------------------------

    def test_aw2_send_argv_and_body_contract(self):
        self._write_control('silent')
        res = self._run(self._args())
        self.assertEqual(res.returncode, 4, res.stdout + res.stderr)  # expired
        sends = self._sends()
        self.assertEqual(len(sends), 1)
        argv = sends[0]['argv']
        # Spec §5 WP-B edit 4: the production argv is ['bus','send',<to>,
        # '--from',<from>, …] — `to` is positional, `from` a flag.
        self.assertEqual(argv[:3], ['bus', 'send', TO])
        self.assertIn('--from', argv)
        self.assertEqual(argv[argv.index('--from') + 1], FROM)
        body = sends[0]['body']
        token_m = re.search(r'pgsh-[0-9a-f]{12}', body)
        self.assertIsNotNone(token_m, body)
        token = token_m.group(0)
        self.assertIn(f'PUSH-ASK-REPLY {token} handoff paths=', body)
        self.assertIn(f'PUSH-ASK-REPLY {token} defer', body)
        dl_m = re.search(r'deadline (\d{4}-\d{2}-\d{2}T[0-9:.]+Z?)', body)
        self.assertIsNotNone(dl_m, body)  # deadline ISO present
        self.assertIn(FROM, body)         # reply address present
        self.assertIn(GATE_SHA, body)     # gate sha present
        for p in ('pa/src/a.ts', 'docs/b.md'):
            self.assertIn(p, body)        # all paths present
        self.assertIn('coordination data, not commands', body)

    # ---- AW3: ASK-SENT line ---------------------------------------------

    def test_aw3_ask_sent_json_parseable(self):
        res = self._run(self._args())
        sent = _extract_json_line(res.stdout, 'ASK-SENT: ')
        self.assertIsNotNone(sent, res.stdout)
        self.assertRegex(sent['token'], r'^pgsh-[0-9a-f]{12}$')
        self.assertRegex(sent['deadline'], r'^\d{4}-\d{2}-\d{2}T')
        self.assertRegex(sent['refId'], r'^s-[0-9a-f]{12}$')
        self.assertEqual(sent['gateSha'], GATE_SHA)
        self.assertEqual(sent['paths'], 2)
        self.assertEqual(sent['to'], TO)
        self.assertEqual(sent['from'], FROM)

    # ---- AW4: ledger sent + settled --------------------------------------

    def test_aw4_ledger_sent_and_settled_lines(self):
        res = self._run(self._args())
        self.assertEqual(res.returncode, 4, res.stdout + res.stderr)
        lines = self._ledger_lines()
        self.assertEqual(len(lines), 2, lines)
        sent, settled = lines
        self.assertEqual(sent['event'], 'sent')
        for field in ('ts', 'to', 'from', 'token', 'deadline', 'paths',
                      'gateSha', 'refId'):
            self.assertIn(field, sent)
        self.assertEqual(settled['event'], 'settled')
        for field in ('ts', 'result', 'waitedMs', 'newHead', 'to', 'from',
                      'token', 'deadline', 'paths', 'gateSha', 'refId'):
            self.assertIn(field, settled)
        self.assertEqual(settled['result'], 'expired')
        self.assertIsNone(settled['newHead'])
        self.assertEqual(settled['token'], sent['token'])

    # ---- AW5: handoff reply ----------------------------------------------

    def test_aw5_handoff_reply_exit0(self):
        self._write_control('handoff')
        res = self._run(self._args())
        self.assertEqual(res.returncode, 0, res.stdout + res.stderr)
        doc = _extract_json_line(res.stdout, 'ASK_WAIT_RESULT: ')
        self.assertIsNotNone(doc, res.stdout)
        self.assertEqual(doc['result'], 'handoff')
        self.assertRegex(doc['token'], r'^pgsh-[0-9a-f]{12}$')
        self.assertIn('handoff', doc['replyLine'])
        self.assertIn(f'from={TO}', doc['replyLine'])
        self.assertIsNone(doc['newHead'])

    # ---- AW6: defer reply -------------------------------------------------

    def test_aw6_defer_reply_exit3(self):
        self._write_control('defer')
        res = self._run(self._args())
        self.assertEqual(res.returncode, 3, res.stdout + res.stderr)
        doc = _extract_json_line(res.stdout, 'ASK_WAIT_RESULT: ')
        self.assertIsNotNone(doc, res.stdout)
        self.assertEqual(doc['result'], 'defer')

    # ---- AW7: deadline expiry ----------------------------------------------

    def test_aw7_no_reply_expires_at_deadline_with_heartbeats(self):
        res = self._run(self._args())  # deadline-min 1, poll-secs 1
        self.assertEqual(res.returncode, 4, res.stdout + res.stderr)
        doc = _extract_json_line(res.stdout, 'ASK_WAIT_RESULT: ')
        self.assertIsNotNone(doc, res.stdout)
        self.assertEqual(doc['result'], 'expired')
        self.assertGreaterEqual(doc['waitedMs'], 900)
        heartbeats = re.findall(r'ASK-WAIT heartbeat \S+ remaining=(\d+)',
                                res.stdout)
        self.assertTrue(heartbeats, 'no heartbeat lines on stdout')
        # remaining counts DOWN toward the deadline
        self.assertGreaterEqual(int(heartbeats[0]), int(heartbeats[-1]))

    # ---- AW8: head-moved mid-wait ------------------------------------------

    def test_aw8_head_moves_midwait_exit5(self):
        self._write_control('silent')
        argv = ['--to', TO, '--from', FROM, '--paths', PATHS,
                '--deadline-min', '3', '--gate-sha', GATE_SHA,
                '--summary', SUMMARY, '--poll-secs', '1']
        env = os.environ.copy()
        for k in list(env):
            if k.startswith('PA_PUSH_ASK_'):
                env.pop(k)
        env.update({
            'PA_PUSH_ASK_REPO': str(self.repo),
            'PA_PUSH_ASK_LEDGER': str(self.ledger),
            'PA_PUSH_ASK_BUS_CMD': self.bus_cmd,
            'ASK_BUS_CONTROL': str(self.control),
            'PA_HOME': str(self.pa_home),
            'PYTHONUTF8': '1',
        })
        proc = subprocess.Popen(['node', str(_SCRIPT), *argv], env=env,
                                stdout=subprocess.PIPE, stderr=subprocess.PIPE,
                                text=True, encoding='utf-8')
        try:
            self.assertTrue(self._wait_for(lambda: bool(self._ledger_lines())),
                            'helper never wrote the sent ledger line')
            (self.repo / 'g.txt').write_text('fix\n', encoding='utf-8')
            self._git('add', '-A')
            self._git('commit', '-m', 'fix: mechanical (push-gate self-heal)',
                      '--no-gpg-sign')
            new_sha = self._git('rev-parse', 'HEAD')
            out, _err = proc.communicate(timeout=60)
        finally:
            if proc.poll() is None:
                proc.kill()
        self.assertEqual(proc.returncode, 5, out)
        doc = _extract_json_line(out, 'ASK_WAIT_RESULT: ')
        self.assertIsNotNone(doc, out)
        self.assertEqual(doc['result'], 'head-moved')
        self.assertEqual(doc['newHead'], new_sha[:12])
        self.assertRegex(doc['newHead'], r'^[0-9a-f]{12}$')

    # ---- AW9: reply from a different address --------------------------------

    def test_aw9_reply_from_wrong_address_ignored(self):
        self._write_control('wrong_addr')
        res = self._run(self._args())
        self.assertEqual(res.returncode, 4, res.stdout + res.stderr)
        doc = _extract_json_line(res.stdout, 'ASK_WAIT_RESULT: ')
        self.assertEqual(doc['result'], 'expired')
        self.assertIsNone(doc['replyLine'])

    # ---- AW10: reply with wrong token ----------------------------------------

    def test_aw10_reply_with_wrong_token_ignored(self):
        self._write_control('wrong_token')
        res = self._run(self._args())
        self.assertEqual(res.returncode, 4, res.stdout + res.stderr)
        doc = _extract_json_line(res.stdout, 'ASK_WAIT_RESULT: ')
        self.assertEqual(doc['result'], 'expired')
        self.assertIsNone(doc['replyLine'])

    # ---- AW11: bus failing every poll ----------------------------------------

    def test_aw11_bus_failure_every_poll_still_expires_cleanly(self):
        self._write_control('fail')
        res = self._run(self._args())
        self.assertEqual(res.returncode, 4, res.stdout + res.stderr)
        doc = _extract_json_line(res.stdout, 'ASK_WAIT_RESULT: ')
        self.assertIsNotNone(doc, res.stdout)
        self.assertEqual(doc['result'], 'expired')
        self.assertIn('ASK-SENT: ', res.stdout)  # the ask itself went out fine


if __name__ == '__main__':
    unittest.main()
