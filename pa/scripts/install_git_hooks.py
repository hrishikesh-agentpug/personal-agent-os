#!/usr/bin/env python3
"""Idempotent installer for the framework git hooks.

Installs two copies of the tracked source `pa/scripts/git-hooks/pre-push-pii-guard`
into the target repo's hooks directory:

    pre-push     the push guard (scans outgoing commits, publish remotes only)
    commit-msg   the commit gate (scans the staged tree and the message)

The source decides which role it plays from the name it is invoked under, so
both hooks are byte-identical copies.

    python3 pa/scripts/install_git_hooks.py [--target <repo>] [--pa-home <dir>]
                                            [--only commit-msg] [--check]

Contract:
- The default target is the repo this script lives in.
- The hooks dir is `git -C <target> rev-parse --git-path hooks`, made
  absolute, so linked worktrees and core.hooksPath resolve correctly.
- Copies (never symlinks), mode 755. An existing hook with different content
  is moved to `<name>.pre-split.bak` and reported as `backed up: <name>`.
- Sets `git config pa.home <dir>` from --pa-home or env PA_HOME. With
  neither, prints `install: PA_HOME unknown - pass --pa-home` and exits 2.
- --check writes nothing: it prints the drift line (exit 0) or
  `drift check: FAILED (<hook>: missing|differs)` (exit 1).
- --profile-dir / --framework-dir install the repo-wall pre-commit hook into
  a profile repo (unchanged behaviour).

Re-run after every edit to the source: the drift check is what catches
"forgot to re-run".
"""
from __future__ import annotations

import argparse
import os
import shutil
import stat
import subprocess
import sys
from pathlib import Path

# Windows pipes default to cp1252; keep unicode in warnings from crashing.
for _stream in (sys.stdout, sys.stderr):
    if hasattr(_stream, "reconfigure"):
        _stream.reconfigure(encoding="utf-8", errors="replace")

# This file lives at pa/scripts/install_git_hooks.py, so the repo root is two parents up.
REPO_ROOT = Path(__file__).resolve().parents[2]
SOURCE_REL = Path("pa/scripts/git-hooks/pre-push-pii-guard")
HOOK_NAMES = ("pre-push", "commit-msg")
WALL_SOURCE_REL = Path("pa/scripts/git-hooks/pre-commit-repo-wall")
WALL_TARGET_REL = Path(".git/hooks/pre-commit")
BACKUP_SUFFIX = ".pre-split.bak"


def _git_env() -> dict:
    return {k: v for k, v in os.environ.items() if not k.startswith("GIT_")}


def _make_executable(target: Path) -> None:
    """chmod 755 - required on POSIX, a harmless no-op on Windows."""
    try:
        target.chmod(0o755)
    except OSError:
        pass


def _content_matches(target: Path, source: Path) -> bool:
    try:
        return target.read_bytes() == source.read_bytes()
    except OSError:
        return False


def resolve_hooks_dir(target: Path) -> Path:
    """Absolute hooks dir of `target` (worktree- and core.hooksPath-aware)."""
    target = Path(target).resolve()
    r = subprocess.run(["git", "-C", str(target), "rev-parse", "--git-path", "hooks"],
                       capture_output=True, text=True, encoding="utf-8", env=_git_env())
    if r.returncode != 0:
        raise FileNotFoundError(f"not a git repo: {target}")
    p = Path(r.stdout.strip())
    return (p if p.is_absolute() else target / p).resolve()


def _hook_names(only: str | None) -> tuple:
    if only is None:
        return HOOK_NAMES
    if only not in HOOK_NAMES:
        raise ValueError(f"--only must be one of: {', '.join(HOOK_NAMES)}")
    return (only,)


def drift(repo_root: Path | None = None, target: Path | None = None,
          only: str | None = None) -> list:
    """Return [(hook, 'missing'|'differs')] for every hook not matching the source."""
    root = (repo_root or REPO_ROOT).resolve()
    source = (root / SOURCE_REL).resolve()
    if not source.exists():
        raise FileNotFoundError(f"hook source not found: {source}")
    hooks_dir = resolve_hooks_dir(target or root)
    bad = []
    for name in _hook_names(only):
        path = hooks_dir / name
        if not path.exists():
            bad.append((name, "missing"))
        elif not _content_matches(path, source):
            bad.append((name, "differs"))
    return bad


def install(repo_root: Path | None = None, target: Path | None = None,
            pa_home: str | None = None, only: str | None = None) -> dict:
    """Copy the hook source into the target's hooks dir as pre-push / commit-msg.

    Returns {hooks: [names], backed_up: [names], hooks_dir, source, drift: [...]}.
    """
    root = (repo_root or REPO_ROOT).resolve()
    source = (root / SOURCE_REL).resolve()
    if not source.exists():
        raise FileNotFoundError(f"hook source not found: {source}")
    tgt = Path(target).resolve() if target else root
    hooks_dir = resolve_hooks_dir(tgt)
    hooks_dir.mkdir(parents=True, exist_ok=True)
    names = _hook_names(only)
    backed_up: list = []
    backup_kept: list = []
    for name in names:
        dest = hooks_dir / name
        if dest.is_symlink():
            # copyfile would write THROUGH a live symlink into whatever it
            # points at; never trust one, even if its content matches.
            dest.unlink()
        elif dest.exists():
            if _content_matches(dest, source):
                _make_executable(dest)
                continue
            bak = hooks_dir / (name + BACKUP_SUFFIX)
            if not bak.exists():  # keep the first backup; later drift is not precious
                os.replace(dest, bak)
                backed_up.append(name)
            else:
                backup_kept.append(name)
        shutil.copyfile(source, dest)
        _make_executable(dest)
    if pa_home:
        subprocess.run(["git", "-C", str(tgt), "config", "pa.home", str(pa_home)],
                       check=True, env=_git_env())
    return {"hooks": list(names), "backed_up": backed_up, "backup_kept": backup_kept, "hooks_dir": hooks_dir,
            "source": source, "drift": drift(root, tgt, only)}


def install_wall(profile_dir: Path, repo_root: Path | None = None,
                 framework_dir: Path | None = None) -> dict:
    """Copy the repo-wall pre-commit hook into profile repo P (`profile_dir`).

    With `framework_dir`, also records it as `git config pa.frameworkRoot` in P
    so the hook can find F without env. The hook stays inert until
    `profile.wall: armed` is set in config.yaml.
    """
    root = (repo_root or REPO_ROOT).resolve()
    source = (root / WALL_SOURCE_REL).resolve()
    target = Path(profile_dir).resolve() / WALL_TARGET_REL
    if not source.exists():
        raise FileNotFoundError(f"hook source not found: {source}")
    if not target.parent.parent.is_dir():
        raise FileNotFoundError(f"not a git repo (no .git dir): {profile_dir}")
    target.parent.mkdir(parents=True, exist_ok=True)
    changed = True
    if target.is_symlink():
        target.unlink()
    elif target.exists() and _content_matches(target, source):
        changed = False
    if changed:
        shutil.copyfile(source, target)
    _make_executable(target)
    if framework_dir is not None:
        subprocess.run(["git", "config", "pa.frameworkRoot", str(Path(framework_dir).resolve())],
                       cwd=Path(profile_dir).resolve(), check=True, env=_git_env())
    return {"method": "copy", "changed": changed, "verified": _content_matches(target, source),
            "target": target, "source": source, "warnings": []}


def _print_drift(bad: list, n: int) -> int:
    if not bad:
        print(f"drift check: CLEAN ({n} hooks)")
        return 0
    print("drift check: FAILED (" + ", ".join(f"{h}: {why}" for h, why in bad) + ")")
    return 1


def main(argv=None) -> int:
    parser = argparse.ArgumentParser(
        description="Install the framework pre-push and commit-msg PII hooks (copies).")
    parser.add_argument("--repo-root", help="Override the repo holding the hook source (tests).")
    parser.add_argument("--target", help="Repo to install the hooks into (default: this repo).")
    parser.add_argument("--pa-home", help="PA_HOME directory, recorded as git config pa.home "
                                          "(default: env PA_HOME).")
    parser.add_argument("--only", help="Install only this hook (commit-msg or pre-push).")
    parser.add_argument("--check", action="store_true",
                        help="Write nothing; report drift of installed hooks vs the source.")
    parser.add_argument("--profile-dir", help="Install the repo-wall pre-commit hook into this "
                                               "profile repo instead.")
    parser.add_argument("--framework-dir", help="With --profile-dir: record the framework repo "
                                                 "(git config pa.frameworkRoot) for the wall hook.")
    args = parser.parse_args(argv)

    root = Path(args.repo_root) if args.repo_root else REPO_ROOT
    target = Path(args.target) if args.target else None
    try:
        if args.profile_dir:
            res = install_wall(Path(args.profile_dir), root,
                               Path(args.framework_dir) if args.framework_dir else None)
            rel_t = os.path.relpath(res["target"], root) if res["target"].drive == root.drive else str(res["target"])
            print(f"{rel_t} {'already installed' if not res['changed'] else 'installed'} as copy")
            if res["verified"]:
                print("drift check: CLEAN (1 hooks)")
                return 0
            print("drift check: FAILED (pre-commit: differs)")
            return 1
        names = _hook_names(args.only)
        if args.check:
            return _print_drift(drift(root, target, args.only), len(names))
        pa_home = args.pa_home or os.environ.get("PA_HOME")
        if not pa_home:
            print("install: PA_HOME unknown \u2014 pass --pa-home")
            return 2
        res = install(root, target, pa_home, args.only)
    except FileNotFoundError as e:
        print(f"install_git_hooks: {e}", file=sys.stderr)
        return 1
    except ValueError as e:
        print(f"install_git_hooks: {e}", file=sys.stderr)
        return 2

    for name in res["backed_up"]:
        print(f"backed up: {name}")
    for name in res["backup_kept"]:
        print(f"backup kept: {name} (existing {name}{BACKUP_SUFFIX} not overwritten; "
              f"the drifted copy was replaced without a new backup)")
    for name in res["hooks"]:
        print(f"installed: {name}")
    print("pa.home: set")
    return _print_drift(res["drift"], len(res["hooks"]))


if __name__ == "__main__":
    sys.exit(main())
