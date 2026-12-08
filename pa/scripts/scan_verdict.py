#!/usr/bin/env python3
"""Privacy verdict for one commit and its publication message (branch-merge-flow, build-spec 2.4).

Runs the three regex tools of the release scan plus the strict LLM read over a throwaway snapshot of
the commit, prints counts and locations only, and optionally records the result as an immutable
verdict tag in the private working repo.

PRIVACY RULE: nothing this script prints, writes to a tag or puts in the verdict JSON ever holds a
matched private string. Output is counts and `path:a-b` locations. Tool output is parsed, never
echoed, and tool stderr is discarded. A location is listed only when the separation check finds no
private pattern in its path (a file name can itself be private); children write their temp files
(the strict guard's prompt files hold the list and the judged text) inside the snapshot, which is
always deleted.

Exit codes: 0 CLEAN, 1 DIRTY, 3 SETUP-ERROR, 4 INCOMPLETE.
"""
from __future__ import annotations

import argparse
import hashlib
import json
import os
import re
import shutil
import signal
import subprocess
import sys
import tarfile
import tempfile
import time
from datetime import datetime, timezone

SCHEMA = 1
MAX_LOCATIONS = 50
MESSAGE_NAME = ".pa-publication-message.txt"
RETIRE_MARK = "tripwire list changed since this state began"
SCRIPT_DIR = os.path.dirname(os.path.abspath(__file__))
DEFAULT_TOOLS_ROOT = os.path.dirname(os.path.dirname(SCRIPT_DIR))  # <checkout>/pa/scripts/<this>


class Setup(Exception):
    """A setup problem: printed as `SCAN SETUP-ERROR <text>`, exit 3."""


class Terminated(BaseException):
    """SIGTERM/SIGINT: cleanup runs, then the run reports INCOMPLETE."""


def now_iso() -> str:
    return datetime.now(timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ")


def stamp() -> str:
    return datetime.now(timezone.utc).strftime("%Y%m%dT%H%M%SZ")


def sha256_bytes(b: bytes) -> str:
    return hashlib.sha256(b).hexdigest()


def sha256_file(path: str) -> str:
    try:
        with open(path, "rb") as f:
            return sha256_bytes(f.read())
    except OSError:
        return "absent"


# --------------------------------------------------------------------------- config / environment


def resolve_pa_home() -> str:
    env = os.environ.get("PA_HOME")
    if env:
        return env
    try:
        r = subprocess.run(["git", "config", "--get", "pa.home"], capture_output=True, text=True,
                           encoding="utf-8", errors="replace", timeout=10)
        if r.returncode == 0 and r.stdout.strip():
            return os.path.expanduser(r.stdout.strip())
    except Exception:
        pass
    return os.path.join(os.path.expanduser("~"), ".pa")


def config_scan_value(pa_home: str, key: str) -> str | None:
    """`scan.<key>` from <PA_HOME>/config.yaml (minimal reader: no YAML library is guaranteed)."""
    try:
        with open(os.path.join(pa_home, "config.yaml"), encoding="utf-8") as f:
            lines = f.read().splitlines()
    except OSError:
        return None
    indent = None
    for ln in lines:
        if not ln.strip() or ln.lstrip().startswith("#"):
            continue
        cur = len(ln) - len(ln.lstrip())
        if indent is None:
            if re.match(r"^\s*scan:\s*$", ln):
                indent = cur
            continue
        if cur <= indent:
            indent = None
            if re.match(r"^\s*scan:\s*$", ln):
                indent = cur
            continue
        m = re.match(r"^\s*%s:\s*(.*?)\s*$" % re.escape(key), ln)
        if m:
            val = m.group(1)
            if len(val) >= 2 and val[0] == val[-1] and val[0] in "'\"":
                val = val[1:-1]
            return val or None
    return None


def git(repo: str, *args: str, check: bool = True, inp: bytes | None = None, extra_env=None) -> bytes:
    env = dict(os.environ)
    env.update(extra_env or {})
    r = subprocess.run(["git", "-C", repo, *args], input=inp, capture_output=True, env=env)
    if check and r.returncode != 0:
        verb = next((a for i, a in enumerate(args) if not a.startswith("-") and (i == 0 or args[i - 1] != "-c")),
                    "command")
        raise Setup("git %s failed exit=%d" % (verb, r.returncode))  # stderr may name private paths
    return r.stdout


# --------------------------------------------------------------------------- step 0, 1


def read_approval(repo: str, approval: str) -> tuple[str, bytes, str]:
    """(candidate, message bytes, normalized approval name) from the approval tag in repo."""
    name = approval[len("refs/tags/"):] if approval.startswith("refs/tags/") else approval
    ref = "refs/tags/" + name
    r = subprocess.run(["git", "-C", repo, "cat-file", "tag", ref], capture_output=True)
    if r.returncode != 0:
        raise Setup("approval tag not found: " + name)
    raw = r.stdout
    _hdr, _, body = raw.partition(b"\n\n")
    head, sep, msg = body.partition(b"\n---\n")
    if not sep:
        raise Setup("approval tag has no --- line: " + name)
    cand = None
    for ln in head.decode("utf-8", "replace").splitlines():
        if ln.startswith("candidate: "):
            cand = ln[len("candidate: "):].strip()
    if not cand or not re.fullmatch(r"[0-9a-f]{40}", cand):
        raise Setup("approval tag has no valid candidate line: " + name)
    return cand, msg, name


def resolve_commit(repo: str, rev: str) -> str:
    r = subprocess.run(["git", "-C", repo, "rev-parse", "--verify", "--quiet", rev + "^{commit}"],
                       capture_output=True, text=True)
    out = r.stdout.strip()
    if r.returncode != 0 or not re.fullmatch(r"[0-9a-f]{40}", out):
        raise Setup("cannot resolve commit " + rev)
    return out


def content_id(repo: str, commit: str) -> str:
    """The strict guard's blobs_sha256 convention (pre-push-pii-guard strict_read_tree)."""
    ls = git(repo, "ls-tree", "-r", "-z", commit)
    lines = []
    for e in ls.split(b"\0"):
        if not e:
            continue
        meta, _, p = e.partition(b"\t")
        sha = meta.decode().split()[2]
        lines.append("%s\t%s" % (p.decode("utf-8", "surrogateescape"), sha))
    lines.sort()
    return sha256_bytes(("\n".join(lines) + "\n").encode("utf-8", "surrogateescape"))


# --------------------------------------------------------------------------- step 2


def make_snapshot(repo: str, commit: str, message: bytes, scans_dir: str) -> str:
    os.makedirs(scans_dir, exist_ok=True)
    snap = tempfile.mkdtemp(prefix="snap-", dir=scans_dir)
    try:
        # export-ignore / export-subst would make git archive differ from the commit's tree
        gat = subprocess.run(["git", "-C", repo, "grep", "-l", "-E", "export-(ignore|subst)", commit, "--",
                              ".gitattributes", "*/.gitattributes"], capture_output=True)
        if gat.returncode == 0 and gat.stdout.strip():
            raise Setup("tree uses export-ignore or export-subst attributes")
        arch = subprocess.Popen(["git", "-C", repo, "archive", "--format=tar", commit],
                                stdout=subprocess.PIPE, stderr=subprocess.PIPE)
        try:
            with tarfile.open(fileobj=arch.stdout, mode="r|") as tf:
                try:
                    tf.extractall(snap, filter="tar")
                except TypeError:
                    tf.extractall(snap)
        finally:
            arch.stdout.close()
            err = arch.stderr.read()
            arch.stderr.close()
            rc = arch.wait()
        if rc != 0:
            raise Setup("git archive failed exit=%d" % rc)
        want = 0
        for e in git(repo, "ls-tree", "-r", "-z", commit).split(b"\0"):
            if e and e.partition(b"\t")[0].split()[1] == b"blob":
                want += 1
        got = 0
        for _dp, dirs, files in os.walk(snap):
            got += len(files)
            for d in list(dirs):
                if os.path.islink(os.path.join(_dp, d)):
                    got += 1
                    dirs.remove(d)
        if got != want:
            raise Setup("snapshot holds %d files, the commit holds %d" % (got, want))
        msg_path = os.path.join(snap, MESSAGE_NAME)
        if os.path.lexists(msg_path):
            # the message would replace a tree file (its content never read), or follow a symlink
            raise Setup("tree holds " + MESSAGE_NAME)
        fd = os.open(msg_path, os.O_WRONLY | os.O_CREAT | os.O_EXCL | getattr(os, "O_NOFOLLOW", 0), 0o600)
        with os.fdopen(fd, "wb") as f:
            f.write(message)
        base = ["-c", "core.autocrlf=false", "-c", "core.hooksPath=" + os.devnull,
                "-c", "commit.gpgsign=false", "-c", "user.name=t", "-c", "user.email=t@localhost"]
        env = {"GIT_CONFIG_GLOBAL": os.devnull, "GIT_CONFIG_NOSYSTEM": "1"}
        git(snap, "init", "-q", extra_env=env)
        git(snap, *base, "config", "core.autocrlf", "false", extra_env=env)
        git(snap, *base, "add", "-A", "-f", extra_env=env)  # -f: .gitignore must never hide content
        git(snap, *base, "commit", "-q", "--no-verify", "--allow-empty", "-m", "snapshot", extra_env=env)
    except BaseException:
        remove_tree(snap)
        raise
    return snap


def remove_tree(path: str) -> None:
    def onerr(func, p, _exc):
        try:
            os.chmod(p, 0o700)
            func(p)
        except OSError:
            pass
    shutil.rmtree(path, onerror=onerr)


# --------------------------------------------------------------------------- child processes


class Runner:
    """Runs children in their own process group so a termination can take the whole tree down."""

    def __init__(self) -> None:
        self.child: subprocess.Popen | None = None

    def run(self, cmd, cwd=None, env=None) -> tuple[int, str]:
        kw = {"start_new_session": True} if os.name != "nt" else {}
        self.child = subprocess.Popen(cmd, cwd=cwd, env=env, stdout=subprocess.PIPE,
                                      stderr=subprocess.PIPE, **kw)
        try:
            out, err = self.child.communicate()
        finally:
            self.kill()
        # Python children on Windows print CRLF; the line-anchored parsers below expect LF
        self.last_stderr = err.decode("utf-8", "replace").replace("\r\n", "\n")
        return self.child.returncode, out.decode("utf-8", "replace").replace("\r\n", "\n")

    def kill(self) -> None:
        c = self.child
        if c is None or c.poll() is not None:
            return
        if os.name == "nt":
            try:
                subprocess.run(["taskkill", "/F", "/T", "/PID", str(c.pid)], capture_output=True, timeout=30)
            except Exception:
                pass
        else:
            # the strict guard starts each engine call in its own session, so the group kill alone
            # would orphan the engines: collect every descendant first, then kill them all
            desc = descendants(c.pid)
            for pid in [c.pid] + desc:
                try:
                    if pid == c.pid or os.getpgid(pid) == pid:
                        os.killpg(pid, signal.SIGKILL)
                    else:
                        os.kill(pid, signal.SIGKILL)
                except OSError:
                    pass
        try:
            c.kill()
        except OSError:
            pass
        try:
            c.wait(timeout=10)
        except Exception:
            pass


def descendants(pid: int) -> list[int]:
    try:
        out = subprocess.run(["ps", "-axo", "pid=,ppid="], capture_output=True, text=True, timeout=10).stdout
    except Exception:
        return []
    kids: dict[int, list[int]] = {}
    for ln in out.splitlines():
        parts = ln.split()
        if len(parts) == 2 and parts[0].isdigit() and parts[1].isdigit():
            kids.setdefault(int(parts[1]), []).append(int(parts[0]))
    seen: list[int] = []
    todo = [pid]
    while todo:
        for k in kids.get(todo.pop(), []):
            if k not in seen and k != pid:
                seen.append(k)
                todo.append(k)
    return seen


# --------------------------------------------------------------------------- step 3


# content findings only: a PATH finding whose file name ends in ':<digits>' must never read as a location
LOC_CI = re.compile(r"^\s+content\s+(.+):(\d+)  \[[^\]]+\]\s*$")
LOC_SEP = re.compile(r"^VIOLATION (?:CONTENT |HISTORY-CONTENT \S+ )(.+?):(\d+) pattern#\d+\s*$")
LOC_STRICT = re.compile(r"^STRICT VIOLATION (.+):(\d+)-(\d+) chunk=\S+\s*$")
CI_PATH = re.compile(r"^\s+path\s+(.+)  \[[^\]]+\]$")
LOC_SPLIT = re.compile(r"^(.*):(\d+)-(\d+)$")
UNLISTABLE = re.compile("[\x00-\x1f\x7f\ufffd]")


def max_count(pattern: str, text: str) -> int | None:
    """The largest count over every match (one summary line in real output; a second, injected one
    through a file name can never lower the count)."""
    vals = [int(x) for x in re.findall(pattern, text)]
    return max(vals) if vals else None


def pattern_args(pa_home: str) -> list[str]:
    pats = []
    for n in ("operator-identifiers.txt", "pii-tripwires.txt"):
        p = os.path.join(pa_home, n)
        if os.path.isfile(p):
            pats += ["--patterns", p]
    return pats


def run_regex_tools(run: Runner, py: str, tools_root: str, snap: str, pa_home: str, env: dict,
                    locations: list[str], private_paths: set[str]) -> tuple[int, int, int]:
    """Counts as splitops scan_release parses them for every output the real tools print; an output
    they never print (no summary line, or a summary that contradicts the exit code) counts 1."""
    scripts = os.path.join(tools_root, "pa", "scripts")
    trip = os.path.join(pa_home, "pii-tripwires.txt")
    # 1 pii_ci_scan
    cmd = [py, os.path.join(scripts, "pii_ci_scan.py"), "--no-git", "--root", snap]
    if os.path.isfile(trip):
        cmd += ["--tripwire-file", trip]
    rc, out = run.run(cmd, cwd=tools_root, env=env)
    ci = max_count(r"FAIL: (\d+) finding", out)
    if ci is None:
        ci = 0 if rc == 0 and re.search(r"(?m)^OK: no findings\.$", out) else 1
    for ln in out.splitlines():
        mm = LOC_CI.match(ln)
        if mm:
            locations.append("%s:%s-%s" % (mm.group(1), mm.group(2), mm.group(2)))
        mm = CI_PATH.match(ln)
        if mm:
            private_paths.add(mm.group(1))
    # 2 public_separation_check. The gate judges only what a publication carries: the
    # candidate's tree and its paths, never the private history.
    rc, out = run.run([py, os.path.join(scripts, "public_separation_check.py"), "--repo", snap,
                       "--mode", "published"] + pattern_args(pa_home), cwd=tools_root, env=env)
    sep = max_count(r"SCAN OK .*violations=(\d+)", out)
    if sep is None or rc not in (0, 2) or (rc == 2 and sep == 0):
        sep = max(sep or 0, 1)
    for ln in out.splitlines():
        mm = LOC_SEP.match(ln)
        if mm:
            locations.append("%s:%s-%s" % (mm.group(1), mm.group(2), mm.group(2)))
    # 3 guard, regex layers only
    # The guard imports its structural scanner from `<git toplevel>/pa/scripts/pii_ci_scan.py`; with
    # cwd=<snap> that would be the scanned tree's copy (run in-process, or silently skipped when the tree
    # has none). GIT_WORK_TREE makes the toplevel the tools root; the guard's own git calls pass
    # --git-dir/--work-tree explicitly and it reads file contents relative to cwd (the snapshot).
    genv = dict(env, PA_HOME=pa_home, GIT_DIR=os.path.join(snap, ".git"), GIT_WORK_TREE=tools_root)
    rc, out = run.run([py, os.path.join(scripts, "git-hooks", "pre-push-pii-guard"), "--full", "--no-llm"],
                      cwd=snap, env=genv)
    vals = [int(x) for x in re.findall(r"AUDIT RESULT: (\d+) VIOLATION", out)
            + re.findall(r"regex layers: (\d+) violation", out)]
    if vals:
        guard = max(vals)
    else:  # the real guard always prints its regex-layer count; accept only its own clean line instead
        guard = 0 if rc == 0 and re.search("(?m)^\u2713  clean$", out) else 1
    if rc != 0 and guard == 0:
        guard = 1
    return ci, sep, guard


def listable_locations(run: Runner, py: str, tools_root: str, snap: str, pa_home: str, env: dict,
                       uniq: list[str], private_paths: set[str]) -> list[str]:
    """The locations whose path holds no private pattern. Paths go through the separation check's
    own path layer (--mode paths --paths); a path it flags, a path pii_ci_scan flagged, a path that
    cannot be checked exactly, or any failure of the check means the location is not listed."""
    def path_of(loc: str) -> str:
        m = LOC_SPLIT.match(loc)
        return m.group(1) if m else ""
    cand = sorted({p for p in map(path_of, uniq)
                   if p and p == p.strip() and not UNLISTABLE.search(p) and p not in private_paths})
    if not cand:
        return []
    lst = os.path.join(snap, ".git", "pa-location-paths.txt")
    with open(lst, "w", encoding="utf-8", newline="\n") as f:
        f.write("\n".join(cand) + "\n")
    rc, out = run.run([py, os.path.join(tools_root, "pa", "scripts", "public_separation_check.py"),
                       "--repo", snap, "--mode", "paths", "--paths", lst] + pattern_args(pa_home),
                      cwd=tools_root, env=env)
    ok = re.search(r"(?m)^SCAN OK .*violations=(\d+)\s*$", out)
    if rc not in (0, 2) or not ok:
        return []
    flagged = set(re.findall(r"(?m)^VIOLATION PATH (.*) pattern#\d+$", out))
    if (rc == 2 or int(ok.group(1)) > 0) and not flagged:
        return []
    allowed = set(cand) - flagged
    return [loc for loc in uniq if path_of(loc) in allowed]


# --------------------------------------------------------------------------- step 4


def write_guard_log(state: str, rc: int, out: str, err: str) -> None:
    """Keep the guard's own streams next to the state file (private working data: never printed,
    never in the verdict JSON, never in a tag). A write failure must never fail the run."""
    try:
        with open(state + ".guard.log", "w", encoding="utf-8", newline="\n") as f:
            f.write("strict guard run at %s exit=%d\n" % (now_iso(), rc))
            for label, text in (("--- stdout ---", out), ("--- stderr ---", err)):
                lines = text.splitlines()
                f.write(label + "\n")
                if len(lines) > 200:
                    f.write("... %d earlier lines dropped\n" % (len(lines) - 200))
                for ln in lines[-200:]:
                    f.write(ln + "\n")
    except OSError:
        pass


def run_strict(run: Runner, py: str, tools_root: str, snap: str, pa_home: str, base_env: dict, state: str,
               jobs: int, engine: str, engine_cmd: str | None, locations: list[str]) -> dict:
    guard = os.path.join(tools_root, "pa", "scripts", "git-hooks", "pre-push-pii-guard")
    env = dict(base_env, PA_HOME=pa_home)
    if engine_cmd:
        env["ZCLAUDE_CMD" if engine == "zclaude" else "AGY_CMD"] = engine_cmd
    os.makedirs(os.path.dirname(os.path.abspath(state)), exist_ok=True)
    cmd = [py, guard, "--full", "--strict", "--repo", snap, "--commit", "HEAD", "--state", state,
           "--jobs", str(jobs), "--engine", engine]
    retired = False
    for _attempt in range(2):
        rc, out = run.run(cmd, cwd=snap, env=env)
        if rc == 3 and RETIRE_MARK in run.last_stderr and os.path.exists(state) and not retired:
            os.replace(state, "%s.retired-%s" % (state, stamp()))
            retired = True
            continue
        break
    write_guard_log(state, rc, out, run.last_stderr)
    res = {"verdict": "INCOMPLETE", "judged": 0, "total": 0, "reason": "strict guard exit %d" % rc}
    for ln in out.splitlines():
        mm = LOC_STRICT.match(ln)
        if mm:
            locations.append("%s:%s-%s" % (mm.group(1), mm.group(2), mm.group(3)))
    found = re.findall(r"(?m)^STRICT RESULT judged=(\d+)/(\d+) .*verdict=(CLEAN|VIOLATIONS|INCOMPLETE)\s*$", out)
    if found:
        j, t, v = found[-1]  # the guard prints its result line last
        res.update(judged=int(j), total=int(t), verdict=v, reason="")
        if any(f[2] == "VIOLATIONS" for f in found):
            res["verdict"] = "VIOLATIONS"
        elif v == "CLEAN" and rc != 0:
            res.update(verdict="INCOMPLETE", reason="strict verdict CLEAN with exit %d" % rc)
        elif res["verdict"] == "INCOMPLETE":
            res["reason"] = "strict judged %s/%s" % (j, t)
        s = re.search(r"STRICT STOP class=([a-z0-9-]+)", out)
        if s:
            res["reason"] = "%s, stopped class=%s" % (res["reason"] or "strict incomplete", s.group(1))
    elif rc == 3:
        # the guard's stderr is never echoed (its git errors can name private paths); only messages
        # that carry no tree data pass through
        safe = re.compile(r"^strict: (engine (agy|zclaude) not found \(set (AGY|ZCLAUDE)_CMD\)"
                          r"|--jobs must be 1\.\.8|state file has rows but no header; refusing to resume)$")
        first = next((ln for ln in run.last_stderr.splitlines() if safe.match(ln)), "")
        raise Setup(first or "strict guard setup failure exit 3")
    else:
        # no result line and rc != 3: name the class that stopped the read
        prog = re.findall(r"(?m)^STRICT PROGRESS judged=(\d+)/(\d+)(?: |$)", out)
        judged, total = (int(prog[-1][0]), int(prog[-1][1])) if prog else (0, 0)
        stop = re.search(r"STRICT STOP class=([a-z0-9-]+)", out)
        if stop:
            cls = stop.group(1)
        elif "Traceback (most recent call last)" in run.last_stderr:
            cls = "crash"
        elif rc < 0:
            cls = "killed"
        else:
            cls = "exit-%d" % rc
        reason = ("strict guard exit %d after %d/%d, class=%s" % (rc, judged, total, cls)
                  if prog else "strict guard exit %d, class=%s" % (rc, cls))
        res.update(judged=judged, total=total, verdict="INCOMPLETE", reason=reason)
    if res["verdict"] == "INCOMPLETE" and not res["reason"]:
        res["reason"] = "strict incomplete"
    return res


# --------------------------------------------------------------------------- step 7


def record_tag(repo: str, remote: str, approval: str, doc: dict) -> str:
    parts = approval.split("/")
    if len(parts) != 3 or parts[0] != "approval":
        raise Setup("--record-tag needs an approval named approval/<machine>/<stamp>")
    tag = "verdict/%s/%s/%s" % (doc["scanner"], parts[1], parts[2])
    t = doc["tools"]
    locs = ",".join(doc["locations"]) if doc["locations"] else "none"
    msg = "\n".join([
        "pa-flow-verdict v1",
        "scanner: " + doc["scanner"],
        "approval: " + approval,
        "candidate: " + doc["candidate"],
        "content-id: " + doc["content_id"],
        "message-sha256: " + doc["message_sha256"],
        "lists: tripwires=%s identifiers=%s" % (doc["lists"]["tripwires"], doc["lists"]["identifiers"]),
        "tools: ci=%d sep=%d guard=%d strict=%s judged=%s engine=%s" % (
            t["ci"], t["sep"], t["guard"], t["strict"], t["judged"], t["engine"]),
        "result: " + doc["result"],
        "finished-at: " + doc["finished_at"],
        "locations: " + locs,
    ]) + "\n"
    fd, path = tempfile.mkstemp(prefix="verdict-tag-", suffix=".txt")
    try:
        with os.fdopen(fd, "wb") as f:
            f.write(msg.encode("utf-8"))
        git(repo, "-c", "user.name=pa-flow-scan", "-c", "user.email=scan@localhost", "-c", "tag.gpgSign=false",
            "tag", "-a", "-F", path, "--cleanup=verbatim", tag, doc["candidate"])
    finally:
        try:
            os.unlink(path)
        except OSError:
            pass
    try:
        git(repo, "push", "-q", "--no-follow-tags", remote, "refs/tags/%s:refs/tags/%s" % (tag, tag))
    except BaseException:
        # an unpushed local tag would make every retry fail on "already exists"
        git(repo, "tag", "-d", tag, check=False)
        raise
    return tag


# --------------------------------------------------------------------------- main


class Parser(argparse.ArgumentParser):
    def error(self, message):
        raise Setup("usage: " + message)


def build_parser() -> argparse.ArgumentParser:
    p = Parser(prog="scan_verdict.py", allow_abbrev=False, add_help=False)  # -h must not exit 0 (= CLEAN)
    p.add_argument("--repo", required=True)
    p.add_argument("--commit")
    p.add_argument("--message-file")
    p.add_argument("--scanner", required=True, choices=("mac", "windows"))
    p.add_argument("--approval")
    p.add_argument("--tools-root", default=DEFAULT_TOOLS_ROOT)
    p.add_argument("--state")
    p.add_argument("--engine", choices=("agy", "zclaude"))
    p.add_argument("--engine-cmd")
    p.add_argument("--jobs", type=int)
    p.add_argument("--regex-only", action="store_true")
    p.add_argument("--out")
    p.add_argument("--record-tag")
    return p


def main(argv: list[str]) -> int:
    doc = {"schema": SCHEMA, "scanner": None, "approval": None, "candidate": None, "content_id": None,
           "message_sha256": None, "lists": {"tripwires": "absent", "identifiers": "absent"},
           "tools": {"ci": 0, "sep": 0, "guard": 0, "strict": "SKIPPED", "judged": "0/0", "engine": "none"},
           "result": "SETUP-ERROR", "locations": [], "finished_at": None}
    code = 3
    lines: list[str] = []
    snap = None
    running_file = None
    run = Runner()

    fired: list[int] = []

    def on_term(_sig, _frm):
        if not fired:  # a second signal must not interrupt the cleanup of the first
            fired.append(_sig)
            raise Terminated()

    # an inherited repo location (a git hook, an alias) would make every `git -C` below read, and the
    # snapshot commit write, another repository; an inherited tripwire env would replace the list file
    for k in ("GIT_DIR", "GIT_WORK_TREE", "GIT_INDEX_FILE", "GIT_OBJECT_DIRECTORY", "GIT_COMMON_DIR",
              "GIT_ALTERNATE_OBJECT_DIRECTORIES", "GIT_NAMESPACE", "GIT_PREFIX", "PA_PII_TRIPWIRES"):
        os.environ.pop(k, None)
    stage = {"regex": False, "dirty": False, "uniq": 0}
    args = None

    signal.signal(signal.SIGTERM, on_term)
    signal.signal(signal.SIGINT, on_term)
    try:
        args = build_parser().parse_args(argv)
        doc["scanner"] = args.scanner
        pa_home = os.path.abspath(resolve_pa_home())  # children run with other working directories
        trip = os.path.join(pa_home, "pii-tripwires.txt")
        ident = os.path.join(pa_home, "operator-identifiers.txt")
        doc["lists"] = {"tripwires": sha256_file(trip), "identifiers": sha256_file(ident)}
        if not os.path.isfile(trip) and not os.path.isfile(ident):
            raise Setup("no private lists")
        repo = args.repo
        # step 0 inputs
        approval = None
        if args.approval:
            cand, amsg, approval = read_approval(repo, args.approval) if not (
                args.commit and args.message_file) else (None, None, args.approval)
            if approval.startswith("refs/tags/"):
                approval = approval[len("refs/tags/"):]
        else:
            cand = amsg = None
        if args.commit:
            commit = resolve_commit(repo, args.commit)
        elif cand:
            commit = resolve_commit(repo, cand)
        else:
            raise Setup("--commit or --approval is required")
        if args.message_file:
            try:
                with open(args.message_file, "rb") as f:
                    message = f.read()
            except OSError as exc:
                raise Setup("cannot read --message-file: %s" % exc.__class__.__name__)
        elif amsg is not None:
            message = amsg
        else:
            raise Setup("--message-file or --approval is required")
        if args.record_tag and not approval:
            raise Setup("--record-tag needs --approval")
        doc["approval"] = approval
        doc["candidate"] = commit
        doc["message_sha256"] = sha256_bytes(message)
        # step 1
        doc["content_id"] = content_id(repo, commit)
        engine = args.engine or config_scan_value(pa_home, "engine") or "agy"
        if engine not in ("agy", "zclaude"):
            raise Setup("unknown engine " + engine)
        jobs = args.jobs or int(config_scan_value(pa_home, "jobs") or 4)
        engine_cmd = args.engine_cmd or config_scan_value(pa_home, "engine_cmd")
        state = os.path.abspath(args.state or os.path.join(pa_home, "flow", "strict", engine + ".jsonl"))
        tools_root = os.path.abspath(args.tools_root)
        # step 6 liveness
        scans_dir = os.path.join(pa_home, "flow", "scans")
        label = approval.replace("/", "__") if approval else "adhoc-" + stamp()
        os.makedirs(os.path.join(scans_dir, "running"), exist_ok=True)
        running_file = os.path.join(scans_dir, "running", label + ".json")
        progress = state + ".progress.json"
        tmp = running_file + ".tmp"
        with open(tmp, "w", encoding="utf-8") as f:
            json.dump({"pid": os.getpid(), "started": now_iso(), "approval": approval, "state": state,
                       "progress": progress}, f)
        os.replace(tmp, running_file)
        # step 2 snapshot
        snap = make_snapshot(repo, commit, message, scans_dir)
        tmpd = os.path.join(snap, ".git", "pa-tmp")  # children's temp files die with the snapshot
        os.makedirs(tmpd)
        env = dict(os.environ, TMPDIR=tmpd, TEMP=tmpd, TMP=tmpd)
        locations: list[str] = []
        private_paths: set[str] = set()
        py = sys.executable
        # step 3 regex tools
        ci, sep, guard = run_regex_tools(run, py, tools_root, snap, pa_home, env, locations, private_paths)
        doc["tools"].update(ci=ci, sep=sep, guard=guard)
        lines += ["SCAN TOOL ci findings=%d" % ci, "SCAN TOOL sep violations=%d" % sep,
                  "SCAN TOOL guard violations=%d" % guard]
        stage.update(regex=True, dirty=bool(ci or sep or guard), uniq=len(set(locations)))
        # step 4 strict read
        strict = {"verdict": "SKIPPED", "judged": 0, "total": 0, "reason": ""}
        if not args.regex_only:
            strict = run_strict(run, py, tools_root, snap, pa_home, env, state, jobs, engine, engine_cmd,
                                locations)
            doc["tools"]["engine"] = engine
        stage["dirty"] = stage["dirty"] or strict["verdict"] == "VIOLATIONS"
        stage["uniq"] = len(set(locations))
        doc["tools"]["strict"] = strict["verdict"]
        doc["tools"]["judged"] = "%d/%d" % (strict["judged"], strict["total"])
        strict_line = "SCAN TOOL strict verdict=%s judged=%s" % (strict["verdict"], doc["tools"]["judged"])
        if strict["verdict"] == "INCOMPLETE" and strict["reason"]:
            strict_line += " reason=%s" % strict["reason"]
        lines.append(strict_line)
        # step 5 result
        seen = set()
        uniq = [x for x in locations if not (x in seen or seen.add(x))]
        if ci or sep or guard or strict["verdict"] == "VIOLATIONS":
            result, code = "DIRTY", 1
        elif strict["verdict"] == "INCOMPLETE":
            result, code = "INCOMPLETE", 4
        else:
            result, code = "CLEAN", 0
        doc["result"] = result
        doc["locations"] = listable_locations(run, py, tools_root, snap, pa_home, env, uniq,
                                              private_paths)[:MAX_LOCATIONS]
        doc["finished_at"] = now_iso()
        if result == "CLEAN":
            lines.append("SCAN RESULT CLEAN content=%s message=%s" % (
                doc["content_id"][:12], doc["message_sha256"][:12]))
        elif result == "DIRTY":
            lines.append("SCAN RESULT DIRTY locations=%d" % len(uniq))
        else:
            lines.append("SCAN RESULT INCOMPLETE reason=%s" % (strict["reason"] or "strict incomplete"))
        # step 7 record (an INCOMPLETE run records nothing: tags are immutable, a retry must stay possible)
        if args.record_tag and result != "INCOMPLETE":
            try:
                tag = record_tag(repo, args.record_tag, approval, doc)
                lines.append("SCAN TAG %s pushed" % tag)
            except Setup as exc:
                lines.append("SCAN SETUP-ERROR tag: %s" % exc)
                code = 3
    except Terminated:
        doc["finished_at"] = now_iso()
        doc["locations"] = []  # the path check did not run: list nothing
        if stage["regex"] and not any(ln.startswith("SCAN TOOL strict ") for ln in lines):
            skipped = args is not None and args.regex_only
            doc["tools"]["strict"] = "SKIPPED" if skipped else "INCOMPLETE"
            doc["tools"]["judged"] = "0/0"
            lines.append("SCAN TOOL strict verdict=%s judged=0/0" % doc["tools"]["strict"])
        lines = [ln for ln in lines if not ln.startswith(("SCAN RESULT ", "SCAN TAG ", "SCAN SETUP-ERROR "))]
        if stage["dirty"]:  # DIRTY beats INCOMPLETE; no tag is recorded
            doc["result"], code = "DIRTY", 1
            lines.append("SCAN RESULT DIRTY locations=%d" % stage["uniq"])
        else:
            doc["result"], code = "INCOMPLETE", 4
            lines.append("SCAN RESULT INCOMPLETE reason=terminated")
    except Setup as exc:
        doc["finished_at"] = now_iso()
        lines.append("SCAN SETUP-ERROR %s" % exc)
        code = 3
    except Exception as exc:  # never leave without the closing JSON line
        doc["finished_at"] = now_iso()
        lines.append("SCAN SETUP-ERROR unexpected %s" % exc.__class__.__name__)
        code = 3
    finally:
        signal.signal(signal.SIGTERM, signal.SIG_IGN)
        signal.signal(signal.SIGINT, signal.SIG_IGN)
        run.kill()
        if snap:
            remove_tree(snap)
        if running_file:
            for p in (running_file, running_file + ".tmp"):
                try:
                    os.unlink(p)
                except OSError:
                    pass
    if doc["result"] == "SETUP-ERROR" and doc["finished_at"] is None:
        doc["finished_at"] = now_iso()
    try:
        outp = args.out if args is not None else None
        if outp is None:  # argument parsing failed: find --out by hand
            for i, a in enumerate(argv):
                if a == "--out" and i + 1 < len(argv):
                    outp = argv[i + 1]
                elif a.startswith("--out="):
                    outp = a[len("--out="):]
        if outp:
            with open(outp, "w", encoding="utf-8") as f:
                json.dump(doc, f)
    except OSError:
        pass
    for ln in lines:
        print(ln)
    print("VERDICT_JSON: " + json.dumps(doc, separators=(",", ":")))
    sys.stdout.flush()
    return code


if __name__ == "__main__":
    sys.exit(main(sys.argv[1:]))
