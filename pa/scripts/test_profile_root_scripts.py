"""PA_PROFILE_ROOT tests for audit_open_bugs.py and split-open-bugs.py.

Run with: python -m unittest test_profile_root_scripts.py
env set -> backlog/ read from the profile root; unset/empty -> old path.
"""
import contextlib
import importlib.util
import io
import os
import tempfile
import unittest
from pathlib import Path
from unittest import mock

HERE = Path(__file__).resolve().parent
ITEM = "#### [AI-1] sample bug\nbody text\n"


def _load(name, fname):
    spec = importlib.util.spec_from_file_location(name, HERE / fname)
    mod = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(mod)
    return mod


def _audit_backlog_root(mod, env):
    """Run main() with glob_backlog_files recorded; return the root it was given."""
    seen = []
    with mock.patch.dict(os.environ, env, clear=False):
        if "PA_PROFILE_ROOT" not in env:
            os.environ.pop("PA_PROFILE_ROOT", None)
        with mock.patch.object(mod, "glob_backlog_files", lambda r: seen.append(r) or []):
            with contextlib.redirect_stdout(io.StringIO()):
                mod.main(["--census", "/nonexistent", "--no-write"])
    return seen[0]


class AuditProfileRoot(unittest.TestCase):
    def setUp(self):
        self.mod = _load("audit_open_bugs", "audit_open_bugs.py")

    def test_env_set_reads_profile_backlog(self):
        with tempfile.TemporaryDirectory() as p:
            os.makedirs(os.path.join(p, "backlog"))
            Path(p, "backlog", "open-bugs.md").write_text(ITEM, encoding="utf-8")
            self.assertEqual(_audit_backlog_root(self.mod, {"PA_PROFILE_ROOT": p}), os.path.abspath(p))
            with mock.patch.dict(os.environ, {"PA_PROFILE_ROOT": p}):
                self.assertEqual(len(self.mod.glob_backlog_files(self.mod.profile_root(self.mod.REPO_ROOT))), 1)

    def test_env_unset_or_empty_uses_repo_root(self):
        want = os.path.abspath(self.mod.REPO_ROOT)
        self.assertEqual(_audit_backlog_root(self.mod, {}), want)
        self.assertEqual(_audit_backlog_root(self.mod, {"PA_PROFILE_ROOT": ""}), want)


class SplitProfileRoot(unittest.TestCase):
    def _repo(self, env):
        with mock.patch.dict(os.environ, env, clear=False):
            if "PA_PROFILE_ROOT" not in env:
                os.environ.pop("PA_PROFILE_ROOT", None)
            return _load("split_open_bugs", "split-open-bugs.py").REPO

    def test_env_set_points_at_profile_root(self):
        mod_repo = self._repo({"PA_PROFILE_ROOT": "/tmp/p-root"})
        self.assertEqual(mod_repo, Path("/tmp/p-root"))

    def test_env_unset_or_empty_derives_checkout_root(self):
        want = Path(_load("split_open_bugs", "split-open-bugs.py").__file__).resolve().parents[2]
        self.assertEqual(self._repo({}), want)
        self.assertEqual(self._repo({"PA_PROFILE_ROOT": ""}), want)


if __name__ == "__main__":
    unittest.main()
