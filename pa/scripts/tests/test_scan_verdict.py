"""Tests for pa/scripts/scan_verdict.py (branch-merge-flow WP-12, build-spec 2.4).

Every test builds throwaway repos and a temp PA_HOME holding pii-tripwires.txt with the fixture
token ZZPRIVATEZZ, then runs the real command with the real regex tools and the real strict guard.
The strict engine is the WP-10 stand-in (pa/tests/fixtures/flow/fake-strict-engine.mjs, VIOLATION
when a chunk holds ZZPRIVATEZZ) behind a shell wrapper that logs one line per call. No test touches
the real PA_HOME or the real home directory.
"""
from __future__ import annotations

import glob
import hashlib
import json
import os
import re
import shutil
import signal
import stat
import subprocess
import sys
import tempfile
import time
import unittest

HERE = os.path.dirname(os.path.abspath(__file__))
SCRIPT = os.path.normpath(os.path.join(HERE, "..", "scan_verdict.py"))
CHECKOUT = os.path.normpath(os.path.join(HERE, "..", "..", ".."))
FAKE_ENGINE = os.path.join(CHECKOUT, "pa", "tests", "fixtures", "flow", "fake-strict-engine.mjs")
NODE = shutil.which("node") or "node"
TOKEN = "ZZPRIVATEZZ"
STAMP = "20261205T100000Z"
APPROVAL = f"approval/mac/{STAMP}"
IS_WIN = os.name == "nt"
JSON_KEYS = {"schema", "scanner", "approval", "candidate", "content_id", "message_sha256",
             "lists", "tools", "result", "locations", "finished_at"}

# Windows cannot deliver a handled SIGTERM (os.kill SIGTERM = TerminateProcess), so the
# termination tests use CTRL_BREAK_EVENT and a tiny bootstrap that maps SIGBREAK onto the
# script's own Terminated exception. POSIX keeps the real SIGTERM path unchanged.
_WIN_BOOTSTRAP = (
    "import importlib.util, signal, sys\n"
    "spec = importlib.util.spec_from_file_location('scan_verdict_under_test', sys.argv[1])\n"
    "mod = importlib.util.module_from_spec(spec)\n"
    "spec.loader.exec_module(mod)\n"
    "def _break(_sig, _frm):\n"
    "    raise mod.Terminated()\n"
    "signal.signal(signal.SIGBREAK, _break)\n"
    "sys.exit(mod.main(sys.argv[2:]))\n"
)


def popen_scan(args, env, **kwargs):
    """Popen the real scan script; on Windows wrap it so CTRL_BREAK runs the cleanup path."""
    if IS_WIN:
        argv = [sys.executable, "-c", _WIN_BOOTSTRAP, SCRIPT, *args]
        kwargs["creationflags"] = subprocess.CREATE_NEW_PROCESS_GROUP
    else:
        argv = [sys.executable, SCRIPT, *args]
    return subprocess.Popen(argv, env=env, **kwargs)


def terminate_scan(p):
    if IS_WIN:
        try:
            p.send_signal(signal.CTRL_BREAK_EVENT)
            return
        except (ValueError, OSError):
            pass
    p.send_signal(signal.SIGTERM)


class Base(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.mkdtemp(prefix="scanverdict-test-")
        self.addCleanup(shutil.rmtree, self.tmp, True)
        self.home = os.path.join(self.tmp, "home")  # PA_HOME
        os.makedirs(self.home)
        self.write(os.path.join(self.home, "pii-tripwires.txt"), TOKEN + "\n")
        self.repo = os.path.join(self.tmp, "repo")
        self.calls = os.path.join(self.tmp, "engine-calls.log")
        open(self.calls, "w").close()
        self.engine = self.make_engine(0)
        env = {k: v for k, v in os.environ.items()
               if k not in ("PA_HOME", "ZCLAUDE_CMD", "AGY_CMD", "GIT_DIR", "GIT_WORK_TREE", "GIT_INDEX_FILE")
               and not k.startswith("PA_PII_") and not k.startswith("PA_FLOW_")}
        fakehome = os.path.join(self.tmp, "fakehome")
        env.update({
            "PA_HOME": self.home, "HOME": fakehome, "USERPROFILE": fakehome,
            "GIT_CONFIG_GLOBAL": os.devnull, "GIT_CONFIG_NOSYSTEM": "1",
            "GIT_AUTHOR_NAME": "t", "GIT_AUTHOR_EMAIL": "t@localhost",
            "GIT_COMMITTER_NAME": "t", "GIT_COMMITTER_EMAIL": "t@localhost",
            "PA_PII_STRICT_BACKOFF": "0,0,0", "PYTHONIOENCODING": "utf-8",
        })
        os.makedirs(fakehome)
        self.env = env
        self.git("init", "-q", "-b", "main", self.repo, cwd=self.tmp)

    # -- helpers ---------------------------------------------------------------------------------
    @staticmethod
    def write(path, text):
        os.makedirs(os.path.dirname(path), exist_ok=True)
        with open(path, "w", encoding="utf-8", newline="") as f:
            f.write(text)

    def git(self, *args, cwd=None, check=True):
        r = subprocess.run(["git", *args], cwd=cwd or self.repo, env=self.env,
                           capture_output=True, text=True, encoding="utf-8")
        if check and r.returncode != 0:
            raise AssertionError(f"git {args} failed: {r.stderr}")
        return r.stdout.strip()

    def commit(self, files, message="c"):
        for rel, text in files.items():
            if text is None:
                os.remove(os.path.join(self.repo, rel))
            else:
                self.write(os.path.join(self.repo, rel), text)
        self.git("add", "-A")
        self.git("commit", "-q", "-m", message)
        return self.git("rev-parse", "HEAD")

    def make_engine(self, delay, name="engine", pid_log=None):
        """A per-platform launcher around a Node wrapper that logs the call, optionally logs
        its pid, sleeps, then invokes the fake strict engine. `.cmd` on Windows, `.sh` elsewhere."""
        base = os.path.splitext(name)[0]
        wrapper = os.path.join(self.tmp, base + "-wrapper.mjs")
        self.write(wrapper, (
            "import { appendFileSync } from 'node:fs';\n"
            "import { spawnSync } from 'node:child_process';\n"
            "const [calls, delay, pids, node, fake, ...rest] = process.argv.slice(2);\n"
            "appendFileSync(calls, 'call\\n');\n"
            "if (pids) appendFileSync(pids, `${process.pid}\\n`);\n"
            "const ms = Number(delay) * 1000;\n"
            "if (ms > 0) await new Promise((r) => setTimeout(r, ms));\n"
            "const r = spawnSync(node, [fake, ...rest], { stdio: 'inherit' });\n"
            "process.exit(r.status ?? 0);\n"
        ))
        pid_arg = pid_log or ""
        if IS_WIN:
            path = os.path.join(self.tmp, base + ".cmd")
            self.write(path, f'@echo off\r\n"{NODE}" "{wrapper}" "{self.calls}" {int(delay)} '
                             f'"{pid_arg}" "{NODE}" "{FAKE_ENGINE}" %*\r\n')
        else:
            path = os.path.join(self.tmp, base + ".sh")
            self.write(path, f'#!/bin/sh\nexec "{NODE}" "{wrapper}" "{self.calls}" {int(delay)} '
                             f'"{pid_arg}" "{NODE}" "{FAKE_ENGINE}" "$@"\n')
            os.chmod(path, os.stat(path).st_mode | stat.S_IXUSR)
        return path

    def engine_calls(self):
        with open(self.calls) as f:
            return len([ln for ln in f if ln.strip()])

    def message_file(self, text="Add a feature\n"):
        p = os.path.join(self.tmp, "message.txt")
        self.write(p, text)
        return p

    def make_approval(self, commit, message="Add a feature\n"):
        body = ("pa-flow-approval v1\nmachine: mac\ncandidate: %s\nbase-merge: %s\ntask: none\n"
                "requested-at: 2026-12-05T10:00:00Z\nmessage-sha256: %s\n---\n%s"
                % (commit, commit, hashlib.sha256(message.encode()).hexdigest(), message))
        f = os.path.join(self.tmp, "approval-body.txt")
        self.write(f, body)
        self.git("tag", "-a", "-F", f, "--cleanup=verbatim", APPROVAL, commit)

    def scan(self, *extra, commit=None, message=None, scanner="mac", env=None, engine=True, default_args=True):
        args = [sys.executable, SCRIPT]
        if default_args:
            args += ["--repo", self.repo, "--commit", commit or "HEAD",
                     "--message-file", message or self.message_file(), "--scanner", scanner]
        if engine:
            args += ["--engine", "zclaude", "--engine-cmd", self.engine, "--jobs", "2"]
        args += list(extra)
        e = dict(self.env, **(env or {}))
        return subprocess.run(args, env=e, capture_output=True, text=True, encoding="utf-8",
                              errors="replace", timeout=300)

    @staticmethod
    def verdict_json(r):
        last = r.stdout.rstrip("\n").splitlines()[-1]
        assert last.startswith("VERDICT_JSON: "), r.stdout + r.stderr
        return json.loads(last[len("VERDICT_JSON: "):])

    def scans_dir(self):
        return os.path.join(self.home, "flow", "scans")

    def leftover_snapshots(self):
        d = self.scans_dir()
        return [n for n in (os.listdir(d) if os.path.isdir(d) else []) if n != "running"]

    def plain_files(self):
        return {"README.md": "A small project.\n", "lib/a.txt": "alpha\nbeta\n", "lib/b.txt": "gamma\n",
                "docs/guide.txt": "Read the guide.\n"}


class TestScanVerdict(Base):
    def test_clean_tree_prints_clean_and_exit_0(self):
        self.commit(self.plain_files())
        r = self.scan()
        self.assertEqual(r.returncode, 0, r.stdout + r.stderr)
        lines = r.stdout.splitlines()
        self.assertEqual(lines[0], "SCAN TOOL ci findings=0")
        self.assertEqual(lines[1], "SCAN TOOL sep violations=0")
        self.assertEqual(lines[2], "SCAN TOOL guard violations=0")
        self.assertRegex(lines[3], r"^SCAN TOOL strict verdict=CLEAN judged=\d+/\d+$")
        self.assertRegex(lines[4], r"^SCAN RESULT CLEAN content=[0-9a-f]{12} message=[0-9a-f]{12}$")
        self.assertRegex(lines[5], r"^VERDICT_JSON: \{")
        self.assertEqual(len(lines), 6)
        v = self.verdict_json(r)
        self.assertEqual(set(v), JSON_KEYS)
        self.assertEqual((v["schema"], v["result"], v["scanner"], v["locations"]), (1, "CLEAN", "mac", []))
        self.assertGreater(self.engine_calls(), 0)

    def test_token_in_tree_is_dirty_with_location_only(self):
        files = self.plain_files()
        files["lib/x.txt"] = f"first\nsecond has {TOKEN} inside\nthird\n"
        sha = self.commit(files)
        self.make_approval(sha)
        remote = os.path.join(self.tmp, "remote.git")
        self.git("init", "-q", "--bare", remote, cwd=self.tmp)
        self.git("remote", "add", "origin", remote)
        r = self.scan("--approval", APPROVAL, "--record-tag", "origin", scanner="windows")
        self.assertEqual(r.returncode, 1, r.stdout + r.stderr)
        self.assertNotIn(TOKEN, r.stdout)
        self.assertNotIn(TOKEN, r.stderr)
        self.assertRegex(r.stdout, r"SCAN RESULT DIRTY locations=[1-9]\d*\n")
        v = self.verdict_json(r)
        self.assertEqual(v["result"], "DIRTY")
        self.assertTrue(any(loc.startswith("lib/x.txt:") for loc in v["locations"]), v["locations"])
        for loc in v["locations"]:
            self.assertRegex(loc, r"^.+:\d+-\d+$")
        tag = f"verdict/windows/mac/{STAMP}"
        self.assertIn(f"SCAN TAG {tag} pushed", r.stdout)
        for repo in (self.repo, remote):
            msg = self.git("for-each-ref", "--format=%(contents)", f"refs/tags/{tag}", cwd=repo)
            self.assertIn("result: DIRTY", msg)
            self.assertNotIn(TOKEN, msg)
        self.assertEqual(self.git("for-each-ref", "refs/heads", cwd=remote), "")  # only the tag is pushed
        self.assertEqual(self.git("for-each-ref", "--format=%(refname)", cwd=remote), f"refs/tags/{tag}")

    def test_token_in_message_is_dirty(self):
        self.commit(self.plain_files())
        r = self.scan(message=self.message_file(f"Add a feature\n\nnote {TOKEN}\n"))
        self.assertEqual(r.returncode, 1, r.stdout + r.stderr)
        self.assertNotIn(TOKEN, r.stdout)
        v = self.verdict_json(r)
        self.assertEqual(v["result"], "DIRTY")
        self.assertTrue(any(loc.startswith(".pa-publication-message.txt:") for loc in v["locations"]),
                        v["locations"])

    def test_no_lists_is_setup_error_exit_3(self):
        self.commit(self.plain_files())
        os.remove(os.path.join(self.home, "pii-tripwires.txt"))
        r = self.scan()
        self.assertEqual(r.returncode, 3, r.stdout + r.stderr)
        self.assertIn("SCAN SETUP-ERROR no private lists", r.stdout)
        self.assertNotIn("SCAN RESULT", r.stdout)
        v = self.verdict_json(r)
        self.assertEqual(v["lists"], {"tripwires": "absent", "identifiers": "absent"})
        self.assertEqual(self.leftover_snapshots(), [])

    def test_engine_failure_is_incomplete_exit_4(self):
        self.commit(self.plain_files())
        r = self.scan("--engine-cmd", os.path.join(self.tmp, "no-such-engine"))
        self.assertEqual(r.returncode, 4, r.stdout + r.stderr)
        self.assertIn("SCAN TOOL strict verdict=INCOMPLETE", r.stdout)
        self.assertRegex(r.stdout, r"SCAN RESULT INCOMPLETE reason=\S.*\n")
        self.assertEqual(self.verdict_json(r)["result"], "INCOMPLETE")

    def test_tripwire_change_retires_state_and_rereads(self):
        self.commit(self.plain_files())
        r1 = self.scan()
        self.assertEqual(r1.returncode, 0, r1.stdout + r1.stderr)
        first = self.engine_calls()
        self.assertGreater(first, 0)
        state = os.path.join(self.home, "flow", "strict", "zclaude.jsonl")
        self.assertTrue(os.path.isfile(state))
        self.write(os.path.join(self.home, "pii-tripwires.txt"), TOKEN + "\nZZOTHERZZ\n")
        r2 = self.scan()
        self.assertEqual(r2.returncode, 0, r2.stdout + r2.stderr)
        self.assertEqual(len(glob.glob(state + ".retired-*")), 1)
        self.assertEqual(self.engine_calls() - first, first)  # a whole-tree read on a fresh state
        self.assertTrue(os.path.isfile(state))

    def test_state_carries_across_trees(self):
        files = self.plain_files()
        files.update({f"d{i}/f.txt": f"value {i}\nmore {i}\n" for i in range(4)})
        self.commit(files)
        r1 = self.scan()
        self.assertEqual(r1.returncode, 0, r1.stdout + r1.stderr)
        first = self.engine_calls()
        self.commit({"d0/f.txt": "value 0 changed\nmore 0\n"})
        r2 = self.scan()
        self.assertEqual(r2.returncode, 0, r2.stdout + r2.stderr)
        second = self.engine_calls() - first
        self.assertGreater(second, 0)
        self.assertLess(second, first)

    def test_snapshot_removed_after_run_and_after_failure(self):
        self.commit(self.plain_files())
        r = self.scan()
        self.assertEqual(r.returncode, 0, r.stdout + r.stderr)
        self.assertEqual(self.leftover_snapshots(), [])
        # failure: the run is terminated while the slow engine is judging
        self.engine = self.make_engine(30, "slow.sh")
        args = ["--repo", self.repo, "--commit", "HEAD",
                "--message-file", self.message_file(), "--scanner", "mac", "--engine", "zclaude",
                "--engine-cmd", self.engine, "--jobs", "1", "--state", os.path.join(self.tmp, "fresh.jsonl")]
        p = popen_scan(args, env=self.env, stdout=subprocess.PIPE, stderr=subprocess.PIPE, text=True)
        try:
            for _ in range(200):
                if self.leftover_snapshots() and self.engine_calls() > 0:
                    break
                time.sleep(0.1)
            self.assertTrue(self.leftover_snapshots(), "snapshot never appeared")
            terminate_scan(p)
            out, _err = p.communicate(timeout=60)
        finally:
            if p.poll() is None:
                p.kill()
        self.assertNotEqual(p.returncode, 0)
        self.assertEqual(self.leftover_snapshots(), [])
        self.assertEqual(os.listdir(os.path.join(self.scans_dir(), "running")), [])
        self.assertTrue(out.rstrip().splitlines()[-1].startswith("VERDICT_JSON: "), out)

    def test_content_id_matches_ls_tree_hash(self):
        files = self.plain_files()
        files["sp ace/odd name.txt"] = "x\n"
        sha = self.commit(files)
        r = self.scan()
        self.assertEqual(r.returncode, 0, r.stdout + r.stderr)
        entries = []
        for ln in self.git("ls-tree", "-r", sha).splitlines():
            meta, path = ln.split("\t", 1)
            entries.append(f"{path}\t{meta.split()[2]}")
        want = hashlib.sha256(("\n".join(sorted(entries)) + "\n").encode()).hexdigest()
        v = self.verdict_json(r)
        self.assertEqual(v["content_id"], want)
        self.assertEqual(v["candidate"], sha)
        self.assertIn(f"content={want[:12]}", r.stdout)

    def test_record_tag_message_format(self):
        sha = self.commit(self.plain_files())
        msg_text = "Add a feature\n"
        self.make_approval(sha, msg_text)
        remote = os.path.join(self.tmp, "remote.git")
        self.git("init", "-q", "--bare", remote, cwd=self.tmp)
        self.git("remote", "add", "origin", remote)
        # approval alone: candidate and message both come from the approval tag
        r = self.scan("--approval", APPROVAL, "--record-tag", "origin", scanner="windows",
                      default_args=False)
        r = self.scan("--repo", self.repo, "--approval", APPROVAL, "--scanner", "windows",
                      "--record-tag", "origin", default_args=False)
        self.assertEqual(r.returncode, 0, r.stdout + r.stderr)
        tag = f"verdict/windows/mac/{STAMP}"
        lines = r.stdout.splitlines()
        self.assertEqual(lines[-2], f"SCAN TAG {tag} pushed")
        self.assertEqual(self.git("cat-file", "-t", f"refs/tags/{tag}"), "tag")
        self.assertEqual(self.git("rev-parse", f"refs/tags/{tag}^{{commit}}"), sha)
        raw = subprocess.run(["git", "cat-file", "tag", f"refs/tags/{tag}"], cwd=self.repo, env=self.env,
                             capture_output=True).stdout.decode()
        body = raw.split("\n\n", 1)[1].split("\n")
        if body and body[-1] == "":
            body.pop()
        trip = hashlib.sha256((TOKEN + "\n").encode()).hexdigest()
        want = [
            "pa-flow-verdict v1",
            "scanner: windows",
            f"approval: {APPROVAL}",
            f"candidate: {sha}",
            None,  # content-id
            f"message-sha256: {hashlib.sha256(msg_text.encode()).hexdigest()}",
            f"lists: tripwires={trip} identifiers=absent",
            None,  # tools
            "result: CLEAN",
            None,  # finished-at
            "locations: none",
        ]
        self.assertEqual(len(body), len(want), body)
        for got, exp in zip(body, want):
            if exp is not None:
                self.assertEqual(got, exp)
        self.assertRegex(body[4], r"^content-id: [0-9a-f]{64}$")
        self.assertRegex(body[7], r"^tools: ci=0 sep=0 guard=0 strict=CLEAN judged=\d+/\d+ engine=zclaude$")
        self.assertRegex(body[9], r"^finished-at: \d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(\.\d+)?Z$")
        self.assertEqual(self.git("for-each-ref", "--format=%(refname)", "refs/tags/verdict", cwd=remote),
                         f"refs/tags/{tag}")
        self.assertEqual(self.verdict_json(r)["approval"], APPROVAL)

    def test_tools_run_from_tools_root_not_snapshot(self):
        planted_marker = os.path.join(self.tmp, "PLANTED-RAN")
        planted = f"open({planted_marker!r}, 'w').write('x')\n"
        files = self.plain_files()
        for name in ("pii_ci_scan.py", "public_separation_check.py"):
            files[f"pa/scripts/{name}"] = planted
        files["pa/scripts/git-hooks/pre-push-pii-guard"] = planted
        self.commit(files)
        root = os.path.join(self.tmp, "toolsroot")
        log = os.path.join(self.tmp, "tools.log")
        stub_head = ("import json, os, sys\n"
                     f"open({log!r}, 'a').write(json.dumps({{'tool': os.path.basename(__file__), "
                     "'file': os.path.abspath(__file__), 'cwd': os.getcwd(), 'argv': sys.argv[1:], "
                     "'git_dir': os.environ.get('GIT_DIR'), 'pa_home': os.environ.get('PA_HOME')}) + '\\n')\n")
        self.write(os.path.join(root, "pa", "scripts", "pii_ci_scan.py"),
                   stub_head + "print('PII CI scan: 1 tracked path(s)')\nprint('OK: no findings.')\n")
        self.write(os.path.join(root, "pa", "scripts", "public_separation_check.py"),
                   stub_head + "print('SCAN OK repo=x mode=published files=1 commits=1 violations=0')\n")
        self.write(os.path.join(root, "pa", "scripts", "git-hooks", "pre-push-pii-guard"),
                   stub_head + "if '--strict' in sys.argv:\n"
                   "    print('STRICT RESULT judged=2/2 violations=0 unjudged=0 binary=0 verdict=CLEAN')\n"
                   "else:\n    print('PII audit: scanned 1 tracked paths')\n    print('✓  clean')\n")
        r = self.scan("--tools-root", root, engine=True)
        self.assertEqual(r.returncode, 0, r.stdout + r.stderr)
        self.assertFalse(os.path.exists(planted_marker), "a tool from the snapshot was executed")
        with open(log) as lf:
            rows = [json.loads(ln) for ln in lf]
        self.assertEqual([x["tool"] for x in rows],
                         ["pii_ci_scan.py", "public_separation_check.py", "pre-push-pii-guard",
                          "pre-push-pii-guard"])
        for x in rows:
            self.assertTrue(x["file"].startswith(os.path.realpath(root)) or x["file"].startswith(root), x)
        scans = self.scans_dir()
        ci, sep, guard, strict = rows
        self.assertIn("--no-git", ci["argv"])
        self.assertIn("--tripwire-file", ci["argv"])
        self.assertEqual(sep["argv"][sep["argv"].index("--mode") + 1], "published")
        self.assertEqual(sep["argv"].count("--patterns"), 1)  # identifiers file absent here
        self.assertEqual(guard["argv"], ["--full", "--no-llm"])
        self.assertTrue(os.path.realpath(guard["cwd"]).startswith(os.path.realpath(scans)), guard)
        self.assertEqual(os.path.realpath(guard["git_dir"]),
                         os.path.realpath(os.path.join(guard["cwd"], ".git")))
        self.assertEqual(guard["pa_home"], self.home)
        self.assertIn("--strict", strict["argv"])
        self.assertEqual(strict["argv"][strict["argv"].index("--commit") + 1], "HEAD")
        self.assertEqual(strict["argv"][strict["argv"].index("--engine") + 1], "zclaude")
        self.assertEqual(strict["argv"][strict["argv"].index("--jobs") + 1], "2")
        self.assertEqual(os.path.realpath(strict["argv"][strict["argv"].index("--repo") + 1]),
                         os.path.realpath(guard["cwd"]))

    def test_liveness_file_present_during_and_absent_after(self):
        sha = self.commit({"README.md": "one small file\n"})
        self.make_approval(sha)
        self.engine = self.make_engine(3, "slow.sh")
        label = APPROVAL.replace("/", "__")
        running = os.path.join(self.scans_dir(), "running", label + ".json")
        args = [sys.executable, SCRIPT, "--repo", self.repo, "--approval", APPROVAL, "--scanner", "mac",
                "--engine", "zclaude", "--engine-cmd", self.engine, "--jobs", "1"]
        p = subprocess.Popen(args, env=self.env, stdout=subprocess.PIPE, stderr=subprocess.PIPE, text=True)
        seen = None
        try:
            for _ in range(300):
                if os.path.isfile(running):
                    with open(running) as f:
                        seen = json.load(f)
                    break
                if p.poll() is not None:
                    break
                time.sleep(0.05)
            out, err = p.communicate(timeout=120)
        finally:
            if p.poll() is None:
                p.kill()
        self.assertIsNotNone(seen, "liveness file never seen: " + out + err)
        self.assertEqual(p.returncode, 0, out + err)
        self.assertEqual(set(seen), {"pid", "started", "approval", "state", "progress"})
        self.assertEqual(seen["pid"], p.pid)
        self.assertEqual(seen["approval"], APPROVAL)
        self.assertTrue(seen["state"].endswith(os.path.join("flow", "strict", "zclaude.jsonl")), seen)
        self.assertFalse(os.path.exists(running))
        self.assertEqual(os.listdir(os.path.join(self.scans_dir(), "running")), [])


STUB_CI_OK = "print('PII CI scan: 1 tracked path(s)')\nprint('OK: no findings.')\n"
STUB_SEP_OK = "print('SCAN OK repo=x mode=published files=1 commits=1 violations=0')\n"
STUB_STRICT_CLEAN = "print('STRICT RESULT judged=2/2 violations=0 unjudged=0 binary=0 verdict=CLEAN')"
STUB_REGEX_CLEAN = ("print('PII audit: scanned 1 tracked paths - regex layers: 0 violation(s) "
                    "(0 in file NAMES, 0 in COMMIT MESSAGES)')\n    print('clean')")


def stub_guard(strict=STUB_STRICT_CLEAN, regex=STUB_REGEX_CLEAN):
    return f"import sys\nif '--strict' in sys.argv:\n    {strict}\nelse:\n    {regex}\n"


class TestScanVerdictHardening(Base):
    """Verifier additions (WP-12 verify, 2026-12-05): privacy of path names, fail-closed parsing,
    cleanup on termination, inherited git environment."""

    def assert_no_token(self, r, *texts):
        self.assertNotIn(TOKEN, r.stdout)
        self.assertNotIn(TOKEN, r.stderr)
        for t in texts:
            self.assertNotIn(TOKEN, t)

    def test_private_string_in_file_name_is_never_listed(self):
        cases = {"dir": {f"{TOKEN}/notes.txt": f"one\nhas {TOKEN} here\n"},
                 "file": {f"lib/{TOKEN}.txt": "harmless\n"}}
        for name, extra in cases.items():
            with self.subTest(name):
                self.setUp()
                files = self.plain_files()
                files.update(extra)
                sha = self.commit(files)
                self.make_approval(sha)
                remote = os.path.join(self.tmp, "remote.git")
                self.git("init", "-q", "--bare", remote, cwd=self.tmp)
                self.git("remote", "add", "origin", remote)
                out = os.path.join(self.tmp, "verdict.json")
                r = self.scan("--approval", APPROVAL, "--record-tag", "origin", "--out", out)
                self.assertEqual(r.returncode, 1, r.stdout + r.stderr)
                tag = f"verdict/mac/mac/{STAMP}"
                msgs = [self.git("for-each-ref", "--format=%(contents)", f"refs/tags/{tag}", cwd=repo)
                        for repo in (self.repo, remote)]
                with open(out, encoding="utf-8") as f:
                    out_text = f.read()
                self.assert_no_token(r, out_text, *msgs)
                self.assertIn("result: DIRTY", msgs[1])
                v = self.verdict_json(r)
                self.assertRegex(r.stdout, r"SCAN RESULT DIRTY locations=[1-9]\d*\n")
                for loc in v["locations"]:
                    self.assertRegex(loc, r"^.+:\d+-\d+$")

    def test_private_string_in_file_name_regex_only(self):
        files = self.plain_files()
        files[f"{TOKEN}/notes.txt"] = f"has {TOKEN} here\n"
        files["lib/x.txt"] = f"plain\nsecond {TOKEN}\n"
        self.commit(files)
        r = self.scan("--regex-only")
        self.assertEqual(r.returncode, 1, r.stdout + r.stderr)
        self.assert_no_token(r)
        self.assertIn("lib/x.txt:2-2", self.verdict_json(r)["locations"])  # a plain path is still listed

    def test_unparseable_or_inconsistent_tool_output_is_never_clean(self):
        cases = {
            "baseline": ({}, 0),
            "CRLF output (Windows) is still parsed": ({
                # Write raw bytes so a genuine CRLF survives Windows stdout translation
                # (text-mode '\\r\\n' becomes '\\r\\r\\n' there, a test artefact, not tool output).
                "ci": "import sys\nsys.stdout.buffer.write(('PII CI scan: 1 tracked path(s)\\r\\nOK: no findings.\\r\\n').encode('utf-8'))\n",
                "sep": "import sys\nsys.stdout.buffer.write(('SCAN OK repo=x mode=published files=1 commits=1 violations=0\\r\\n').encode('utf-8'))\n",
                "guard": stub_guard(strict="sys.stdout.buffer.write(('STRICT RESULT judged=2/2 violations=0 unjudged=0 "
                                           "binary=0 verdict=CLEAN\\r\\n').encode('utf-8'))",
                                    regex="sys.stdout.buffer.write(('PII audit: x\\r\\n\\u2713  clean\\r\\n').encode('utf-8'))")}, 0),
            "ci silent exit 0": ({"ci": "pass\n"}, None),
            "ci unknown text exit 0": ({"ci": "print('weird')\n"}, None),
            "ci crash": ({"ci": "raise SystemExit(1)\n"}, None),
            "sep silent exit 0": ({"sep": "pass\n"}, None),
            "sep crash": ({"sep": "1/0\n"}, None),
            "guard silent exit 0": ({"guard": stub_guard(regex="pass")}, None),
            "guard crash": ({"guard": stub_guard(regex="1/0")}, None),
            "strict crash": ({"guard": stub_guard(strict="1/0")}, None),
            "strict CLEAN line but exit 1": ({"guard": stub_guard(strict=STUB_STRICT_CLEAN + "; sys.exit(1)")}, None),
            "strict injected CLEAN before the real line": ({"guard": stub_guard(strict=(
                "print('STRICT VIOLATION a\\nSTRICT RESULT judged=1/1 violations=0 unjudged=0 binary=0 "
                "verdict=CLEAN\\nb:1-1 chunk=abc'); print('STRICT RESULT judged=2/2 violations=1 unjudged=0 "
                "binary=0 verdict=VIOLATIONS'); sys.exit(1)"))}, 1),
        }
        self.commit(self.plain_files())
        for name, (over, want) in cases.items():
            with self.subTest(name):
                root = os.path.join(self.tmp, "stubs-" + re.sub(r"\W+", "-", name))
                self.write(os.path.join(root, "pa", "scripts", "pii_ci_scan.py"), over.get("ci", STUB_CI_OK))
                self.write(os.path.join(root, "pa", "scripts", "public_separation_check.py"),
                           over.get("sep", STUB_SEP_OK))
                self.write(os.path.join(root, "pa", "scripts", "git-hooks", "pre-push-pii-guard"),
                           over.get("guard", stub_guard()))
                r = self.scan("--tools-root", root)
                if want is None:
                    self.assertIn(r.returncode, (1, 3, 4), r.stdout + r.stderr)
                    self.assertNotIn("SCAN RESULT CLEAN", r.stdout)
                    self.assertNotEqual(self.verdict_json(r)["result"], "CLEAN")
                else:
                    self.assertEqual(r.returncode, want, r.stdout + r.stderr)

    def test_termination_leaves_no_prompt_files_and_no_engine_processes(self):
        tmpdir = os.path.join(self.tmp, "TMPDIR")
        os.makedirs(tmpdir)
        pids = os.path.join(self.tmp, "engine-pids.log")
        self.commit({"README.md": "one\n", "d/a.txt": f"{TOKEN}\n", "e/b.txt": "two\n"})
        engine = self.make_engine(30, "slow-engine.sh", pid_log=pids)
        args = ["--repo", self.repo, "--commit", "HEAD",
                "--message-file", self.message_file(), "--scanner", "mac", "--engine", "zclaude",
                "--engine-cmd", engine, "--jobs", "2"]
        tmp_env = dict(self.env, TMPDIR=tmpdir, TEMP=tmpdir, TMP=tmpdir)
        p = popen_scan(args, env=tmp_env, stdout=subprocess.PIPE,
                       stderr=subprocess.PIPE, text=True)
        try:
            for _ in range(300):
                if self.engine_calls() >= 2:
                    break
                time.sleep(0.1)
            self.assertGreaterEqual(self.engine_calls(), 1, "the engine never started")
            time.sleep(0.3)
            terminate_scan(p)
            out, err = p.communicate(timeout=60)
        finally:
            if p.poll() is None:
                p.kill()
        lines = out.splitlines()
        self.assertEqual(lines[3], "SCAN TOOL strict verdict=INCOMPLETE judged=0/0", out)
        self.assertRegex(lines[4], r"^SCAN RESULT DIRTY locations=[1-9]\d*$", out)  # DIRTY beats INCOMPLETE
        self.assertEqual(p.returncode, 1, out + err)
        self.assertTrue(lines[-1].startswith("VERDICT_JSON: "), out)
        self.assertEqual(json.loads(lines[-1][len("VERDICT_JSON: "):])["result"], "DIRTY")
        self.assertNotIn(TOKEN, out + err)
        self.assertEqual(self.leftover_snapshots(), [])
        self.assertEqual(os.listdir(tmpdir), [], "a child left temp files (prompt files hold the list)")
        time.sleep(0.5)
        with open(pids) as f:
            alive = []
            for ln in f:
                try:
                    os.kill(int(ln), 0)
                    alive.append(int(ln))
                except (OSError, ValueError):
                    pass
        for pid in alive:
            os.kill(pid, signal.SIGKILL)
        self.assertEqual(alive, [], "engine processes outlived the run")

    def test_inherited_git_environment_is_ignored(self):
        sha = self.commit(self.plain_files())
        other = os.path.join(self.tmp, "other")
        self.git("init", "-q", other, cwd=self.tmp)
        self.write(os.path.join(other, "f.txt"), f"{TOKEN}\n")
        self.git("add", "-A", cwd=other)
        self.git("commit", "-q", "-m", "o", cwd=other)
        before = self.git("rev-parse", "HEAD", cwd=other)
        r = self.scan("--regex-only", env={"GIT_DIR": os.path.join(other, ".git"),
                                           "GIT_WORK_TREE": other, "PA_PII_TRIPWIRES": "ZZNOMATCHZZ"})
        self.assertEqual(self.git("rev-parse", "HEAD", cwd=other), before, "the snapshot committed elsewhere")
        self.assertEqual(r.returncode, 0, r.stdout + r.stderr)
        self.assertEqual(self.verdict_json(r)["candidate"], sha)

    def test_tree_holding_the_message_name_is_refused(self):
        # a tree file with the message's name would be replaced by the message (its content never read),
        # and a symlink with that name would make the message write land outside the snapshot
        victim = os.path.join(self.tmp, "victim.txt")
        self.write(victim, "original\n")
        for kind in ("file", "symlink"):
            with self.subTest(kind):
                link = os.path.join(self.repo, ".pa-publication-message.txt")
                if os.path.lexists(link):
                    os.remove(link)
                if kind == "file":
                    self.commit({".pa-publication-message.txt": f"held {TOKEN}\n", **self.plain_files()})
                else:
                    os.symlink(victim, link)
                    self.git("add", "-A")
                    self.git("commit", "-q", "-m", "link")
                r = self.scan("--regex-only")
                self.assertEqual(r.returncode, 3, r.stdout + r.stderr)
                self.assertIn("SCAN SETUP-ERROR tree holds .pa-publication-message.txt", r.stdout)
                self.assertNotIn(TOKEN, r.stdout + r.stderr)
                with open(victim) as f:
                    self.assertEqual(f.read(), "original\n")
                self.assertEqual(self.leftover_snapshots(), [])

    def test_real_guard_never_imports_code_from_the_scanned_tree(self):
        # the real tools (not stubs): the guard's structural layer must come from the tools root
        marker = os.path.join(self.tmp, "PLANTED-RAN")
        planted = f"open({marker!r}, 'a').write('ran\\n')\n"
        files = self.plain_files()
        files["pa/scripts/pii_ci_scan.py"] = planted
        files["pa/scripts/public_separation_check.py"] = planted
        files["lib/key.txt"] = "token " + "AKIA" + "ABCDEFGHIJKLMNOP here\n"  # structural class, built at run time
        self.commit(files)
        r = self.scan()
        self.assertFalse(os.path.exists(marker), "code from the scanned tree was executed")
        self.assertEqual(r.returncode, 1, r.stdout + r.stderr)
        # a tree without its own pa/scripts/pii_ci_scan.py still gets the guard's structural layer
        self.commit({"pa/scripts/pii_ci_scan.py": None, "pa/scripts/public_separation_check.py": None})
        r = self.scan("--regex-only")
        self.assertRegex(r.stdout, r"SCAN TOOL guard violations=[1-9]", r.stdout + r.stderr)

    def test_relative_pa_home_and_state_resolve_against_the_caller(self):
        files = self.plain_files()
        files["lib/x.txt"] = f"one {TOKEN}\n"
        self.commit(files)
        args = [sys.executable, SCRIPT, "--repo", "repo", "--commit", "HEAD", "--message-file",
                self.message_file(), "--scanner", "mac", "--engine", "zclaude", "--engine-cmd", self.engine,
                "--jobs", "2", "--state", os.path.join("st", "s.jsonl")]
        r = subprocess.run(args, cwd=self.tmp, env=dict(self.env, PA_HOME="home"), capture_output=True,
                           text=True, encoding="utf-8", errors="replace", timeout=300)
        self.assertEqual(r.returncode, 1, r.stdout + r.stderr)
        self.assertRegex(r.stdout, r"SCAN TOOL ci findings=[1-9]")  # the list file was found by every tool
        self.assertRegex(r.stdout, r"SCAN TOOL guard violations=[1-9]")
        self.assertTrue(os.path.isfile(os.path.join(self.tmp, "st", "s.jsonl")), r.stdout)

    def test_verdict_tag_is_immutable_and_a_failed_push_leaves_no_local_tag(self):
        sha = self.commit(self.plain_files())
        self.make_approval(sha)
        remote = os.path.join(self.tmp, "remote.git")
        self.git("init", "-q", "--bare", remote, cwd=self.tmp)
        tag = f"verdict/mac/mac/{STAMP}"
        base = ["--repo", self.repo, "--approval", APPROVAL, "--scanner", "mac", "--regex-only"]
        r = self.scan(*base, "--record-tag", remote, default_args=False, engine=False)
        self.assertEqual(r.returncode, 0, r.stdout + r.stderr)
        first = self.git("rev-parse", f"refs/tags/{tag}", cwd=remote)
        r = self.scan(*base, "--record-tag", remote, default_args=False, engine=False)
        self.assertEqual(r.returncode, 3, r.stdout + r.stderr)
        self.assertEqual(r.stdout.splitlines()[-2], "SCAN SETUP-ERROR tag: git tag failed exit=128")
        self.assertEqual(self.git("rev-parse", f"refs/tags/{tag}", cwd=remote), first)
        other = "approval/mac/20261205T120000Z"
        self.git("tag", "-a", "-m", "x", other, sha)
        r = self.scan("--repo", self.repo, "--commit", sha, "--message-file", self.message_file(),
                      "--approval", other, "--scanner", "mac", "--regex-only",
                      "--record-tag", os.path.join(self.tmp, "missing.git"), default_args=False, engine=False)
        self.assertEqual(r.returncode, 3, r.stdout + r.stderr)
        self.assertEqual(r.stdout.splitlines()[-2], "SCAN SETUP-ERROR tag: git push failed exit=128")
        self.assertEqual(self.git("tag", "-l", "verdict/mac/mac/20261205T120000Z"), "")  # a retry can record

    def test_structural_file_name_ending_in_line_number_is_never_listed(self):
        # a pii_ci_scan PATH finding whose name ends in ':<digits>' must not be read as a content location
        name = "lib/" + "ABCDE" + "1234F" + ":12"  # india-pan-number shape, built at run time
        files = self.plain_files()
        files[name] = "plain\n"
        files["lib/x.txt"] = f"one {TOKEN}\n"
        self.commit(files)
        r = self.scan("--regex-only")
        self.assertEqual(r.returncode, 1, r.stdout + r.stderr)
        v = self.verdict_json(r)
        self.assertNotIn("ABCDE" + "1234F", r.stdout + r.stderr)
        self.assertEqual(v["locations"], ["lib/x.txt:1-1"])

    def test_strict_guard_stderr_is_never_echoed(self):
        self.commit(self.plain_files())
        root = os.path.join(self.tmp, "errroot")
        self.write(os.path.join(root, "pa", "scripts", "pii_ci_scan.py"), STUB_CI_OK)
        self.write(os.path.join(root, "pa", "scripts", "public_separation_check.py"), STUB_SEP_OK)
        self.write(os.path.join(root, "pa", "scripts", "git-hooks", "pre-push-pii-guard"), stub_guard(
            strict=f"sys.stderr.write('strict: git ls-tree failed: lib/{TOKEN}.txt bad\\n'); sys.exit(3)"))
        r = self.scan("--tools-root", root)
        self.assertEqual(r.returncode, 3, r.stdout + r.stderr)
        self.assertNotIn(TOKEN, r.stdout + r.stderr)
        self.assertEqual(r.stdout.splitlines()[-2], "SCAN SETUP-ERROR strict guard setup failure exit 3")

    def test_tripwire_env_never_replaces_the_list_file(self):
        self.commit(self.plain_files())
        root = os.path.join(self.tmp, "envroot")
        log = os.path.join(self.tmp, "env.log")
        head = f"import os, sys\nopen({log!r}, 'a').write(repr(os.environ.get('PA_PII_TRIPWIRES')) + '\\n')\n"
        self.write(os.path.join(root, "pa", "scripts", "pii_ci_scan.py"), head + STUB_CI_OK)
        self.write(os.path.join(root, "pa", "scripts", "public_separation_check.py"), head + STUB_SEP_OK)
        self.write(os.path.join(root, "pa", "scripts", "git-hooks", "pre-push-pii-guard"), head + stub_guard())
        r = self.scan("--tools-root", root, env={"PA_PII_TRIPWIRES": "ZZNOMATCHZZ"})
        self.assertEqual(r.returncode, 0, r.stdout + r.stderr)
        with open(log) as f:
            self.assertEqual(set(f.read().split()), {"None"})


class TestScanVerdictStrictStop(Base):
    """Brief 01 (2026-12-08): a stopped strict read says why it stopped, and the guard's own
    output survives in a private log next to the state file."""

    def stub_root(self, strict, name="stoproot"):
        root = os.path.join(self.tmp, name)
        self.write(os.path.join(root, "pa", "scripts", "pii_ci_scan.py"), STUB_CI_OK)
        self.write(os.path.join(root, "pa", "scripts", "public_separation_check.py"), STUB_SEP_OK)
        self.write(os.path.join(root, "pa", "scripts", "git-hooks", "pre-push-pii-guard"),
                   stub_guard(strict=strict))
        return root

    def guard_log(self):
        return os.path.join(self.home, "flow", "strict", "zclaude.jsonl.guard.log")

    def test_crash_with_progress_names_class_and_keeps_guard_log(self):
        self.commit(self.plain_files())
        root = self.stub_root(
            "print('STRICT PROGRESS judged=2/9'); print('STRICT PROGRESS judged=2/9'); "
            "sys.stderr.write('Traceback (most recent call last):\\n'); sys.exit(1)")
        r = self.scan("--tools-root", root)
        self.assertEqual(r.returncode, 4, r.stdout + r.stderr)
        self.assertIn("SCAN TOOL strict verdict=INCOMPLETE judged=2/9 "
                      "reason=strict guard exit 1 after 2/9, class=crash", r.stdout.splitlines())
        log = self.guard_log()
        self.assertTrue(os.path.isfile(log), r.stdout + r.stderr)
        with open(log, encoding="utf-8") as f:
            text = f.read()
        self.assertIn("STRICT PROGRESS judged=2/9", text)
        self.assertIn("Traceback (most recent call last)", text)

    def test_named_stop_class_without_progress(self):
        self.commit(self.plain_files())
        root = self.stub_root("print('STRICT STOP class=quota'); sys.exit(1)")
        r = self.scan("--tools-root", root)
        self.assertEqual(r.returncode, 4, r.stdout + r.stderr)
        self.assertIn("SCAN TOOL strict verdict=INCOMPLETE judged=0/0 "
                      "reason=strict guard exit 1, class=quota", r.stdout.splitlines())

    def test_digit_bearing_stop_class(self):
        self.commit(self.plain_files())
        root = self.stub_root("print('STRICT STOP class=exit-137'); sys.exit(1)")
        r = self.scan("--tools-root", root)
        self.assertEqual(r.returncode, 4, r.stdout + r.stderr)
        self.assertIn("SCAN TOOL strict verdict=INCOMPLETE judged=0/0 "
                      "reason=strict guard exit 1, class=exit-137", r.stdout.splitlines())

    @unittest.skipIf(os.name == "nt", "POSIX-only: a SIGKILL self-termination reads rc < 0")
    def test_killed_child_names_class_killed(self):
        self.commit(self.plain_files())
        root = self.stub_root("import os, signal; os.kill(os.getpid(), signal.SIGKILL)")
        r = self.scan("--tools-root", root)
        self.assertEqual(r.returncode, 4, r.stdout + r.stderr)
        self.assertRegex(r.stdout, r"(?m)^SCAN TOOL strict verdict=INCOMPLETE judged=0/0 "
                                    r"reason=strict guard exit -\d+, class=killed$")

    def test_dirty_regex_with_stopped_strict_still_names_reason(self):
        files = self.plain_files()
        files["lib/x.txt"] = f"first\nsecond has {TOKEN} inside\nthird\n"  # the existing DIRTY fixture
        self.commit(files)
        root = os.path.join(self.tmp, "dirtyroot")
        os.makedirs(os.path.join(root, "pa", "scripts", "git-hooks"))
        for name in ("pii_ci_scan.py", "public_separation_check.py"):
            shutil.copy(os.path.join(CHECKOUT, "pa", "scripts", name),
                        os.path.join(root, "pa", "scripts", name))
        self.write(os.path.join(root, "pa", "scripts", "git-hooks", "pre-push-pii-guard"),
                   stub_guard(strict="print('STRICT PROGRESS judged=1/4'); sys.exit(1)"))
        r = self.scan("--tools-root", root)
        self.assertEqual(r.returncode, 1, r.stdout + r.stderr)
        self.assertRegex(r.stdout, r"(?m)^SCAN TOOL strict verdict=INCOMPLETE judged=1/4 reason=\S.*$")
        self.assertRegex(r.stdout, r"(?m)^SCAN RESULT DIRTY locations=\d+$")
        self.assertNotIn(TOKEN, r.stdout)

    def test_guard_stderr_token_lands_only_in_the_private_log(self):
        self.commit(self.plain_files())
        root = self.stub_root(
            f"sys.stderr.write('strict: private {TOKEN} here\\n'); sys.exit(1)")
        r = self.scan("--tools-root", root)
        log = self.guard_log()
        self.assertTrue(os.path.isfile(log), r.stdout + r.stderr)
        with open(log, encoding="utf-8") as f:
            self.assertIn(TOKEN, f.read())
        self.assertNotIn(TOKEN, r.stdout)
        self.assertNotIn(TOKEN, r.stderr)


if __name__ == "__main__":
    unittest.main()
