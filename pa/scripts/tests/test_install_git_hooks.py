"""Real-filesystem tests for pa/scripts/install_git_hooks.py (real git repos).

The installer copies the tracked hook source to <target>/hooks/pre-push and
<target>/hooks/commit-msg, records git config pa.home, and ends with a drift
verdict. These tests build throwaway git repos and run the real code.
"""
import contextlib
import importlib.util
import io
import os
import shutil
import stat
import subprocess
import tempfile
import unittest
from pathlib import Path

MODULE_PATH = os.path.join(
    os.path.dirname(os.path.dirname(os.path.abspath(__file__))),
    "install_git_hooks.py",
)
spec = importlib.util.spec_from_file_location("install_git_hooks", MODULE_PATH)
installer = importlib.util.module_from_spec(spec)
spec.loader.exec_module(installer)

SOURCE_CONTENT = "#!/usr/bin/env python3\nprint('guard v1')\n"


def git(cwd, *a):
    env = {k: v for k, v in os.environ.items() if not k.startswith("GIT_")}
    env.update({"GIT_AUTHOR_NAME": "t", "GIT_AUTHOR_EMAIL": "t@t",
                "GIT_COMMITTER_NAME": "t", "GIT_COMMITTER_EMAIL": "t@t"})
    return subprocess.run(["git", *a], cwd=str(cwd), capture_output=True, text=True,
                          encoding="utf-8", env=env)


def run_main(argv):
    out, err = io.StringIO(), io.StringIO()
    with contextlib.redirect_stdout(out), contextlib.redirect_stderr(err):
        rc = installer.main(argv)
    return rc, out.getvalue(), err.getvalue()


class Base(unittest.TestCase):
    def setUp(self):
        self._tmp = tempfile.mkdtemp(prefix="pa-install-hooks-")
        base = Path(self._tmp).resolve()
        # Hook source lives in a fake framework root; the target is a separate real repo.
        self.root = base / "framework"
        self.source = self.root / "pa" / "scripts" / "git-hooks" / "pre-push-pii-guard"
        self.source.parent.mkdir(parents=True)
        self.source.write_text(SOURCE_CONTENT, encoding="utf-8")
        self.target = base / "target"
        self.target.mkdir()
        git(self.target, "init", "-q")
        (self.target / "seed.txt").write_text("x\n")
        git(self.target, "add", ".")
        git(self.target, "commit", "-qm", "seed")
        self.hooks = self.target / ".git" / "hooks"
        self.home = base / "home"
        self.home.mkdir()

    def tearDown(self):
        shutil.rmtree(self._tmp, ignore_errors=True)

    def run_install(self, *extra):
        return run_main(["--repo-root", str(self.root), "--target", str(self.target),
                         "--pa-home", str(self.home), *extra])


class TestInstall(Base):
    def test_fresh_install_gets_both_hooks_and_pa_home(self):
        rc, out, _ = self.run_install()
        self.assertEqual(rc, 0, out)
        for line in ("installed: pre-push", "installed: commit-msg", "pa.home: set",
                     "drift check: CLEAN (2 hooks)"):
            self.assertIn(line, out)
        for name in ("pre-push", "commit-msg"):
            p = self.hooks / name
            self.assertFalse(p.is_symlink(), "copy-only: never a symlink")
            self.assertEqual(p.read_text(encoding="utf-8"), SOURCE_CONTENT)
            if os.name == "posix":  # Windows has no POSIX exec bit; chmod is a no-op there
                self.assertEqual(stat.S_IMODE(p.stat().st_mode), 0o755)
        self.assertEqual(git(self.target, "config", "pa.home").stdout.strip(), str(self.home))

    def test_only_commit_msg(self):
        rc, out, _ = self.run_install("--only", "commit-msg")
        self.assertEqual(rc, 0, out)
        self.assertIn("drift check: CLEAN (1 hooks)", out)
        self.assertTrue((self.hooks / "commit-msg").exists())
        self.assertFalse((self.hooks / "pre-push").exists())

    def test_rerun_is_a_noop_on_matching_content(self):
        self.run_install()
        before = (self.hooks / "pre-push").stat().st_mtime_ns
        rc, out, _ = self.run_install()
        self.assertEqual(rc, 0)
        self.assertNotIn("backed up", out)
        self.assertEqual((self.hooks / "pre-push").stat().st_mtime_ns, before)

    def test_differing_existing_hook_is_backed_up(self):
        self.hooks.mkdir(parents=True, exist_ok=True)
        (self.hooks / "pre-push").write_text("#!/bin/sh\necho old\n")
        rc, out, _ = self.run_install()
        self.assertEqual(rc, 0, out)
        self.assertIn("backed up: pre-push", out)
        self.assertNotIn("backed up: commit-msg", out)
        self.assertEqual((self.hooks / "pre-push.pre-split.bak").read_text(), "#!/bin/sh\necho old\n")
        self.assertEqual((self.hooks / "pre-push").read_text(encoding="utf-8"), SOURCE_CONTENT)

    def test_existing_backup_is_not_reported_as_new(self):
        self.hooks.mkdir(parents=True, exist_ok=True)
        (self.hooks / "pre-push.pre-split.bak").write_text("first\n")
        (self.hooks / "pre-push").write_text("#!/bin/sh\necho drift\n")
        rc, out, _ = self.run_install()
        self.assertEqual(rc, 0, out)
        self.assertNotIn("backed up: pre-push", out)
        self.assertIn("backup kept: pre-push", out)
        self.assertEqual((self.hooks / "pre-push.pre-split.bak").read_text(), "first\n")
        self.assertEqual((self.hooks / "pre-push").read_text(encoding="utf-8"), SOURCE_CONTENT)

    def test_no_pa_home_exits_2_and_writes_nothing(self):
        env = os.environ.pop("PA_HOME", None)
        try:
            rc, out, _ = run_main(["--repo-root", str(self.root), "--target", str(self.target)])
        finally:
            if env is not None:
                os.environ["PA_HOME"] = env
        self.assertEqual(rc, 2)
        self.assertIn("install: PA_HOME unknown", out)
        self.assertFalse((self.hooks / "pre-push").exists())

    def test_pa_home_env_is_used(self):
        old = os.environ.get("PA_HOME")
        os.environ["PA_HOME"] = str(self.home)
        try:
            rc, out, _ = run_main(["--repo-root", str(self.root), "--target", str(self.target)])
        finally:
            if old is None:
                os.environ.pop("PA_HOME", None)
            else:
                os.environ["PA_HOME"] = old
        self.assertEqual(rc, 0, out)
        self.assertEqual(git(self.target, "config", "pa.home").stdout.strip(), str(self.home))

    def test_stale_symlink_replaced_not_written_through(self):
        self.hooks.mkdir(parents=True, exist_ok=True)
        elsewhere = self.target.parent / "elsewhere.txt"
        elsewhere.write_text("precious\n")
        try:
            (self.hooks / "pre-push").symlink_to(elsewhere)
        except OSError as e:
            self.skipTest(f"cannot create symlinks here: {e}")
        rc, out, _ = self.run_install()
        self.assertEqual(rc, 0, out)
        self.assertFalse((self.hooks / "pre-push").is_symlink())
        self.assertEqual(elsewhere.read_text(), "precious\n")

    def test_missing_source_returns_1(self):
        self.source.unlink()
        rc, _, err = self.run_install()
        self.assertEqual(rc, 1)
        self.assertIn("not found", err)

    def test_source_edit_needs_reinstall(self):
        self.run_install()
        self.source.write_text(SOURCE_CONTENT + "print('v2')\n", encoding="utf-8")
        self.assertEqual((self.hooks / "pre-push").read_text(encoding="utf-8"), SOURCE_CONTENT)
        rc, out, _ = self.run_install()
        self.assertEqual(rc, 0, out)
        self.assertIn("v2", (self.hooks / "pre-push").read_text(encoding="utf-8"))


class TestCheck(Base):
    def test_check_clean_after_install(self):
        self.run_install()
        rc, out, _ = run_main(["--repo-root", str(self.root), "--target", str(self.target), "--check"])
        self.assertEqual(rc, 0)
        self.assertEqual(out.strip(), "drift check: CLEAN (2 hooks)")

    def test_check_reports_differs_after_edit(self):
        """Can-fail: a hook edited after install must be reported, exit 1."""
        self.run_install()
        (self.hooks / "commit-msg").write_text("#!/bin/sh\nexit 0\n")
        rc, out, _ = run_main(["--repo-root", str(self.root), "--target", str(self.target), "--check"])
        self.assertEqual(rc, 1)
        self.assertEqual(out.strip(), "drift check: FAILED (commit-msg: differs)")

    def test_check_reports_missing_and_writes_nothing(self):
        rc, out, _ = run_main(["--repo-root", str(self.root), "--target", str(self.target), "--check"])
        self.assertEqual(rc, 1)
        self.assertEqual(out.strip(), "drift check: FAILED (pre-push: missing, commit-msg: missing)")
        self.assertFalse((self.hooks / "pre-push").exists())
        self.assertEqual(git(self.target, "config", "--get", "pa.home").stdout.strip(), "")

    def test_check_needs_no_pa_home(self):
        self.run_install()
        env = os.environ.pop("PA_HOME", None)
        try:
            rc, out, _ = run_main(["--repo-root", str(self.root), "--target", str(self.target), "--check"])
        finally:
            if env is not None:
                os.environ["PA_HOME"] = env
        self.assertEqual(rc, 0, out)


class TestWorktree(Base):
    def test_worktree_target_resolves_to_common_hooks_dir(self):
        wt = self.target.parent / "wt"
        r = git(self.target, "worktree", "add", "-q", str(wt), "-b", "side")
        self.assertEqual(r.returncode, 0, r.stderr)
        rc, out, _ = run_main(["--repo-root", str(self.root), "--target", str(wt),
                               "--pa-home", str(self.home)])
        self.assertEqual(rc, 0, out)
        self.assertEqual((self.hooks / "pre-push").read_text(encoding="utf-8"), SOURCE_CONTENT)
        self.assertEqual((self.hooks / "commit-msg").read_text(encoding="utf-8"), SOURCE_CONTENT)
        self.assertFalse(list((self.target / ".git" / "worktrees").glob("*/hooks/pre-push")))

    def test_core_hookspath_is_honoured(self):
        custom = self.target.parent / "custom-hooks"
        git(self.target, "config", "core.hooksPath", str(custom))
        rc, out, _ = self.run_install()
        self.assertEqual(rc, 0, out)
        self.assertTrue((custom / "pre-push").exists())
        self.assertFalse((self.hooks / "pre-push").exists())


class TestNotARepo(Base):
    def test_non_repo_target_returns_1(self):
        plain = self.target.parent / "plain"
        plain.mkdir()
        rc, _, err = run_main(["--repo-root", str(self.root), "--target", str(plain),
                               "--pa-home", str(self.home)])
        self.assertEqual(rc, 1)
        self.assertIn("not a git repo", err)


if __name__ == "__main__":
    unittest.main()
