#!/usr/bin/env python3
"""
Server-side PII / secret scanner for the public pa-framework mirror.

WHY THIS EXISTS
---------------
`pa/scripts/git-hooks/pre-push-pii-guard` is a LOCAL pre-push hook. It is the
only thing standing between the working tree and the public repo, and it has
four structural blind spots that a 2026-07-21 audit turned into real leaks:

  * it scans only the lines ADDED by a push, so anything already committed is
    never re-examined;
  * it scans file CONTENTS only, never file PATHS (a filename that named the
    user's bank sailed through every layer);
  * it is a local hook — uninstalled, broken, or bypassed via
    PA_SKIP_PII_GUARD=1, coverage silently drops to zero;
  * nothing on the server ever double-checks it.

This scanner is the server-side half. It runs in GitHub Actions on the public
repo (.github/workflows/pii-scan.yml) over the ENTIRE tracked tree at HEAD —
contents AND paths — and optionally over every path that ever existed in
history. It is also runnable by a human locally against the public mirror:

    python pa/scripts/pii_ci_scan.py --git-dir .git
    python pa/scripts/pii_ci_scan.py --git-dir .git --history-paths

WHAT IT CAN AND CANNOT CATCH  (read this before trusting it)
------------------------------------------------------------
The real personal-tripwire list lives at ~/.pa/pii-tripwires.txt, OUTSIDE the
repo, and must never be committed: publishing the list of things you are hiding
is itself a disclosure. So this scanner is a HYBRID:

  * STRUCTURAL classes (committed, always on) — credential shapes, bot-token
    and bot-handle shapes, private absolute paths, real-looking email
    addresses, private-key blocks, secret-looking assignments, and a GENERIC
    dictionary of financial-institution names. None of these reveal anything
    about the maintainer: the institution dictionary is a long generic list, so
    a hit tells you a provider name leaked, not which provider is theirs.

  * PERSONAL-TERM layer (optional) — regexes supplied out-of-band via the
    PA_PII_TRIPWIRES environment variable (in CI: a repository secret), or from
    a local file. Findings are reported as `personal-term#N` — never the
    pattern, never the matched text.

This is NOT equivalent to the local guard. Without the personal-term layer it
catches classes of secret, not this person's identity, and it has no semantic
(LLM) layer at all. Treat it as the backstop that makes a bypassed or broken
local hook survivable, not as a replacement for it.

CI-LOG SAFETY
-------------
CI logs on a public repo are public. A scanner that printed the string it
caught would leak the very thing it caught. This reporter therefore emits
ONLY: file path, line number, and the pattern CLASS NAME. Never the match,
never surrounding context, never the personal patterns themselves.

SUPPRESSION
-----------
Pattern definitions have to contain the shapes they hunt for, so lines between
`pii-scan:ignore-start` and `pii-scan:ignore-end`, and any line carrying
`pii-scan:ignore-line`, are skipped for CONTENT matching (paths are never
suppressible). This is deliberately visible in review — it is a readability
tool, not a security boundary.

EXIT CODES
----------
  0  scan completed, no findings
  1  scan completed, findings reported (fail the build)
  2  the scan itself could not run (bad usage, no files found)
"""
from __future__ import annotations

import argparse
import os
import re
import subprocess
import sys
import threading
import warnings

# Windows consoles may be cp1252; never let the report itself crash the scan.
for _stream in (sys.stdout, sys.stderr):
    try:
        _stream.reconfigure(encoding="utf-8", errors="replace")
    except Exception:
        pass

IGNORE_START = "pii-scan:ignore-start"
IGNORE_END = "pii-scan:ignore-end"
IGNORE_LINE = "pii-scan:ignore-line"

SKIP_EXTENSIONS = (
    ".png", ".jpg", ".jpeg", ".gif", ".ico", ".svg", ".pdf", ".db", ".sqlite",
    ".woff", ".woff2", ".ttf", ".eot", ".zip", ".gz", ".tar", ".exe", ".dll",
    ".so", ".dylib", ".class", ".jar", ".mp3", ".mp4", ".wav",
)
SKIP_DIR_NAMES = {
    ".git", ".git-public", "pa-public", "node_modules", "__pycache__", "dist",
    "build", "venv", ".venv", ".pytest_cache", ".mypy_cache", "coverage",
}
MAX_FILE_BYTES = 2_000_000

# --------------------------------------------------------------------------
# Structural pattern classes.
#
# Everything between the ignore sentinels below is exempt from CONTENT
# scanning — otherwise the scanner flags its own definitions on every run.
# pii-scan:ignore-start
# --------------------------------------------------------------------------

# Domains that are explicitly placeholder/CI-owned and never personal.
_PLACEHOLDER_EMAIL_DOMAINS = (
    "example.com", "example.org", "example.net", "example", "test", "invalid",
    "localhost", "domain.com", "yourdomain.com", "company.com", "email.com",
    "mydomain.com", "users.noreply.github.com", "noreply.github.com",
    "sample.com", "foo.com", "bar.com", "acme.com", "somewhere.com",
)
# Local-parts that are obviously generic even on a real-looking domain, plus
# role addresses (statements@, alerts@, …) — a role address identifies an
# organisation's mailbox, not a person, so it is not the PII class we block on.
_PLACEHOLDER_EMAIL_LOCALS = (
    "you", "user", "username", "someone", "example", "test", "tests", "demo",
    "sample", "your", "youremail", "me", "foo", "bar", "admin", "email",
    "noreply", "no-reply", "donotreply", "do-not-reply", "notifications",
    "notification", "alerts", "alert", "statements", "statement", "info",
    "support", "contact", "hello", "help", "team", "service", "mail", "news",
    "newsletter", "billing", "sales", "security", "abuse", "postmaster",
    # SSH remote URLs (git@github.com:owner/repo.git) are not email addresses.
    "git", "hg", "svn",
)
# Home-directory segments that are placeholders, CI users, or OS accounts.
_PLACEHOLDER_HOME_USERS = (
    "you", "user", "username", "youruser", "yourname", "runner", "root",
    "public", "default", "defaultuser", "administrator", "all users", "me",
    "ubuntu", "vagrant", "docker", "node", "ci", "actions", "test", "example",
    "<user>", "%username%", "$user", "${user}",
)
# Bot handles that are generic examples rather than a person's real bot.
# (Snake_case CODE symbols ending in _bot — restart_bot, is_bot — are excluded
# by the CONTEXT requirement on the handle pattern below, not by this list:
# an allowlist of every such identifier would be endless whack-a-mole.)
_GENERIC_BOT_HANDLES = (
    "telegram_bot", "example_bot", "sample_bot", "test_bot", "tests_bot",
    "my_bot", "your_bot", "the_bot", "a_bot", "some_bot", "demo_bot",
    "dummy_bot", "fake_bot", "mock_bot", "pa_bot", "assistant_bot",
    "echo_bot", "dev_bot", "local_bot", "stub_bot", "placeholder_bot",
)
# Values that look like a secret assignment but are obviously placeholders.
_PLACEHOLDER_SECRET_VALUES = re.compile(
    r"^(?:your|my|the|a|some|xxx+|change[_-]?me|replace[_-]?me|placeholder|"
    r"dummy|fake|sample|example|test|redacted|removed|none|null|undefined|"
    r"\.\.\.|<|\$\{|%|\*+$)",
    re.IGNORECASE,
)

# A generic dictionary of well-known banks / brokers / payment firms. This list
# is deliberately long and generic: it discloses nothing about which provider
# the maintainer actually uses, but it catches the "provider name hardcoded in
# a script, a test fixture, or a FILENAME" class that leaked in 2026-07.
# Ambiguous English words (axis, chase, discover, ally, mint, wise, target)
# are intentionally EXCLUDED — a false CI failure trains people to ignore it.
_FINANCIAL_INSTITUTIONS = (
    "hdfc", "icici", "kotak", "indusind", "idfc", "yesbank", "canara",
    "andhra bank", "bank of baroda", "punjab national", "federal bank",
    "au small finance", "bandhan bank", "rbl bank", "dbs bank", "citibank",
    "standard chartered", "hsbc", "barclays", "jpmorgan", "j\\.p\\. morgan",
    "morgan stanley", "goldman sachs", "wells fargo", "american express",
    "capital one", "santander", "natwest", "lloyds", "monzo", "revolut",
    "starling bank", "n26", "deutsche bank", "credit suisse", "ubs",
    "zerodha", "groww", "upstox", "angelone", "angel one", "5paisa",
    "indmoney", "smallcase", "kuvera", "coin by zerodha", "sharekhan",
    "motilal oswal", "iifl", "edelweiss", "geojit", "fyers", "dhan",
    "fidelity", "netbenefits", "vanguard", "schwab", "etrade", "e\\*trade",
    "robinhood", "interactive brokers", "tastytrade", "webull", "sofi",
    "betterment", "wealthfront", "coinbase", "binance", "kraken",
    "razorpay", "payu", "billdesk", "phonepe", "paytm", "bharatpe",
    "policybazaar", "bajaj finserv", "bajaj finance", "cred\\.club",
)

_CLASS_DEFS: list[tuple[str, str, str, int]] = [
    # (class name, regex, scope: content|path|both, extra re flags)
    ("telegram-bot-token",      r"[0-9]{8,10}:[A-Za-z0-9_\-]{35}",              "content", 0),
    # A CONTEXT prefix (@mention, t.me link, or a name/username assignment) is
    # required: a bare `\w+_bot` token matches ordinary snake_case identifiers
    # (restart_bot, is_bot) and would fail CI on clean code forever, which
    # trains people to ignore the check. The 2026-07-21 leak was a handle in a
    # bot fixture's username field, which this shape still catches.
    ("telegram-bot-handle",
     r"(?:@|t\.me/|(?:bot[_\-]?)?(?:user)?name\s*[:=]\s*[\"']?@?)"
     r"(?P<handle>[A-Za-z0-9][A-Za-z0-9_]{3,28}_bot)\b",                        "content", re.IGNORECASE),
    ("telegram-supergroup-id",  r"-100(?P<gid>[0-9]{10})\b",                    "both",    0),
    ("anthropic-api-key",       r"sk-ant-[A-Za-z0-9_\-]{20,}",                  "content", 0),
    ("openai-api-key",          r"sk-(?:proj|live|svcacct)-[A-Za-z0-9_\-]{20,}", "content", 0),
    ("google-api-key",          r"AIza[0-9A-Za-z_\-]{35}",                      "content", 0),
    ("google-oauth-client-id",  r"[0-9]{10,}-[a-z0-9]{20,}\.apps\.googleusercontent\.com", "content", 0),
    ("aws-access-key-id",       r"\b(?:AKIA|ASIA|AGPA|AIDA|AROA|AIPA|ANPA|ANVA)[A-Z0-9]{16}\b", "content", 0),
    ("github-token",            r"\bgh[pousr]_[A-Za-z0-9]{30,}\b",              "content", 0),
    ("slack-token",             r"\bxox[abprs]-[A-Za-z0-9\-]{10,}",             "content", 0),
    ("private-key-block",       r"-----BEGIN (?:RSA |EC |DSA |OPENSSH |PGP )?PRIVATE KEY(?: BLOCK)?-----", "content", 0),
    ("hardcoded-bot-token",     r"BOT_TOKEN\s*[:=]\s*[\"'][0-9]{6,}",           "content", 0),
    ("hardcoded-chat-id",       r"CHAT_ID\s*[:=]\s*[\"']-?[0-9]{7,}",           "content", 0),
    ("india-pan-number",        r"\b[A-Z]{5}[0-9]{4}[A-Z]\b",                   "both",    0),
    ("india-ifsc-code",         r"\b[A-Z]{4}0[A-Z0-9]{6}\b",                    "both",    0),
    # A plan record is private: any tracked path under plans/ except the README.
    ("private-plan-record",    r"^plans/(?!README\.md$)",                      "path",    0),
    ("phone-number",            r"\+(?:91|1|44|61|65|971)[\-\s]?[0-9]{3}[\-\s]?[0-9]{3,4}[\-\s]?[0-9]{3,4}\b", "both", 0),
]

# Classes needing a callable allowlist rather than a pure regex.
_EMAIL_RE = re.compile(r"\b[A-Za-z0-9._%+\-]+@[A-Za-z0-9.\-]+\.[A-Za-z]{2,}\b")
# The user segment is bounded to a plausible username: `C:\\Users\n` in a test
# string would otherwise capture the escape char `n` as a "leaked" username.
_WIN_HOME_RE = re.compile(r"[A-Za-z]:[\\/]{1,2}Users[\\/]{1,2}([A-Za-z0-9._%$<>{}\-]{2,32})", re.IGNORECASE)
_NIX_HOME_RE = re.compile(r"/(?:home|Users)/([A-Za-z0-9._%$<>{}\-]{2,32})")
_SECRET_ASSIGN_RE = re.compile(
    r"(?i)\b(?:api[_\-]?key|secret|client[_\-]?secret|access[_\-]?token|"
    r"refresh[_\-]?token|auth[_\-]?token|password|passwd|private[_\-]?key|"
    r"credential)s?\s*[:=]\s*[\"']([A-Za-z0-9_\-./+=]{20,})[\"']"
)
_FINANCIAL_RE = re.compile(
    r"(?<![A-Za-z0-9])(?:" + "|".join(_FINANCIAL_INSTITUTIONS) + r")(?![A-Za-z0-9])",
    re.IGNORECASE,
)
# machine-path: a drive-root, MSYS-drive or /Volumes path whose first segment is
# not a system dir or a placeholder. User-home paths stay with
# private-absolute-path.
_DRIVE_ROOT_RE = re.compile(r"(?<![A-Za-z0-9])[A-Za-z]:(?:\\\\|\\|/){1,2}(?P<seg>[A-Za-z0-9_$({][A-Za-z0-9._$ (){}-]{0,63}?)(?=[\\/'\"`\s)\],;:]|$)")
_MSYS_DRIVE_RE = re.compile(r"(?<![A-Za-z0-9_.~/$:-])/(?P<drive>[c-h])/(?P<seg>[A-Za-z][A-Za-z0-9_-]{1,63})(?=[/'\"`\s)\],;:]|$)")
_VOLUMES_RE = re.compile(r"/Volumes/(?P<seg>[A-Za-z0-9_][A-Za-z0-9._ -]{0,63}?)(?=[/'\"`\s)\],;:]|$)")
_MACHINE_SYSTEM = {"users", "windows", "winnt", "program", "program files",
                   "program files (x86)", "programdata", "system32", "msys64",
                   "cygwin64", "macintosh hd"}
_MACHINE_EXACT = {"wt", "repo", "repos", "path", "abs", "work", "code", "home", "data",
                  "logs", "notes", "tools", "local", "profile", "profile-dir", "seam",
                  "ptr", "ops", "reports", "host", "explicit", "already", "weird",
                  "nbody", "nother", "nsome", "operator-kb", "operator-repo",
                  "personal", "elsewhere", "somewhere", "nope", "other-location",
                  "any-clone-dir", "pa-home", "my project", "my dir", "my drafts",
                  "a b", "wt shape", "my drive"}
_MACHINE_WORDS = ("example", "fake", "sample", "dummy", "mock", "stub", "placeholder",
                  "fixture", "nonexistent", "test", "tmp", "temp", "evil", "other",
                  "some", "any", "custom", "not")
_MACHINE_EXT_RE = re.compile(r"\.[A-Za-z0-9]{1,5}$")
# Escape text, not a path: `X:\nsome words` in a quoted string is a label, a
# backslash-n escape and prose. A lowercase escape letter glued to a run of
# lowercase space-separated words is that shape; a real folder at a drive root
# is one token ("tools"), or capitalised ("Work Stuff"), or carries a separator.
_MACHINE_ESCAPE_PROSE_RE = re.compile(r"[ntrbfv][a-z0-9]+(?: [a-z0-9]+)+")
# --------------------------------------------------------------------------
# pii-scan:ignore-end
# --------------------------------------------------------------------------


class Finding:
    """A single hit. Deliberately holds NO matched text — there is no field
    that could leak the value into a public CI log even by accident."""

    __slots__ = ("where", "path", "line", "pattern_class")

    def __init__(self, where: str, path: str, line: int | None, pattern_class: str):
        self.where = where          # "content" | "path" | "history-path"
        self.path = path
        self.line = line
        self.pattern_class = pattern_class

    def format(self) -> str:
        loc = f"{self.path}:{self.line}" if self.line else self.path
        return f"  {self.where:<12} {loc}  [{self.pattern_class}]"

    def __repr__(self) -> str:  # pragma: no cover - debugging aid
        return f"Finding({self.where}, {self.path}, {self.line}, {self.pattern_class})"


def _compiled_classes() -> list[tuple[str, re.Pattern[str], str]]:
    out = []
    for name, pattern, scope, flags in _CLASS_DEFS:
        out.append((name, re.compile(pattern, flags), scope))
    return out


COMPILED_CLASSES = _compiled_classes()


def class_names() -> list[str]:
    """Every structural class this scanner knows about (for --list-classes)."""
    extra = ["email-address", "private-absolute-path", "secret-assignment",
             "financial-institution", "machine-path"]
    return [n for n, _p, _s in COMPILED_CLASSES] + extra


# --------------------------------------------------------------------------
# Personal-term layer (out-of-band patterns; never printed)
# --------------------------------------------------------------------------

def load_personal_terms(env_value: str | None, tripwire_file: str | None) -> tuple[list[re.Pattern[str]], str]:
    """
    Compile personal tripwire regexes from an out-of-band source.

    Returns (compiled patterns, source label). The source label is safe to
    print; the patterns themselves are NEVER printed — a finding cites
    `personal-term#N` only, because publishing the list of things you are
    hiding is itself a disclosure.
    """
    raw: list[str] = []
    source = "off"
    if env_value and env_value.strip():
        raw = [ln.strip() for ln in env_value.splitlines()]
        source = "env:PA_PII_TRIPWIRES"
    elif tripwire_file and os.path.isfile(tripwire_file):
        try:
            with open(tripwire_file, encoding="utf-8", errors="replace") as f:
                raw = [ln.strip() for ln in f]
            source = "file"
        except OSError:
            return [], "off"
    patterns: list[re.Pattern[str]] = []
    for line in raw:
        if not line or line.startswith("#"):
            continue
        try:
            patterns.append(re.compile(line, re.IGNORECASE))
        except re.error:
            continue  # a malformed personal pattern must never be echoed
    if not patterns:
        return [], "off" if source == "off" else f"{source} (0 usable patterns)"
    return patterns, source


# --------------------------------------------------------------------------
# Fast personal-pattern matching (shared by the three privacy scanners)
# --------------------------------------------------------------------------
#
# A personal list holds 1,300+ regexes and every line / path / message is
# tested against all of them. Two costs dominate: recompiling pattern STRINGS
# (re's 512-entry cache thrashes on a list that long) and running every regex
# on text that cannot possibly match. PatternBank fixes both with no change in
# findings: each pattern is compiled once, and a pattern that REQUIRES a
# literal run is only tried on texts that contain that run.

try:  # Python 3.11+
    import re._parser as _sre_parse
    import re._constants as _sre_constants
except ImportError:  # older Pythons (3.9 / 3.10)
    import sre_parse as _sre_parse
    import sre_constants as _sre_constants

# The only non-ASCII code points that re.IGNORECASE matches to an ASCII letter
# (checked exhaustively on Python 3.9 and 3.13): dotted capital I and dotless
# i -> i, long s -> s, Kelvin sign -> k. They are mapped BEFORE lowercasing so
# a literal check never misses a text the regex would match (an ASCII "kg"
# pattern matches the Kelvin sign under IGNORECASE; plain .lower() would not).
ASCII_CASEFOLD = {0x0130: "i", 0x0131: "i", 0x017F: "s", 0x212A: "k"}

_MIN_LITERAL = 3
_PARSE_LOCK = threading.Lock()  # catch_warnings swaps process-global state


def fold_lower(text: str) -> str:
    """Lowercase `text` the way IGNORECASE folds it onto ASCII letters."""
    return text.translate(ASCII_CASEFOLD).lower()


def required_literal(pattern: str, flags: int = re.IGNORECASE) -> str | None:
    """Longest lowercase ASCII literal every match of `pattern` must contain.

    Only a run of consecutive TOP-LEVEL literal ops counts: anything inside a
    branch, group, repeat or lookaround may be absent from a match, so it is
    never used. Returns None for runs shorter than 3 characters, or when the
    pattern does not parse.
    """
    try:
        # Analysis-only parse, so it stays silent: the real compile already
        # warned once (Python 3.9 DeprecationWarning for flags not at the
        # start), and a second warning would print pattern text again.
        with _PARSE_LOCK, warnings.catch_warnings():
            warnings.simplefilter("ignore")
            tree = _sre_parse.parse(pattern, flags | re.IGNORECASE)
    except Exception:
        return None
    best = cur = ""
    for op, arg in tree:
        if op is _sre_constants.LITERAL and arg < 128:
            cur += chr(arg)
        else:
            if len(cur) > len(best):
                best = cur
            cur = ""
    if len(cur) > len(best):
        best = cur
    best = best.lower()
    return best if len(best) >= _MIN_LITERAL else None


# own_words: textual word extraction shared with the guard's _piece_list
# (brief 01, 2026-12-08). The two-character escapes below are pure regex
# syntax — their letters are never literal text — so they are deleted whole;
# every other backslash is dropped. Words are the maximal runs of >= 3
# word-characters (underscore excluded), folded, deduped, first-occurrence
# order. Never compiles, never raises.
_OWN_WORDS_ESCAPES = set("dDwWsSbBAZz")
_OWN_WORDS_MEMO: dict = {}


def _own_words_uncached(pattern: str) -> list[str]:
    s = pattern
    i = 0
    while i < len(s) - 1:
        if s[i] == "\\" and s[i + 1] in _OWN_WORDS_ESCAPES:
            s = s[:i] + s[i + 2:]
        else:
            i += 1
    s = s.replace("\\", "")
    seen = set()
    out = []
    for m in re.finditer(r"[^\W_]{3,}", s):
        w = fold_lower(m.group(0))
        if w not in seen:
            seen.add(w)
            out.append(w)
    return out


def own_words(pattern: str) -> list[str]:
    """The words of `pattern`'s own text: maximal runs of >= 3 [^\\W_]
    characters after regex-syntax removal, fold_lower-folded, deduped in
    first-occurrence order. Pure and textual: a pattern that would not
    compile still yields words from its text."""
    words = _OWN_WORDS_MEMO.get(pattern)
    if words is None:
        words = _own_words_uncached(pattern)
        if len(_OWN_WORDS_MEMO) >= 8192:
            _OWN_WORDS_MEMO.clear()
        _OWN_WORDS_MEMO[pattern] = words
    return list(words)


class PatternBank:
    """An ordered, numbered set of regexes compiled once, with a literal prefilter.

    `patterns` are strings (compiled with IGNORECASE) or already-compiled
    patterns (flags kept). Numbers are 1-based positions in the given list
    unless `numbers` supplies them. A string that does not compile is skipped
    (its number stays reserved).

    Soundness: if a pattern requires literal L (see required_literal) then any
    text it matches contains L up to case folding, so a text whose fold_lower()
    lacks L cannot match it and the regex may be skipped without changing any
    result. Patterns with no usable literal are always candidates.
    """

    def __init__(self, patterns, numbers=None):
        self._entries: list[tuple[int, re.Pattern[str], str | None]] = []
        self._nolit: list[tuple[int, re.Pattern[str], str | None]] = []
        self._tri: dict[str, list[tuple[int, re.Pattern[str], str | None]]] = {}
        for pos, p in enumerate(patterns, start=1):
            n = pos if numbers is None else numbers[pos - 1]
            if isinstance(p, str):
                try:
                    rx = re.compile(p, re.IGNORECASE)
                except re.error:
                    continue
                lit = required_literal(p)
            else:
                rx = p
                lit = required_literal(p.pattern, p.flags)
            entry = (n, rx, lit)
            self._entries.append(entry)
            if lit is None:
                self._nolit.append(entry)
            else:
                self._tri.setdefault(lit[:3], []).append(entry)

    def __len__(self) -> int:
        return len(self._entries)

    def candidates(self, views: list[str]) -> list[tuple[int, re.Pattern[str]]]:
        """(number, compiled) of every pattern that might match any of `views`,
        in original order."""
        found = {e[0]: e for e in self._nolit}
        tri = self._tri
        if tri:
            for view in views:
                low = fold_lower(view)
                if len(low) < _MIN_LITERAL:
                    continue
                if len(low) < len(tri):
                    keys = {low[i:i + 3] for i in range(len(low) - 2)}
                    keys.intersection_update(tri)
                else:
                    keys = [k for k in tri if k in low]
                for k in keys:
                    for e in tri[k]:
                        if e[2] in low:
                            found[e[0]] = e
        return [(n, found[n][1]) for n in sorted(found)]

    def hits(self, views: list[str]):
        """Yield the numbers (original order) of patterns matching any view."""
        for n, rx in self.candidates(views):
            for v in views:
                if rx.search(v):
                    yield n
                    break


# --------------------------------------------------------------------------
# Matching
# --------------------------------------------------------------------------

def _email_is_placeholder(match: str) -> bool:
    local, _, domain = match.partition("@")
    domain = domain.lower()
    local = local.lower()
    if any(domain.endswith("." + d) or domain == d for d in _PLACEHOLDER_EMAIL_DOMAINS):
        return True
    if domain.endswith((".example", ".test", ".invalid", ".local", ".localhost")):
        return True
    if "example" in domain or "placeholder" in domain or "dummy" in domain:
        return True
    if local in _PLACEHOLDER_EMAIL_LOCALS:
        return True
    # a@b.com / x@y.com — a one-or-two-character local part on a
    # one-or-two-character domain label is never a real personal address.
    if len(local) <= 2 and len(domain.split(".")[0]) <= 2:
        return True
    return False


def _home_user_is_placeholder(user: str) -> bool:
    user = user.strip().lower()
    if user in _PLACEHOLDER_HOME_USERS:
        return True
    # <user>, %USERNAME%, ${HOME}, $USER — templated, not a real account name.
    return bool(re.match(r"^[<%${]", user))


def _machine_seg_is_placeholder(seg: str) -> bool:
    """Judge a WHOLE path component (spaces included), never a leading word or
    substring: 'Personal Assistant' / 'my-secrets' are real folders, while
    'personal' / 'fake-thing' (a placeholder TOKEN in a hyphen/underscore/space
    split) are not."""
    t = seg.strip().lower()
    # Prose can trail the path after a space ("C:\Users vs D:\Users"): the
    # structural rules (system dir, extension, template char, <=2 chars) also
    # accept a leading-words prefix; the placeholder-word rules never do.
    words = t.split()
    for k in range(1, len(words)):
        p = " ".join(words[:k])
        if (p in _MACHINE_SYSTEM or _MACHINE_EXT_RE.search(p) or len(p) <= 1
                or any(c in p for c in "$<>{}%&")):
            return True
    if t in _MACHINE_SYSTEM or re.fullmatch(r"python\d*", t):
        return True
    if len(t) <= 2 or t in _MACHINE_EXACT:
        return True
    if any(c in t for c in "$<>{}%&"):
        return True
    if _MACHINE_EXT_RE.search(t):
        return True
    return any(tok in _MACHINE_WORDS for tok in re.split(r"[-_. ]+", t))


def _ends_like_a_string(tail: str) -> bool:
    """True when the text after an escape-led run of prose looks like the end
    of a string literal or the next backslash escape (\\n-, \\n', end of line)
    rather than another path component (\\notes\\x, \\2024)."""
    if not tail or tail[0] in "'\"`)":
        return True
    return (tail[0] == "\\" and len(tail) > 1 and tail[1] in "ntrbfv"
            and (len(tail) == 2 or not tail[2].isalnum()))


def _bot_handle_is_generic(handle: str) -> bool:
    handle = handle.lstrip("@").lower()
    if handle in _GENERIC_BOT_HANDLES:
        return True
    # Any handle whose FIRST segment is a placeholder word — Example_pa_bot,
    # test_x_bot — is a fixture, not a person's bot. (The sanitized fixtures
    # this repo now ships use exactly that shape.)
    first = handle.split("_", 1)[0]
    return first in ("example", "sample", "test", "tests", "demo", "dummy",
                     "fake", "mock", "stub", "placeholder", "your", "my",
                     "foo", "bar", "baz", "some", "any", "the")


def _group_id_is_placeholder(digits: str) -> bool:
    """-1001234567890 is THE canonical fake supergroup ID (77 uses in this
    repo's own fixtures and docs). Flagging obvious dummies would make the
    check permanently red, so sequential / repeated digit runs are exempt.
    A real chat ID is personal data and is best covered by the personal-term
    layer as well — this structural class is a coarse backstop."""
    if len(set(digits)) <= 2:
        return True
    ascending = "01234567890123456789"
    descending = "98765432109876543210"
    return digits in ascending or digits in descending


def _iter_class_hits(text: str, scope: str):
    """Yield (class_name, offset) for every structural class hit in `text`.

    `scope` is "content" or "path" — classes declare which they apply to.
    Never yields the matched substring; callers only ever see an offset.
    """
    for name, rx, class_scope in COMPILED_CLASSES:
        if class_scope not in (scope, "both"):
            continue
        for m in rx.finditer(text):
            groups = m.groupdict()
            if name == "telegram-bot-handle" and _bot_handle_is_generic(groups.get("handle") or ""):
                continue
            if name == "telegram-supergroup-id" and _group_id_is_placeholder(groups.get("gid") or ""):
                continue
            yield name, m.start()

    for m in _EMAIL_RE.finditer(text):
        if not _email_is_placeholder(m.group(0)):
            yield "email-address", m.start()

    for rx in (_WIN_HOME_RE, _NIX_HOME_RE):
        for m in rx.finditer(text):
            if not _home_user_is_placeholder(m.group(1)):
                yield "private-absolute-path", m.start()

    for m in _FINANCIAL_RE.finditer(text):
        yield "financial-institution", m.start()

    if scope == "content":
        for rx in (_DRIVE_ROOT_RE, _MSYS_DRIVE_RE, _VOLUMES_RE):
            for m in rx.finditer(text):
                # The lazy segment ends at its first space; judge the whole path
                # component (Macintosh HD, Personal Assistant, Work Stuff).
                comp = re.match(r"(?:[^/\\'\"`)\],;:(]|\([^)]{0,16}\)){0,64}", text[m.start("seg"):])
                whole = comp.group(0) if comp and comp.group(0).strip() else m.group("seg")
                if _machine_seg_is_placeholder(whole):
                    continue
                if (rx is _DRIVE_ROOT_RE and text[m.start("seg") - 1] == "\\"
                        and _MACHINE_ESCAPE_PROSE_RE.fullmatch(whole.strip())
                        and _ends_like_a_string(text[m.start("seg") + len(whole):][:3])):
                    continue
                yield "machine-path", m.start()
        for m in _SECRET_ASSIGN_RE.finditer(text):
            if not _PLACEHOLDER_SECRET_VALUES.match(m.group(1)):
                yield "secret-assignment", m.start()


_BANK_CACHE: dict = {}


def _bank_for(personal) -> PatternBank:
    """The PatternBank for a personal list, built once per list object (the
    list is kept alive by the cache so its id cannot be reused). A PatternBank
    passes through, so scan_repo can build one and hand it down."""
    if isinstance(personal, PatternBank):
        return personal
    snap = tuple(personal)
    hit = _BANK_CACHE.get(id(personal))
    if hit is not None and hit[0] is personal and hit[1] == snap:
        return hit[2]
    bank = PatternBank(personal)
    if len(_BANK_CACHE) >= 8:
        _BANK_CACHE.clear()
    # snapshot compared by element equality: an in-place edit (replace, append,
    # reorder) invalidates the entry (compiled patterns are cached per source
    # string+flags, so equal patterns compare equal)
    _BANK_CACHE[id(personal)] = (personal, snap, bank)
    return bank


def scan_path(path: str, personal: list[re.Pattern[str]]) -> list[Finding]:
    """Scan a repository PATH itself. Leak class 3 (2026-07-21) was a filename:
    the file's contents were entirely generic and every content layer passed."""
    findings: list[Finding] = []
    seen: set[str] = set()
    for name, _offset in _iter_class_hits(path, "path"):
        if name in seen:
            continue
        seen.add(name)
        findings.append(Finding("path", path, None, name))
    for i in _bank_for(personal).hits([path]):
        findings.append(Finding("path", path, None, f"personal-term#{i}"))
    return findings


def _suppressed_lines(lines: list[str]) -> set[int]:
    """0-based indices of lines exempted by the ignore sentinels."""
    suppressed: set[int] = set()
    in_block = False
    for i, line in enumerate(lines):
        if IGNORE_START in line:
            in_block = True
            suppressed.add(i)
            continue
        if IGNORE_END in line:
            in_block = False
            suppressed.add(i)
            continue
        if in_block or IGNORE_LINE in line:
            suppressed.add(i)
    return suppressed


def scan_content(path: str, text: str, personal: list[re.Pattern[str]]) -> list[Finding]:
    """Scan file CONTENTS line by line. Line-by-line (rather than whole-file
    with offset arithmetic) so suppression sentinels are cheap and exact."""
    findings: list[Finding] = []
    bank = _bank_for(personal)
    lines = text.splitlines()
    suppressed = _suppressed_lines(lines)
    for idx, line in enumerate(lines):
        if idx in suppressed:
            continue
        seen: set[str] = set()
        for name, _offset in _iter_class_hits(line, "content"):
            if name in seen:
                continue
            seen.add(name)
            findings.append(Finding("content", path, idx + 1, name))
        for i in bank.hits([line]):
            findings.append(Finding("content", path, idx + 1, f"personal-term#{i}"))
    return findings


# --------------------------------------------------------------------------
# File enumeration
# --------------------------------------------------------------------------

def _git(args: list[str], timeout: int = 60) -> subprocess.CompletedProcess:
    # encoding/errors are load-bearing on EVERY subprocess call site: without
    # them Windows decodes with cp1252 and a single emoji variation-selector
    # byte raises, which (in the pre-push guard, 2026-07-12) silently emptied
    # the scan input and vetted nothing. Same class of bug, same fix.
    return subprocess.run(
        args, capture_output=True, text=True,
        encoding="utf-8", errors="replace", timeout=timeout,
    )


def git_tracked_paths(root: str, git_dir: str | None) -> list[str]:
    """Tracked paths via git. Returns [] when git can't answer."""
    args = ["git"]
    if git_dir:
        args += ["--git-dir", os.path.abspath(git_dir), "--work-tree", root]
    else:
        args += ["-C", root]
    args.append("ls-files")
    try:
        result = _git(args)
    except (OSError, subprocess.SubprocessError):
        return []
    if result.returncode != 0:
        return []
    return [p.strip() for p in result.stdout.splitlines() if p.strip()]


def walk_paths(root: str) -> list[str]:
    """Filesystem fallback when git is unavailable (also used by tests)."""
    out: list[str] = []
    for dirpath, dirnames, filenames in os.walk(root):
        dirnames[:] = [d for d in dirnames if d not in SKIP_DIR_NAMES]
        for fn in filenames:
            full = os.path.join(dirpath, fn)
            rel = os.path.relpath(full, root).replace(os.sep, "/")
            out.append(rel)
    return sorted(out)


def history_paths(root: str, git_dir: str | None) -> list[str]:
    """Every path that ever appeared in history on any ref.

    Cheap (paths only, no blob contents) and it closes the exact hole that let
    a bank-naming FILENAME survive: renaming the file fixes HEAD but leaves the
    name in history forever. Requires a full clone (fetch-depth: 0 in CI)."""
    args = ["git"]
    if git_dir:
        args += ["--git-dir", os.path.abspath(git_dir), "--work-tree", root]
    else:
        args += ["-C", root]
    args += ["log", "--all", "--pretty=format:", "--name-only"]
    try:
        result = _git(args, timeout=180)
    except (OSError, subprocess.SubprocessError):
        return []
    if result.returncode != 0:
        return []
    seen: set[str] = set()
    for line in result.stdout.splitlines():
        line = line.strip()
        if line:
            seen.add(line)
    return sorted(seen)


def read_text(root: str, rel_path: str) -> str | None:
    """File contents, or None when unreadable / binary / oversized."""
    if rel_path.lower().endswith(SKIP_EXTENSIONS):
        return None
    full = os.path.join(root, rel_path.replace("/", os.sep))
    try:
        if os.path.getsize(full) > MAX_FILE_BYTES:
            return None
        with open(full, encoding="utf-8", errors="strict") as f:
            return f.read()
    except (OSError, UnicodeDecodeError):
        return None


# --------------------------------------------------------------------------
# Driver
# --------------------------------------------------------------------------

def scan_repo(root: str, paths: list[str], personal: list[re.Pattern[str]],
              hist_paths: list[str] | None = None) -> tuple[list[Finding], int]:
    """Scan `paths` (contents + path strings) plus optional history paths.
    Returns (findings, files_whose_contents_were_read)."""
    findings: list[Finding] = []
    content_scanned = 0
    personal = _bank_for(personal)
    for rel in paths:
        findings.extend(scan_path(rel, personal))
        text = read_text(root, rel)
        if text is None:
            continue
        content_scanned += 1
        findings.extend(scan_content(rel, text, personal))
    if hist_paths:
        live = set(paths)
        for rel in hist_paths:
            if rel in live:
                continue  # already covered by the HEAD pass
            for f in scan_path(rel, personal):
                findings.append(Finding("history-path", f.path, None, f.pattern_class))
    return findings, content_scanned


def render_report(findings: list[Finding], files: int, content_scanned: int,
                  personal_count: int, personal_source: str,
                  history_count: int) -> str:
    """Build the report. Contains file, line and pattern CLASS only — never a
    matched value, never a personal pattern. CI logs on a public repo are
    public; printing the hit would leak the very thing it caught."""
    lines: list[str] = []
    lines.append(
        f"PII CI scan: {files} tracked path(s), {content_scanned} file(s) read"
        + (f", {history_count} historical path(s)" if history_count else "")
    )
    lines.append(
        f"  layers: structural={len(class_names())} classes ON; "
        + (f"personal-terms={personal_count} pattern(s) via {personal_source}"
           if personal_count else
           "personal-terms OFF (no PA_PII_TRIPWIRES) — structural classes only, "
           "this run cannot catch person-specific identifiers")
    )
    if not findings:
        lines.append("OK: no findings.")
        return "\n".join(lines)

    by_class: dict[str, int] = {}
    for f in findings:
        by_class[f.pattern_class] = by_class.get(f.pattern_class, 0) + 1
    lines.append(f"FAIL: {len(findings)} finding(s) across {len(by_class)} class(es).")
    lines.append("  (locations and pattern classes only — the matched text is "
                 "deliberately not printed, CI logs are public)")
    for f in findings:
        lines.append(f.format())
    lines.append("  summary: " + ", ".join(
        f"{name}={count}" for name, count in sorted(by_class.items())))
    return "\n".join(lines)


def build_parser() -> argparse.ArgumentParser:
    p = argparse.ArgumentParser(
        prog="pii_ci_scan.py",
        description="Scan a repository's tracked file contents AND paths for "
                    "structural secrets and (optionally) personal tripwires. "
                    "Reports locations and pattern classes only.",
    )
    p.add_argument("--root", default=".", help="Working tree to scan (default: cwd)")
    p.add_argument("--git-dir", default=None,
                   help="Scan the repo at this git dir (e.g. .git). "
                        "Default: the git repo containing --root.")
    p.add_argument("--no-git", action="store_true",
                   help="Ignore git; walk the filesystem under --root instead.")
    p.add_argument("--history-paths", action="store_true",
                   help="Also scan every path that ever existed in history "
                        "(needs a full clone: fetch-depth 0).")
    p.add_argument("--tripwire-file", default=None,
                   help="Local file of personal regexes (one per line). Used "
                        "only when PA_PII_TRIPWIRES is unset. Its contents are "
                        "never printed.")
    p.add_argument("--list-classes", action="store_true",
                   help="Print the structural class names and exit.")
    return p


def main(argv: list[str] | None = None) -> int:
    args = build_parser().parse_args(argv)

    if args.list_classes:
        for name in class_names():
            print(name)
        return 0

    root = os.path.abspath(args.root)
    if not os.path.isdir(root):
        print(f"PII CI scan: --root '{args.root}' is not a directory", file=sys.stderr)
        return 2

    if args.no_git:
        if args.history_paths:
            print("⚠  PII CI scan: --history-paths needs git; ignored under "
                  "--no-git (history was NOT scanned)", file=sys.stderr)
        paths = walk_paths(root)
        hist: list[str] = []
    else:
        paths = git_tracked_paths(root, args.git_dir)
        if not paths:
            print("PII CI scan: git listed no tracked files — falling back to "
                  "a filesystem walk", file=sys.stderr)
            paths = walk_paths(root)
        hist = history_paths(root, args.git_dir) if args.history_paths else []

    if not paths:
        print("PII CI scan: nothing to scan (no files found)", file=sys.stderr)
        return 2

    personal, source = load_personal_terms(
        os.environ.get("PA_PII_TRIPWIRES"), args.tripwire_file)
    if not personal and source == "off":
        print("⚠  PII CI scan: personal-term layer is OFF — this run checks "
              "structural classes only. It is NOT equivalent to the local "
              "pre-push guard.", file=sys.stderr)

    findings, content_scanned = scan_repo(root, paths, personal, hist)
    print(render_report(findings, len(paths), content_scanned,
                        len(personal), source, len(hist)))
    return 1 if findings else 0


if __name__ == "__main__":
    sys.exit(main())
