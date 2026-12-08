"""G17: repo-wall pre-commit hook (real git repos, real hook, real commits)."""
import os
import subprocess
import sys
from pathlib import Path

import tempfile
import unittest

ROOT = Path(__file__).resolve().parents[3]
HOOK = ROOT / "pa/scripts/git-hooks/pre-commit-repo-wall"
INSTALLER = ROOT / "pa/scripts/install_git_hooks.py"
MSG = "repo-wall: pa/src/x.ts is tracked by the framework repo — commit it there"


def sandbox_env():
    # The hook looks up PA_FRAMEWORK_ROOT before the sandbox's framework repo, so an ambient
    # value would turn every "must block" case green. GIT_* is dropped so nothing of the
    # caller's git configuration reaches the sandbox.
    return {k: v for k, v in os.environ.items()
            if not k.startswith("GIT_") and k != "PA_FRAMEWORK_ROOT"}


def git(cwd, *a, env=None):
    e = sandbox_env()
    e.update({"GIT_AUTHOR_NAME": "t", "GIT_AUTHOR_EMAIL": "t@t", "GIT_COMMITTER_NAME": "t",
              "GIT_COMMITTER_EMAIL": "t@t"})
    e.update(env or {})
    return subprocess.run(["git", *a], cwd=cwd, capture_output=True, text=True, encoding="utf-8", env=e)


def write(repo, rel, text="x\n"):
    p = Path(repo) / rel
    p.parent.mkdir(parents=True, exist_ok=True)
    p.write_text(text)


def arm(home):
    (home / "config.yaml").write_text("profile:\n  name: x\n  wall: armed\n")


def commit(p, env):
    r = git(p, "commit", "-qm", "c", env=env)
    return r.returncode, r.stdout + r.stderr


def run_installer(*a):
    return subprocess.run([sys.executable, str(INSTALLER), *a], capture_output=True,
                          text=True, encoding="utf-8")


class RepoWall(unittest.TestCase):
    def setUp(self):
        self._td = tempfile.TemporaryDirectory()
        self.addCleanup(self._td.cleanup)
        self.tmp = tmp = Path(self._td.name)
        self.f, self.p, self.home = tmp / "pa-framework", tmp / "profile", tmp / "home"
        for d in (self.f, self.p, self.home):
            d.mkdir()
        for r in (self.f, self.p):
            git(r, "init", "-q")
        write(self.f, "pa/src/x.ts")
        git(self.f, "add", "."); git(self.f, "commit", "-qm", "f")
        write(self.p, "seed.txt")
        git(self.p, "add", "."); git(self.p, "commit", "-qm", "p")
        r = run_installer("--profile-dir", str(self.p))
        self.assertEqual(r.returncode, 0, r.stdout + r.stderr)
        self.env = {"PA_HOME": str(self.home)}

    def stage(self, rel, text="x\n"):
        write(self.p, rel, text)
        git(self.p, "add", ".")

    def test_armed_blocks_framework_tracked_path(self):
        arm(self.home)
        self.stage("pa/src/x.ts")
        rc, out = commit(self.p, self.env)
        self.assertNotEqual(rc, 0)
        self.assertIn(MSG, out)

    def test_case_variant_blocked_on_ignorecase_repo(self):
        arm(self.home)
        git(self.p, "config", "core.ignorecase", "true")
        self.stage("PA/SRC/x.ts")
        rc, out = commit(self.p, self.env)
        self.assertNotEqual(rc, 0)
        self.assertIn("repo-wall: PA/SRC/x.ts is tracked by the framework repo", out)

    def test_nfd_variant_blocked(self):
        import unicodedata
        arm(self.home)
        git(self.p, "config", "core.ignorecase", "true")
        nfc = unicodedata.normalize("NFC", "pa/src/caf\u00e9.ts")
        nfd = unicodedata.normalize("NFD", nfc)
        write(self.f, nfc)
        git(self.f, "add", "."); git(self.f, "commit", "-qm", "f2")
        self.stage(nfd)
        rc, out = commit(self.p, self.env)
        self.assertNotEqual(rc, 0)
        self.assertIn("is tracked by the framework repo", out)

    def test_hook_direct_exit_code(self):
        arm(self.home)
        self.stage("pa/src/x.ts")
        r = subprocess.run([sys.executable, str(HOOK)], cwd=self.p, capture_output=True, text=True,
                           encoding="utf-8", env={**sandbox_env(), **self.env})
        self.assertEqual(r.returncode, 1)
        self.assertIn(MSG, r.stdout)

    def test_untracked_in_framework_commits(self):
        arm(self.home)
        self.stage("profile/notes.md")
        self.assertEqual(commit(self.p, self.env)[0], 0)

    def test_unarmed_exits_zero(self):
        self.stage("pa/src/x.ts")
        self.assertEqual(commit(self.p, self.env)[0], 0)  # no config at all
        self.stage("pa/src/x.ts", "y\n")
        (self.home / "config.yaml").write_text("profile:\n  wall: off\n")
        self.assertEqual(commit(self.p, self.env)[0], 0)

    def test_deletion_of_framework_path_allowed(self):
        self.stage("pa/src/x.ts")
        git(self.p, "commit", "-qm", "pre")  # unarmed
        arm(self.home)
        git(self.p, "rm", "-q", "pa/src/x.ts")
        self.assertEqual(commit(self.p, self.env)[0], 0)

    def test_armed_framework_not_found_fails_closed_then_git_config(self):
        moved = self.tmp / "elsewhere" / "fw"
        moved.parent.mkdir()
        self.f.rename(moved)
        arm(self.home)
        self.stage("pa/src/x.ts")
        rc, out = commit(self.p, self.env)
        self.assertNotEqual(rc, 0)
        self.assertIn("framework repo was not found", out)
        r = run_installer("--profile-dir", str(self.p), "--framework-dir", str(moved))
        self.assertEqual(r.returncode, 0, r.stdout + r.stderr)
        rc, out = commit(self.p, self.env)
        self.assertNotEqual(rc, 0)
        self.assertIn(MSG, out)

    def test_installer_idempotent(self):
        r = run_installer("--profile-dir", str(self.p))
        self.assertIn("already installed", r.stdout)
        self.assertIn("CLEAN", r.stdout)


if __name__ == "__main__":
    unittest.main()
