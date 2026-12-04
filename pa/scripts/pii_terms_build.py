#!/usr/bin/env python3
"""Build the personal PII tripwire list from the operator's own data sources.

The list (default <PA_HOME>/pii-tripwires.txt) is consumed by
pii_ci_scan.py --tripwire-file. It holds one regex per term and must never be
committed, printed or quoted: this tool prints one counts-only line to stdout
and names a source path and line number (never a value) in errors.

Usage:
  python3 pa/scripts/pii_terms_build.py --out <file> \
      --source <kind>:<path|auto> [--source ...] \
      [--exclude-file <file>] [--min-len 4] [--dry-run]

Source kinds: kb-people, kv, json, ssh-config, tailscale, lines.
Generated terms live between the BEGIN/END markers; every run replaces that
block and leaves all other lines byte-identical. Python 3.9-compatible,
stdlib only.
"""
import argparse
import importlib.util
import json
import os
import re
import sys
import tempfile

BEGIN = "# BEGIN pii_terms_build (generated; edits inside are overwritten)"
END = "# END pii_terms_build"

KINDS = ("kb-people", "kv", "json", "ssh-config", "tailscale", "lines")

_KEY_WORDS = ("name", "display_name", "member", "family", "host", "hostname",
              "device", "ssid", "account", "user", "email", "org", "company",
              "client")
_KEY_RE = re.compile(r"(?:^|[_\-.])(?:%s)$" % "|".join(
    re.escape(w) for w in sorted(_KEY_WORDS, key=len, reverse=True)))

# Keys and sections that name software (tools, workers, models, providers,
# skills, ...). Their values are public product names, not private data, so
# they are never a term source: a key containing one of these words is skipped,
# and a bare `name` under a section named after one is skipped.
_TOOL_WORDS = frozenset(("worker", "model", "provider", "skill", "tool", "agent",
                         "cli", "engine", "runtime", "lane", "plugin", "backend"))


def _is_tool_word(seg):
    s = seg.lower()
    return s in _TOOL_WORDS or (s.endswith("s") and s[:-1] in _TOOL_WORDS)


def _tool_key(key):
    return any(_is_tool_word(s) for s in re.split(r"[_\-.]", str(key).strip().lower()) if s)


def _skip_key(key, ancestors):
    if _tool_key(key):
        return True
    return str(key).strip().lower() == "name" and any(_tool_key(a) for a in ancestors)


STOPLIST = frozenset("""
true false none null nil yes no on off home work default main local localhost
admin root windows mac macos linux darwin user users name host hostname device
account email org company client member family test example sample demo
personal public private guest system service server node unknown todo tbd
people contacts contact friends colleagues team notes vendors clients partners
others misc index overview summary general
""".split())

_DATE_RE = re.compile(r"^(?:\d{4}[-./]\d{1,2}[-./]\d{1,2}|\d{1,2}[-./]\d{1,2}[-./]\d{2,4})$")

_EMAIL_RE = re.compile(r"[A-Za-z0-9._%+\-]+@[A-Za-z0-9.\-]+\.[A-Za-z]{2,}")
_PHONE_RE = re.compile(r"(?<![\w])\+?\d[\d\s().\-]{5,}\d(?![\w])")
_BOLD_RE = re.compile(r"\*\*(.+?)\*\*")
_LINK_RE = re.compile(r"\[([^\]]*)\]\([^)]*\)")


class SourceError(Exception):
    pass


def _key_matches(key):
    return bool(_KEY_RE.search(str(key).strip().lower()))


def _read_lines(path):
    try:
        with open(path, encoding="utf-8", errors="replace") as f:
            return f.read().splitlines()
    except OSError as e:
        raise SourceError("%s: unreadable (%s)" % (path, e.__class__.__name__))


def _clean(value):
    v = _LINK_RE.sub(r"\1", value)
    v = v.replace("**", "").replace("__", "").replace("`", "")
    return v.strip().strip("*_").strip()


# --- source readers: each returns a list of candidate terms ---------------

def read_lines_kind(path):
    out = []
    for raw in _read_lines(path):
        t = raw.strip()
        if t and not t.startswith("#"):
            out.append(t)
    return out


def read_kv(path):
    out = []
    stack = []  # (indent, key) of enclosing section headers
    for raw in _read_lines(path):
        line = raw.strip()
        if not line or line.startswith("#"):
            continue
        indent = len(raw) - len(raw.lstrip())
        if line.startswith("- "):
            line = line[2:].lstrip()
            indent = len(raw) - len(line)
        m = re.match(r"^([A-Za-z0-9_.\-]+)\s*[:=]\s*(.*)$", line)
        if not m:
            continue
        key, val = m.group(1), m.group(2).strip()
        while stack and stack[-1][0] >= indent:
            stack.pop()
        if not val or val.startswith("#"):
            stack.append((indent, key))
        if not _key_matches(key) or _skip_key(key, [k for _, k in stack]):
            continue
        if val[:1] in ("'", '"'):
            q = val[0]
            end = val.find(q, 1)
            val = val[1:end] if end > 0 else val[1:]
        else:
            val = re.split(r"\s+#", val, 1)[0].strip()
        if val and val[0] not in "[{|>&*!" and val.lower() not in ("true", "false", "null", "~"):
            out.append(val)
    return out


def _walk_json(node, out, key_hit=False, ancestors=()):
    if isinstance(node, dict):
        for k, v in node.items():
            _walk_json(v, out, _key_matches(k) and not _skip_key(k, ancestors),
                       tuple(ancestors) + (k,))
    elif isinstance(node, list):
        for v in node:
            _walk_json(v, out, key_hit, ancestors)
    elif isinstance(node, str) and key_hit:
        out.append(node.strip())


def _load_json(path):
    try:
        with open(path, encoding="utf-8", errors="replace") as f:
            return json.load(f)
    except OSError as e:
        raise SourceError("%s: unreadable (%s)" % (path, e.__class__.__name__))
    except ValueError as e:
        raise SourceError("%s: line %s: invalid json" % (path, getattr(e, "lineno", "?")))


def read_json(path):
    out = []
    _walk_json(_load_json(path), out)
    return out


def read_ssh_config(path):
    out = []
    for raw in _read_lines(path):
        line = raw.strip()
        if not line or line.startswith("#"):
            continue
        m = re.match(r"^(Host|HostName)\s*[=\s]\s*(.+)$", line, re.IGNORECASE)
        if not m:
            continue
        for tok in m.group(2).split("#")[0].split():
            tok = tok.strip("'\"")
            if tok and not any(c in tok for c in "*?!"):
                out.append(tok)
    return out


def read_tailscale(path):
    out = []

    def walk(node):
        if isinstance(node, dict):
            hn = node.get("HostName")
            if isinstance(hn, str):
                out.append(hn)
            dn = node.get("DNSName")
            if isinstance(dn, str):
                out.extend(p for p in dn.strip(".").split(".") if p)
            for v in node.values():
                walk(v)
        elif isinstance(node, list):
            for v in node:
                walk(v)

    walk(_load_json(path))
    return out


def read_kb_people(path):
    out = []
    lines = _read_lines(path)
    for i, raw in enumerate(lines):
        line = raw.strip()
        if not line:
            continue
        m = re.match(r"^#{1,6}\s+(.*)$", line)
        if m:
            out.append(_clean(m.group(1)))
        for b in _BOLD_RE.findall(line):
            out.append(_clean(b))
        if line.startswith("|"):
            cells = [c.strip() for c in line.strip("|").split("|")]
            if cells and re.match(r"^:?-{2,}:?$", cells[0]):
                continue
            nxt = lines[i + 1].strip() if i + 1 < len(lines) else ""
            if nxt.startswith("|") and re.match(r"^\|\s*:?-{2,}", nxt):
                continue  # header row
            if cells and cells[0]:
                out.append(_clean(cells[0]))
        out.extend(_EMAIL_RE.findall(line))
        for p in _PHONE_RE.findall(line):
            if len(re.sub(r"\D", "", p)) >= 7 and not _DATE_RE.match(p.strip()):
                out.append(p.strip())
    return out


def scanner_dictionary():
    """Lowercased entries of the scanner's published institution dictionary
    (pii_ci_scan._FINANCIAL_INSTITUTIONS). They are public by design, so a
    term equal to one is dropped when it came only from KB headings (never when
    a person/account/device source also names it); missing scanner -> empty set."""
    here = os.path.dirname(os.path.abspath(__file__))
    path = os.path.join(here, "pii_ci_scan.py")
    try:
        spec = importlib.util.spec_from_file_location("pii_ci_scan_for_terms", path)
        mod = importlib.util.module_from_spec(spec)
        spec.loader.exec_module(mod)
        return {re.sub(r"\\(.)", r"\1", w).lower() for w in mod._FINANCIAL_INSTITUTIONS}
    except Exception:
        return set()


def _load_notes_roots():
    here = os.path.dirname(os.path.abspath(__file__))
    guard = os.path.join(here, "hooks", "tenant-read-guard.py")
    spec = importlib.util.spec_from_file_location("tenant_read_guard_for_terms", guard)
    mod = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(mod)
    return [str(p) for p in mod._notes_roots()]


def resolve_kb_people(arg):
    if arg != "auto":
        return [arg]
    paths = []
    for root in _load_notes_roots():
        p = os.path.join(root, "Ecosystem KB", "People & Contacts.md")
        if os.path.isfile(p):
            paths.append(p)
    return paths


READERS = {
    "kv": read_kv, "json": read_json, "ssh-config": read_ssh_config,
    "tailscale": read_tailscale, "lines": read_lines_kind,
    "kb-people": read_kb_people,
}


def default_path(kind):
    if kind == "ssh-config":
        return os.path.join(os.path.expanduser("~"), ".ssh", "config")
    return None


# --- output file ------------------------------------------------------------

def split_block(text):
    """Return (before, after, old_block_lines); block absent -> (text, '', [])."""
    b = text.find(BEGIN)
    if b < 0:
        return text, "", []
    e = text.find(END, b)
    if e < 0:
        raise SourceError("output file has a BEGIN marker without END")
    e_end = text.find("\n", e)
    e_end = len(text) if e_end < 0 else e_end + 1
    inner = text[b + len(BEGIN):e].strip("\r\n")
    old = [ln for ln in inner.splitlines() if ln.strip()]
    return text[:b], text[e_end:], old


def term_regex(term):
    return r"(?<![A-Za-z0-9])" + re.escape(term) + r"(?![A-Za-z0-9])"


def outside_patterns(outside_text):
    pats = []
    for ln in outside_text.splitlines():
        ln = ln.strip()
        if not ln or ln.startswith("#"):
            continue
        try:
            pats.append(re.compile(ln, re.IGNORECASE))
        except re.error:
            continue
    return pats


def atomic_write(path, data):
    d = os.path.dirname(os.path.abspath(path)) or "."
    os.makedirs(d, exist_ok=True)
    fd, tmp = tempfile.mkstemp(prefix=".pii-terms-", dir=d)
    try:
        with os.fdopen(fd, "w", encoding="utf-8", newline="") as f:
            f.write(data)
        if os.name == "posix":
            os.chmod(tmp, 0o600)
        os.replace(tmp, path)
    except BaseException:
        try:
            os.unlink(tmp)
        except OSError:
            pass
        raise


def main(argv=None):
    ap = argparse.ArgumentParser(description=__doc__.split("\n")[0])
    ap.add_argument("--out", required=True)
    ap.add_argument("--source", action="append", default=[], required=True)
    ap.add_argument("--exclude-file", default=None)
    ap.add_argument("--min-len", type=int, default=4)
    ap.add_argument("--dry-run", action="store_true")
    args = ap.parse_args(argv)

    candidates = []
    from_people_sources = set()  # lowercased terms read by any non-KB source
    sources = 0
    try:
        for spec in args.source:
            kind, _, arg = spec.partition(":")
            if kind not in KINDS:
                raise SourceError("unknown source kind %r" % kind)
            if kind == "kb-people":
                paths = resolve_kb_people(arg or "auto")
            elif arg == "auto":
                dp = default_path(kind)
                paths = [dp] if dp else []
            else:
                paths = [arg]
            paths = [p for p in paths if p and os.path.isfile(p)]
            if not paths:
                sys.stderr.write("skip %s missing\n" % kind)
                continue
            for p in paths:
                got = READERS[kind](p)
                candidates.extend(got)
                if kind != "kb-people":
                    from_people_sources.update(
                        re.sub(r"\s+", " ", c).strip().lower() for c in got)
                sources += 1

        excluded_set = set()
        if args.exclude_file and os.path.isfile(args.exclude_file):
            for ln in _read_lines(args.exclude_file):
                ln = ln.strip()
                if ln and not ln.startswith("#"):
                    excluded_set.add(ln.lower())

        out_path = args.out
        old_text = ""
        if os.path.isfile(out_path):
            with open(out_path, encoding="utf-8", errors="replace", newline="") as f:
                old_text = f.read()
        before, after, old_block = split_block(old_text)
        outside = outside_patterns(before + after)
    except SourceError as e:
        sys.stderr.write("error: %s\n" % e)
        return 2

    uniq = {}
    for c in candidates:
        t = re.sub(r"\s+", " ", c).strip()
        if t and t.lower() not in uniq:
            uniq[t.lower()] = t
    public_dict = scanner_dictionary()
    short = common = excl = 0
    kept = []
    for low, t in uniq.items():
        if len(t) < args.min_len or (t.isdigit() and len(t) < 7):
            short += 1
        elif low in STOPLIST or (
                (low in public_dict or _DATE_RE.match(t))
                and low not in from_people_sources):
            # public-dictionary and date-shaped terms are dropped only when they
            # come from KB headings; a person/account/device source keeps them
            common += 1
        elif low in excluded_set:
            excl += 1
        else:
            kept.append(t)
    kept.sort(key=lambda s: s.lower())

    old_set = set(old_block)
    block_lines = []
    new = 0
    for t in kept:
        if any(p.search(t) for p in outside):
            continue
        rx = term_regex(t)
        block_lines.append(rx)
        if rx not in old_set:
            new += 1

    block_text = BEGIN + "\n" + "".join(l + "\n" for l in block_lines) + END + "\n"
    if old_text and BEGIN in old_text:
        new_text = before + block_text + after
    else:
        sep = "" if (not before or before.endswith("\n")) else "\n"
        new_text = before + sep + block_text

    if not args.dry_run:
        pre = out_path + ".pre-split"
        if os.path.isfile(out_path) and not os.path.exists(pre):
            atomic_write(pre, old_text)
        if new_text != old_text:
            atomic_write(out_path, new_text)
    print("terms: sources=%d candidates=%d kept=%d new=%d excluded=%d short=%d common=%d block=%d"
          % (sources, len(uniq), len(kept), new, excl, short, common, len(block_lines)))
    return 0


if __name__ == "__main__":
    sys.exit(main())
