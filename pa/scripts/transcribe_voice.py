"""Transcription bridge script for Telegram voice notes.

Resolves which transcription engine to use (cloud REST API, local Phonon-2, or
local Whisper) and prints exactly one JSON envelope to stdout. This is the ONLY
place engine resolution happens -- the bot passes config-derived preferences down
as flags and never decides the engine itself.

Why the cloud path does not import the `transcription` package: that package's
pyproject.toml declares faster-whisper, yt-dlp and google-genai as
UNCONDITIONAL dependencies, so importing it at all -- even just to reach a
30-line REST helper -- drags a multi-hundred-MB local-inference stack onto a
machine that only wants to call a hosted cloud ASR API. The Groq/OpenAI/
Deepgram callers below are therefore a small, deliberate duplication of a
plain multipart POST, not a reimplementation of any STT logic. Only the local
engine path lazily imports `transcription`, because it needs the heavy stack
regardless of how it is packaged. Do not "simplify" this by importing the
package unconditionally.
"""
import argparse
import json
import logging
import os
import shutil
from pathlib import Path
import subprocess
import sys
import tempfile
import threading
import time

logging.basicConfig(stream=sys.stderr, level=logging.WARNING)
_LOGGER = logging.getLogger("transcribe_voice")

CLOUD_PROVIDERS = ("groq", "openai", "deepgram")
# Local engines, in preference order for a caller that asks for "local" without
# naming one. Phonon-2 leads: on this deployment's own laptop (2026-09-30, busy
# machine, one real 28 s voice note) it took 233 s against 382 s for local
# Whisper and matched the cloud transcript more closely (2 word differences of
# 84 against 5), and it is the smaller install; local Whisper stays behind it as
# the fallback. Model load dominates both. `--engine whisper_local` still
# forces Whisper alone.
LOCAL_ENGINES = ("phonon_local", "whisper_local")
ERROR_CODES = ("no-engine", "cloud-auth", "ffmpeg-missing", "oversize", "missing-file", "other")

# Priority order used by select_reported_error when several attempts in one
# plan fail with different classifications -- lowest index wins, ties break
# to the earliest attempt. "no-engine" ranks below the other specific codes
# because it is a rewrite of ImportError (see the attempt loop below) and a
# real cloud failure (bad key, oversize file, ...) is always more actionable
# to report than "nothing is installed".
_ERROR_CODE_PRIORITY = ("cloud-auth", "oversize", "ffmpeg-missing", "missing-file", "no-engine", "other")

# Guards against Whisper hallucination loops (silence/noise repeating a short
# phrase indefinitely), NOT a duration-derived cap -- a full 30-minute note at
# normal speech is ~27,000 chars, well under this. Do not tie this back to
# PA_VOICE_MAX_DURATION_S. See plan D11.
DEFAULT_MAX_CHARS = 40000

# Cloud ladder policy (operator ruling 2026-10-27, supersedes the 2026-09-13
# same-provider retry ladder): up to CLOUD_ATTEMPTS_PER_PROVIDER passes over the
# live cloud providers; each pass tries each live provider ONCE and a failure
# advances to the NEXT provider immediately — the next pass is the retry, never
# a same-provider retry inside one provider's attempt. A provider that fails
# deterministically (auth 4xx, oversize, missing file) or is skipped for a
# missing key is dead for the whole call and is never re-attempted on a later
# pass. This ladder says nothing about the worker-fleet cooldown book —
# transcription does not ride the worker fleet.
CLOUD_ATTEMPTS_PER_PROVIDER = 5
MiB = 1024 * 1024
GiB = 1024 * 1024 * 1024
_MAX_UPLOAD_BYTES = {"groq": 25 * MiB, "openai": 25 * MiB, "deepgram": 2 * GiB}

# Shared across every cloud attempt within a single transcribe_to_envelope
# call (not per-provider) -- a request that fails over groq -> openai ->
# deepgram must not be able to cost 3x this budget against the bot's own
# client-side timeout.
#
# Resized for the 2026-10-27 pass policy: 90 s could not fund 15 provider
# attempts, and one provider's old retry ladder (~170 s) used to starve
# deepgram to a 0 ms 'timeout'. 180 s funds pass 1 at ~60 s/attempt and every
# later attempt at a strictly positive fair share of whatever remains. The cap
# (450 s) keeps the whole cloud tier inside the bot's spawn timeout
# (PA_VOICE_TRANSCRIBE_TIMEOUT_MS default 600 s) with margin.
CLOUD_TOTAL_BUDGET_S = 180.0
CLOUD_HTTP_TIMEOUT_S = 45.0

# 2026-09-13 (vi-ed1d56beebe1): voice-inbox recordings are no longer
# force-stopped at 2 minutes, so a legitimate note can now be ~25 MiB /
# ~27 min of audio. A fixed flat budget would kill a long-but-healthy
# transcription as 'budget exhausted'. Both the shared budget and the
# per-request HTTP timeout scale with a conservative size-derived
# duration estimate: flat at today's values up to
# CLOUD_SCALE_MIN_DURATION_S of audio (old behavior, byte-for-byte), then
# linear with the overage, capped.
CLOUD_SCALE_MIN_DURATION_S = 300.0
CLOUD_BUDGET_S_PER_AUDIO_S = 1.0
CLOUD_HTTP_TIMEOUT_S_PER_AUDIO_S = 0.5
CLOUD_TOTAL_BUDGET_CAP_S = 450.0
CLOUD_HTTP_TIMEOUT_CAP_S = 300.0

# Per-attempt ceiling: no single provider attempt may exceed this share of the
# remaining budget. Default 90 s, configurable via PA_TRANSCRIBE_PROVIDER_MAX_S.
# The slice handed to one attempt is min(this cap, remaining_budget * PASSES /
# remaining_attempts) — a fair share that stays strictly positive while budget
# lasts, so a provider can never starve a later one (the 0 ms 'timeout' the
# old shared deadline produced).
PA_TRANSCRIBE_PROVIDER_MAX_S = float(os.getenv("PA_TRANSCRIBE_PROVIDER_MAX_S", "90"))

# Below this many seconds there is no useful HTTP attempt left: the provider
# is recorded as skipped_budget and never re-passed. Chosen well under any
# real request time (~1 s of pure overhead would still leave a few seconds).
CLOUD_MIN_ATTEMPT_SLICE_S = 3.0

# Per-provider attempt sidecar (evidence): one JSON line per cloud attempt is
# appended to <audio_dir>/transcribe-attempts.jsonl (same dir as the audio
# file). The TS drain tails this file on timeout/unparseable output to name
# the stalled provider. Fail-open: sidecar errors never fail transcription.
# stdout stays exactly one JSON envelope line.
SIDECAR_FILENAME = "transcribe-attempts.jsonl"
# Duration estimate assumes at least this bitrate. Real notes are browser-
# default opus/AAC (bitrate UNPINNED again 2026-09-13, vi-9c17b02e9171:
# ~120 kbps measured; the 32 kbps pin was rejected as quality loss), so
# size*8/24000 OVER-estimates duration -- the safe direction for a budget
# (too much budget costs a slow failure; too little kills a healthy one).
_EST_BITRATE_BPS = 24000.0

GROQ_MODEL = "whisper-large-v3-turbo"
OPENAI_MODEL = "whisper-1"
DEEPGRAM_MODEL = "nova-2"

# Deepgram keyword vocabulary (2026-11-24): the canonical-name corpus boosts the
# FALLBACK engine's recognition of the operator's proper nouns (groq handles them
# well; deepgram nova-2 garbles them — "Qorvandia" -> "Qorvila" etc.). Fail-open:
# any read/parse problem yields an empty list and transcription proceeds exactly
# as before. Verified live: repeated keywords= params accepted (HTTP 200).
DEEPGRAM_KEYWORDS_MAX = 50
_DEEPGRAM_KEYWORDS_ENV_OFF = ("off", "0", "false")
_NAME_CORPUS_PATH = Path(__file__).resolve().parents[1] / "data" / "name_corpus.json"
_deepgram_keywords_cache = None


def load_deepgram_keywords(env=None):
    """Canonical names for the deepgram keywords param, or [] (fail-open).

    Reads <repo>/pa/data/name_corpus.json (Path(__file__).resolve().parents[1]
    is the pa/ dir), takes names[:DEEPGRAM_KEYWORDS_MAX], module-level cached.
    Env kill switch PA_TRANSCRIBE_DEEPGRAM_KEYWORDS in off/0/false -> [].
    Never raises."""
    source = env or os.environ
    if (source.get("PA_TRANSCRIBE_DEEPGRAM_KEYWORDS") or "").strip().lower() in _DEEPGRAM_KEYWORDS_ENV_OFF:
        return []
    global _deepgram_keywords_cache
    if _deepgram_keywords_cache is not None:
        return list(_deepgram_keywords_cache)
    try:
        data = json.loads(_NAME_CORPUS_PATH.read_text(encoding="utf-8"))
        names = data["names"]
        if data.get("v") != 1 or not isinstance(names, list):
            return []
        if not all(isinstance(n, str) and n for n in names):
            return []
    except Exception:
        return []
    keywords = list(names[:DEEPGRAM_KEYWORDS_MAX])
    _deepgram_keywords_cache = list(keywords)
    return keywords

# provider -> (endpoint, primary model) for the OpenAI-compatible Whisper APIs.
_WHISPER_API = {
    "groq": ("https://api.groq.com/openai/v1/audio/transcriptions", GROQ_MODEL),
    "openai": ("https://api.openai.com/v1/audio/transcriptions", OPENAI_MODEL),
}

# Short-clip wrong-language guard (2026-10-13; voice-inbox vi-904ed3116703,
# vi-a49aef2bccfd). On 1-2 s clips Whisper's language detection is unreliable:
# English notes came back as Greek and Icelandic. The voice-inbox caller now
# passes language=en, but whisper-large-v3-turbo still returned "Þa er gott nú."
# for "Where are we now?" with language=en, and only the full whisper-large-v3
# model got it right. So an English-targeted short clip whose transcript still
# looks non-English is re-run once on the full model, and the more-English
# transcript wins. The full model is NOT the primary: on the same 12-clip sweep
# it regressed clean turbo transcripts ("Yes, yes, yes, yes." -> "cc").
# An initial prompt listing names was tried and rejected: it leaked the names
# into unrelated short clips ("Yes, yes, yes, yes." -> "Si, si Dovena.").
# openai has no entry: whisper-1 is its only verbose_json Whisper model.
_NON_ENGLISH_RETRY_MODEL = {"groq": "whisper-large-v3"}
SHORT_CLIP_MAX_S = 15.0
NON_ENGLISH_LETTER_RATIO = 0.15

_KEY_ENV_VAR = {
    "groq": "GROQ_API_KEY",
    "openai": "OPENAI_API_KEY",
    "deepgram": "DEEPGRAM_API_KEY",
}

_EXT_MIME = {
    ".oga": "audio/ogg",
    ".ogg": "audio/ogg",
    ".opus": "audio/ogg",
    ".mp3": "audio/mpeg",
    ".m4a": "audio/mp4",
    ".mp4": "audio/mp4",
    ".wav": "audio/wav",
    ".webm": "audio/webm",
    ".flac": "audio/flac",
    ".aac": "audio/aac",
    ".amr": "audio/amr",
}

# OpenAI's and Groq's documented accepted-extension lists do not include
# .oga/.opus -- this only ever changes the TRANSMITTED filename, never touches
# the file on disk. Both providers reject .oga but accept .ogg (Groq: 400
# "file must be one of the following types"; OpenAI: undocumented but similar).
_CLOUD_EXT_ALIAS = {".oga": ".ogg", ".opus": ".ogg"}

NO_ENGINE_HELP = """No transcription engine is available yet.

FASTEST FIX (about a minute, no install): get a free API key at
https://console.groq.com/keys, add this line to ~/.pa/secrets.env

    GROQ_API_KEY=<your key>

and restart the voice-inbox service (pa svc restart voice-inbox). Voice notes then transcribe in the cloud in
a few seconds. OPENAI_API_KEY and DEEPGRAM_API_KEY work the same way.

FULLY OFFLINE INSTEAD (nothing leaves your machine): Phonon-2 is the small,
accurate option -- pip install fermion-research "transformers>=5.9", fetch the
model once (164 MB: fermion transcribe --download-only unused.wav), then set
`transcription: {engine_preference: local}` in ~/.pa/config.yaml. English only;
expect a few minutes per voice note on a laptop CPU, most of it loading the
model. The heavier local Whisper (pip install -e <path to your transcription
checkout>, about a gigabyte of dependencies) is the fallback behind it.

Details: docs/CONFIGURATION.md (post-WP-12: the bot guide was retired) "Voice messages (speech to text)".
Stuck: docs/TROUBLESHOOTING.md "No transcription engine is set up yet"."""

PHONON_HELP = """Phonon-2 is selected but is not ready on this machine.

Install it (no GPU needed):

    pip install fermion-research "transformers>=5.9"

then fetch the model once (164 MB):

    fermion transcribe --download-only unused.wav

and retry. Phonon-2 is English-only and runs on CPU; expect a few minutes
per voice note on a laptop CPU, most of it loading the model.

Details: docs/CONFIGURATION.md (post-WP-12: the bot guide was retired) "Voice messages (speech to text)".
Stuck: docs/TROUBLESHOOTING.md "Phonon-2 is not set up"."""


class EngineUnavailable(RuntimeError):
    """Raised when NO engine can run. Carries error_code == 'no-engine'."""


class CloudAuthError(RuntimeError):
    """Raised when a cloud provider rejects the API key (401/403)."""


class OversizeError(RuntimeError):
    """Raised when a file exceeds a provider's upload ceiling."""


class CloudHTTPError(RuntimeError):
    """Raised by the default (non-injected) post_fn on a non-2xx HTTP response."""

    def __init__(self, status_code, message=""):
        self.status_code = status_code
        super().__init__(message or f"HTTP {status_code}")


def build_parser():
    parser = argparse.ArgumentParser(
        description="Transcribe a Telegram voice note via cloud, local Phonon-2 or local Whisper."
    )
    parser.add_argument("audio_path")
    parser.add_argument(
        "--engine",
        default="auto",
        choices=["auto", "cloud", "local", "whisper_local", "phonon", "phonon_local",
                 "groq", "openai", "deepgram"],
    )
    parser.add_argument(
        "--engine-preference", default="auto", choices=["auto", "cloud", "local", "phonon"]
    )
    parser.add_argument("--cloud-order", default="groq,openai,deepgram")
    parser.add_argument("--language", default=None)
    parser.add_argument("--max-chars", type=int, default=None)
    return parser


def _key_for(provider, env):
    """Stripped API key for `provider`. A key is 'configured' iff this is
    non-empty, and this stripped value is what gets transmitted -- a
    whitespace-only secrets.env value must not count as configured."""
    raw = (env or {}).get(_KEY_ENV_VAR.get(provider, ""), "") or ""
    return raw.strip()


def resolve_plan(engine, preference, cloud_order, env):
    """Pure function. Returns the ORDERED list of engine attempts implied by D3's
    decision table, e.g. ["groq", "openai", "phonon_local", "whisper_local"] or
    ["phonon_local"].
    Raises EngineUnavailable with the NO_ENGINE_HELP text when the table says
    'error' (a cloud-only request with no key configured).

    The local tail is Phonon-2 first, local Whisper behind it (LOCAL_ENGINES):
    an explicit `--engine whisper_local` still pins Whisper alone, and a machine
    without Phonon installed just fails that attempt and falls through -- the
    package raises PhononUnavailable, which the attempt loop handles by intent:
    when Phonon was explicitly chosen (or is the only planned attempt) it is
    recorded as no-engine with PHONON_HELP; when it merely sat in the default
    local tail it is skipped without being recorded, so it can neither mask a
    real failure of another engine nor replace the general NO_ENGINE_HELP.
    """
    env = env or {}
    order = list(cloud_order) if cloud_order else list(CLOUD_PROVIDERS)

    valid_order = []
    for provider in order:
        if provider in CLOUD_PROVIDERS:
            valid_order.append(provider)
        else:
            logging.warning(
                "transcribe_voice: cloud_order entry %r is not one of %s; dropping it",
                provider,
                "|".join(CLOUD_PROVIDERS),
            )
    order = valid_order

    available = [p for p in order if _key_for(p, env)]

    if engine in CLOUD_PROVIDERS:
        if not _key_for(engine, env):
            raise EngineUnavailable(NO_ENGINE_HELP)
        return [engine]

    if engine in ("phonon", "phonon_local"):
        return ["phonon_local"]

    if engine == "whisper_local":
        return ["whisper_local"]

    if engine == "local":
        return list(LOCAL_ENGINES)

    if engine == "cloud":
        if available:
            return list(available)
        raise EngineUnavailable(NO_ENGINE_HELP)

    # engine == "auto"
    if preference == "cloud":
        if available:
            return list(available)
        raise EngineUnavailable(NO_ENGINE_HELP)
    if preference in ("phonon", "phonon_local"):
        return ["phonon_local"]
    if preference == "local":
        return list(LOCAL_ENGINES)
    # preference == "auto"
    if available:
        return list(available) + list(LOCAL_ENGINES)
    return list(LOCAL_ENGINES)


def _looks_like_missing_ffmpeg(exc):
    """True only for a genuine 'ffmpeg/ffprobe binary not found' shape.
    CloudHTTPError bodies are NEVER text-sniffed here -- a cloud 400 response
    that happens to mention "ffmpeg" in its error body is not a local
    ffmpeg-missing condition, and must not be misreported as one."""
    if isinstance(exc, CloudHTTPError):
        return False
    text = str(exc).lower()
    if "ffmpeg" not in text and "ffprobe" not in text:
        return False
    return (
        isinstance(exc, FileNotFoundError)
        or "not found" in text
        or "no such file" in text
        or "cannot find" in text
        or "not recognized" in text
    )


def classify_error(exc):
    """Map an exception to one of ERROR_CODES, in this exact precedence:
    EngineUnavailable -> no-engine
    CloudAuthError -> cloud-auth
    OversizeError -> oversize
    _looks_like_missing_ffmpeg(exc) -> ffmpeg-missing     (BEFORE FileNotFoundError)
    FileNotFoundError -> missing-file
    CloudHTTPError -> cloud-auth if status in (401,403) else other (never text-sniffed)
    otherwise -> other
    """
    if isinstance(exc, EngineUnavailable):
        return "no-engine"
    if isinstance(exc, CloudAuthError):
        return "cloud-auth"
    if isinstance(exc, OversizeError):
        return "oversize"
    if _looks_like_missing_ffmpeg(exc):
        return "ffmpeg-missing"
    if isinstance(exc, FileNotFoundError):
        return "missing-file"
    if isinstance(exc, CloudHTTPError):
        status = getattr(exc, "status_code", None)
        return "cloud-auth" if status in (401, 403) else "other"
    return "other"


def select_reported_error(attempt_errors):
    """attempt_errors: ordered list of (engine, exc) tuples, in attempt order.
    Returns the exc whose classify_error() code has the lowest index in
    _ERROR_CODE_PRIORITY (i.e. the most actionable failure); ties keep the
    earliest attempt."""
    best_exc = None
    best_rank = None
    for _engine, exc in attempt_errors:
        rank = _ERROR_CODE_PRIORITY.index(classify_error(exc))
        if best_rank is None or rank < best_rank:
            best_exc = exc
            best_rank = rank
    return best_exc


def _make_post_fn(requests_module, timeout_s=None):
    """Build the default post_fn from an injected `requests` module, without
    touching sys.modules -- keeps test_module_imports_without_optional_dependencies
    valid while still being directly testable. timeout_s=None keeps the flat
    CLOUD_HTTP_TIMEOUT_S default; transcribe_cloud threads the scaled value in."""

    def post_fn(url, **kwargs):
        # A caller-injected timeout (deadline_aware_post) wins over the default.
        kwargs.setdefault(
            "timeout", timeout_s if timeout_s is not None else CLOUD_HTTP_TIMEOUT_S
        )
        resp = requests_module.post(url, **kwargs)
        if resp.status_code >= 400:
            raise CloudHTTPError(resp.status_code, resp.text)
        return resp.json()

    return post_fn


def _upload_ceiling(provider):
    return _MAX_UPLOAD_BYTES.get(provider)


def _estimated_duration_s(audio_path):
    """Conservative audio-duration estimate from file size alone, never
    raises (missing/unreadable file -> 0.0). See _EST_BITRATE_BPS."""
    try:
        size = os.path.getsize(audio_path)
    except OSError:
        return 0.0
    return max(0.0, size * 8.0 / _EST_BITRATE_BPS)


def cloud_budget_s(est_duration_s):
    """Total shared cloud budget for a note of this estimated duration:
    CLOUD_TOTAL_BUDGET_S flat up to CLOUD_SCALE_MIN_DURATION_S, then
    + CLOUD_BUDGET_S_PER_AUDIO_S per second of overage, capped at
    CLOUD_TOTAL_BUDGET_CAP_S."""
    overage = max(0.0, est_duration_s - CLOUD_SCALE_MIN_DURATION_S)
    return min(CLOUD_TOTAL_BUDGET_CAP_S, CLOUD_TOTAL_BUDGET_S + CLOUD_BUDGET_S_PER_AUDIO_S * overage)


def cloud_http_timeout_s(est_duration_s):
    """Per-request HTTP timeout for the same estimate: CLOUD_HTTP_TIMEOUT_S
    flat up to CLOUD_SCALE_MIN_DURATION_S, then
    + CLOUD_HTTP_TIMEOUT_S_PER_AUDIO_S per second of overage, capped at
    CLOUD_HTTP_TIMEOUT_CAP_S."""
    overage = max(0.0, est_duration_s - CLOUD_SCALE_MIN_DURATION_S)
    return min(
        CLOUD_HTTP_TIMEOUT_CAP_S, CLOUD_HTTP_TIMEOUT_S + CLOUD_HTTP_TIMEOUT_S_PER_AUDIO_S * overage
    )


def _format_size(num_bytes):
    if num_bytes >= GiB and num_bytes % GiB == 0:
        return f"{num_bytes // GiB} GiB"
    return f"{num_bytes // MiB} MiB"


def _upload_part(provider, audio_path):
    """Return (filename, mime) to transmit for `provider`. Groq and OpenAI both
    get their extension normalized via _CLOUD_EXT_ALIAS (transmitted filename
    only -- never touches the file on disk)."""
    basename = os.path.basename(audio_path)
    stem, ext = os.path.splitext(basename)
    ext = ext.lower()

    if provider in ("groq", "openai"):
        alias_ext = _CLOUD_EXT_ALIAS.get(ext)
        if alias_ext:
            return f"{stem}{alias_ext}", _EXT_MIME.get(alias_ext, "application/octet-stream")

    return basename, _EXT_MIME.get(ext, "application/octet-stream")


def sidecar_path_for(audio_path):
    """Sidecar path for `audio_path`: <audio_dir>/transcribe-attempts.jsonl."""
    d = os.path.dirname(audio_path)
    return os.path.join(d, SIDECAR_FILENAME) if d else SIDECAR_FILENAME


def append_sidecar_line(audio_path, record):
    """Append one JSON line to the sidecar, flush + fsync so a SIGKILL loses
    nothing already written. Fail-open: never raises."""
    try:
        path = sidecar_path_for(audio_path)
        line = json.dumps(record, ensure_ascii=False)
        with open(path, "a", encoding="utf-8") as fh:
            fh.write(line + "\n")
            fh.flush()
            try:
                os.fsync(fh.fileno())
            except Exception:
                pass
    except Exception as exc:
        try:
            _LOGGER.warning("transcribe sidecar append failed: %s", exc)
        except Exception:
            pass


def _utc_ts():
    """UTC ISO-8601 timestamp for sidecar lines (time-only import)."""
    return time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime())


def _sidecar_outcome_for_exc(exc):
    """Map a cloud-attempt exception to (outcome, status, note).

    outcome is one of ok|http_error|timeout|auth_error|skipped_no_key.
    Notes are short generic strings only — never exception text, keys,
    tokens, or audio content."""
    if isinstance(exc, CloudAuthError):
        status = None
        try:
            cause = getattr(exc, "__cause__", None)
            status = getattr(cause, "status_code", None)
        except Exception:
            status = None
        if isinstance(status, int):
            return ("auth_error", status, f"auth HTTP {status}")
        return ("auth_error", None, "auth rejected")
    if isinstance(exc, EngineUnavailable):
        return ("skipped_no_key", None, "no key, skipped")
    if isinstance(exc, OversizeError):
        return ("http_error", None, "oversize")
    if isinstance(exc, FileNotFoundError):
        # The audio file vanished mid-run: it existed at the envelope
        # pre-check but was gone by transcribe_cloud's getsize/open. NOTE
        # TEXT ONLY -- the outcome stays http_error (infra-flavored) and
        # classify_error is untouched (FileNotFoundError still maps to
        # missing-file there, routed exactly as before). Never widen this
        # branch into a classification change: missing-file/oversize codes
        # route terminal in the TS caller.
        return ("http_error", None, "file vanished mid-run")
    status = getattr(exc, "status_code", None)
    if status in (401, 403):
        return ("auth_error", status, f"auth HTTP {status}")
    if isinstance(exc, CloudHTTPError):
        if isinstance(status, int):
            return ("http_error", status, f"HTTP {status}")
        return ("http_error", None, "http error")
    if status == 429 or (isinstance(status, int) and 500 <= status < 600):
        return ("http_error", status, f"HTTP {status}")
    if isinstance(exc, TimeoutError):
        return ("timeout", None, "timeout")
    try:
        name = type(exc).__name__.lower()
        msg = str(exc).lower()
    except Exception:
        name = ""
        msg = ""
    if "timeout" in name or "timed out" in msg or "timeout" in msg:
        return ("timeout", None, "timeout")
    if isinstance(status, int):
        return ("http_error", status, f"HTTP {status}")
    return ("http_error", None, "request failed")


def _call_once(attempt_fn, *, deadline=None, label="cloud"):
    """One HTTP attempt under the caller's budget slice.

    Operator ruling 2026-10-27: no same-provider retry inside a provider's
    attempt — a failure advances to the NEXT provider immediately and the
    NEXT PASS is that provider's retry (up to CLOUD_ATTEMPTS_PER_PROVIDER).
    `attempt_fn` is a zero-arg callable.

    `deadline` (a time.monotonic() timestamp) is optional; when it has already
    passed before the attempt runs, a TimeoutError is raised so the caller's
    slice bookkeeping (which hands out strictly positive slices and skips at
    CLOUD_MIN_ATTEMPT_SLICE_S) is never bypassed. 401/403 map to
    CloudAuthError so the pass loop can mark the provider deterministically
    dead; every other exception propagates unchanged."""
    if deadline is not None and time.monotonic() > deadline:
        raise TimeoutError("cloud attempt slice exhausted before the request ran")
    try:
        return attempt_fn()
    except Exception as exc:
        status = getattr(exc, "status_code", None)
        if status in (401, 403):
            raise CloudAuthError(str(exc)) from exc
        raise


def _parse_cloud_response(provider, body):
    """Returns (text, turns, speakers)."""
    if provider in ("groq", "openai"):
        segments = body.get("segments")
        if segments:
            pieces = [s.get("text", "") for s in segments if s.get("text")]
            return " ".join(pieces), len(pieces), 1
        flat = body.get("text") or ""
        return flat, (1 if flat else 0), 1

    if provider == "deepgram":
        utterances = (body.get("results") or {}).get("utterances") or []
        speaker_ids = sorted({u.get("speaker") for u in utterances if u.get("speaker") is not None})
        speaker_count = len(speaker_ids) if speaker_ids else 1

        if speaker_count > 1:
            display_number = {}
            next_number = 1
            pieces = []
            for u in utterances:
                transcript = u.get("transcript", "")
                if not transcript:
                    continue
                speaker = u.get("speaker")
                if speaker not in display_number:
                    display_number[speaker] = next_number
                    next_number += 1
                pieces.append(f"Speaker {display_number[speaker]}: {transcript}")
            return "\n".join(pieces), len(pieces), speaker_count

        # Single (or unlabelled) speaker: byte-identical to the pre-diarization
        # output -- this is a hard regression gate, do not change the join.
        pieces = [u.get("transcript", "") for u in utterances if u.get("transcript")]
        return " ".join(pieces), len(pieces), 1

    raise ValueError(f"unknown cloud provider: {provider}")


def _parse_duration(provider, body):
    """Best-effort duration_s extraction. Never raises."""
    try:
        if provider in ("groq", "openai"):
            value = body.get("duration")
        elif provider == "deepgram":
            value = ((body.get("results") or {}).get("metadata") or {}).get("duration")
        else:
            value = None
        return float(value) if value is not None else None
    except (TypeError, ValueError):
        return None


def _post_with_wallclock_deadline(base_post, url, kwargs, deadline):
    """Run base_post in a daemon thread bounded by `deadline` in WALL-CLOCK
    time. requests' `timeout` is per socket operation (connect / each read
    gap), not a total limit: a stalled TLS connection ran single attempts for
    205-291 s against a <=90 s slice (2026-11-18 prod incident) and starved
    the fallback provider. On expiry raise TimeoutError; the abandoned thread
    may finish later but its result is discarded (it writes only into its own
    private box). The per-socket timeout in kwargs is kept as well."""
    box = {}

    def runner():
        try:
            box["value"] = base_post(url, **kwargs)
        except BaseException as exc:  # re-raised on the caller's thread
            box["error"] = exc

    worker = threading.Thread(target=runner, name="cloud-post", daemon=True)
    worker.start()
    worker.join(timeout=max(0.0, deadline - time.monotonic()))
    if worker.is_alive():
        raise TimeoutError("cloud attempt exceeded its wall-clock slice")
    if "error" in box:
        raise box["error"]
    return box["value"]


def transcribe_cloud(
    provider, audio_path, *, env, post_fn=None, deadline=None, language=None, http_timeout_s=None
):
    """Self-contained REST call. post_fn=None -> lazy `import requests` INSIDE
    this function. Returns {"text","turns","engine","duration_s","speakers"};
    raises on failure. http_timeout_s only shapes the DEFAULT post_fn -- an
    injected post_fn keeps full control of its own request timeout.

    Sidecar: appends one JSON line per invocation to
    <audio_dir>/transcribe-attempts.jsonl (fail-open, flush + fsync)."""
    provider_start = time.monotonic()
    calls = {"n": 0}
    if post_fn is None:
        import requests

        base_post = _make_post_fn(requests, timeout_s=http_timeout_s)
    else:
        base_post = post_fn

    def deadline_aware_post(url, **kwargs):
        # Inject a timeout based on remaining provider deadline, so even an
        # injected post_fn respects the per-provider ceiling.
        if deadline is not None:
            remaining = deadline - time.monotonic()
            if remaining <= 0:
                raise TimeoutError("provider deadline exceeded before request")
            # Use the smaller of http_timeout_s and remaining deadline
            effective_timeout = min(http_timeout_s, remaining) if http_timeout_s is not None else remaining
            kwargs["timeout"] = effective_timeout
        calls["n"] += 1
        if deadline is None:
            return base_post(url, **kwargs)
        return _post_with_wallclock_deadline(base_post, url, kwargs, deadline)

    post_fn = deadline_aware_post
    try:
        size = os.path.getsize(audio_path)
        ceiling = _upload_ceiling(provider)
        if ceiling is not None and size > ceiling:
            raise OversizeError(
                f"{provider} rejects files over {_format_size(ceiling)}; this file is {size} bytes."
            )

        api_key = _key_for(provider, env)

        if provider in _WHISPER_API:
            body = _whisper_api_call(
                provider, audio_path, api_key, _WHISPER_API[provider][1], language, post_fn, deadline
            )
        elif provider == "deepgram":
            url = "https://api.deepgram.com/v1/listen"
            headers = {"Authorization": f"Token {api_key}", "Content-Type": "audio/*"}
            params = {
                "model": DEEPGRAM_MODEL,
                "diarize": "true",
                "punctuate": "true",
                "utterances": "true",
            }
            if language:
                params["language"] = language
            keywords = load_deepgram_keywords(env)
            if keywords:
                params["keywords"] = keywords

            def attempt():
                with open(audio_path, "rb") as fh:
                    return post_fn(url, headers=headers, data=fh, params=params)

            body = _call_once(attempt, deadline=deadline, label=provider)
        else:
            raise ValueError(f"unknown cloud provider: {provider}")

        text, turns, speakers = _parse_cloud_response(provider, body)
        result = {
            "text": text,
            "turns": turns,
            "engine": provider,
            "duration_s": _parse_duration(provider, body),
            "speakers": speakers,
        }
    except Exception as exc:
        try:
            outcome, status, note = _sidecar_outcome_for_exc(exc)
            latency_ms = int(round((time.monotonic() - provider_start) * 1000))
            append_sidecar_line(
                audio_path,
                {
                    "ts": _utc_ts(),
                    "provider": provider,
                    "attempt_n": calls["n"],
                    "outcome": outcome,
                    "status": status,
                    "latency_ms": latency_ms,
                    "note": note,
                },
            )
        except Exception:
            pass
        raise
    try:
        latency_ms = int(round((time.monotonic() - provider_start) * 1000))
        append_sidecar_line(
            audio_path,
            {
                "ts": _utc_ts(),
                "provider": provider,
                "attempt_n": calls["n"] if calls["n"] > 0 else 1,
                "outcome": "ok",
                "status": None,
                "latency_ms": latency_ms,
                "note": "ok",
            },
        )
    except Exception:
        pass
    if provider in _NON_ENGLISH_RETRY_MODEL and should_retry_non_english(
        result["text"], language, result["duration_s"], audio_path
    ):
        result = _non_english_retry(
            provider, audio_path, result, api_key=api_key, language=language,
            post_fn=post_fn, deadline=deadline, calls=calls,
        )
    return result


def _whisper_api_call(provider, audio_path, api_key, model, language, post_fn, deadline):
    """One OpenAI-compatible /audio/transcriptions call (groq, openai) through
    the shared 429/5xx retry ladder. Returns the parsed JSON body."""
    url = _WHISPER_API[provider][0]
    headers = {"Authorization": f"Bearer {api_key}"}
    data = {"model": model, "response_format": "verbose_json"}
    if language:
        data["language"] = language.split("-")[0]
    filename, mime = _upload_part(provider, audio_path)

    def attempt():
        with open(audio_path, "rb") as fh:
            return post_fn(
                url,
                headers=headers,
                files={"file": (filename, fh, mime)},
                data=data,
            )

    return _call_once(attempt, deadline=deadline, label=provider)


def non_english_letter_ratio(text):
    """Share of the letters in `text` that are not ASCII a-z/A-Z (0.0 when it
    has no letters). Counts accented Latin letters too, because the observed
    failure is Latin script with Icelandic/Italian diacritics, not only
    Greek/Cyrillic."""
    letters = [c for c in (text or "") if c.isalpha()]
    if not letters:
        return 0.0
    return sum(1 for c in letters if not c.isascii()) / len(letters)


def looks_non_english(text):
    return non_english_letter_ratio(text) >= NON_ENGLISH_LETTER_RATIO


def should_retry_non_english(text, language, duration_s, audio_path):
    """True when an English-targeted transcript of a SHORT clip came back
    looking non-English. Only fires for an English target: a deployment that
    sets a non-English language legitimately gets non-ASCII text."""
    if not language or language.split("-")[0].lower() != "en":
        return False
    duration = duration_s if duration_s is not None else _estimated_duration_s(audio_path)
    if duration > SHORT_CLIP_MAX_S:
        return False
    return looks_non_english(text)


def _non_english_retry(provider, audio_path, first, *, api_key, language, post_fn, deadline, calls):
    """Re-transcribe once with the provider's stronger model and keep whichever
    transcript scores more English. Fail-soft: any error keeps `first`. One
    sidecar line records the retry; its outcome is "ok" because the provider
    attempt as a whole succeeded (the TS tail reader skips ok lines), and its
    note never carries transcript text."""
    model = _NON_ENGLISH_RETRY_MODEL[provider]
    start = time.monotonic()
    calls_before = calls["n"]
    result = first
    try:
        body = _whisper_api_call(provider, audio_path, api_key, model, language, post_fn, deadline)
        text, turns, speakers = _parse_cloud_response(provider, body)
        if non_english_letter_ratio(text) < non_english_letter_ratio(first["text"]):
            result = {
                "text": text,
                "turns": turns,
                "engine": provider,
                "duration_s": _parse_duration(provider, body),
                "speakers": speakers,
            }
            note = f"non-english retry ({model}): accepted"
        else:
            note = f"non-english retry ({model}): no better, kept first"
    except Exception as exc:
        _outcome, _status, why = _sidecar_outcome_for_exc(exc)
        note = f"non-english retry ({model}) failed: {why}; kept first"
    append_sidecar_line(
        audio_path,
        {
            "ts": _utc_ts(),
            "provider": provider,
            "attempt_n": max(1, calls["n"] - calls_before),
            "outcome": "ok",
            "status": None,
            "latency_ms": int(round((time.monotonic() - start) * 1000)),
            "note": note,
            "retry": "non_english",
            "model": model,
        },
    )
    return result


def _to_wav_16k(audio_path, work_dir):
    """Re-encode `audio_path` to a 16 kHz mono PCM WAV inside `work_dir`.

    The transcription package's pipeline normalizes every input to ogg
    (`segment.encode_full`), and the ogg it produces is rejected by the
    libsndfile the fermion CLI bundles ("Supported file format but file is
    malformed" — measured 2026-10-27 on a real voice note; ffprobe reads the
    same ogg fine, so it is a reader limitation, not a bad file). The fix is
    to hand the phonon backend a WAV it demonstrably accepts, never the
    pipeline's ogg.

    Raises FileNotFoundError when ffmpeg is absent so classify_error reports
    'ffmpeg-missing' (never 'other')."""
    wav_path = os.path.join(work_dir, "pa_voice.wav")
    if shutil.which("ffmpeg") is None:
        raise FileNotFoundError("ffmpeg not found on PATH")
    subprocess.run(
        ["ffmpeg", "-hide_banner", "-loglevel", "error", "-y", "-i", audio_path,
         "-vn", "-ar", "16000", "-ac", "1", wav_path],
        capture_output=True, text=True, check=True,
    )
    return wav_path


def transcribe_local(audio_path, *, engine="whisper_local", language=None,
                     transcribe_fn=None, phonon_transcribe_fn=None, to_wav_fn=None):
    """One local-engine attempt. Two paths:

    - `whisper_local` goes through the canonical `transcription` package
      pipeline (the same seam it has always used): pipeline.acquire's ogg
      normalization is fine for faster-whisper's decoder.
    - `phonon_local` converts to a 16 kHz mono WAV first and calls the
      package's phonon_local BACKEND directly, bypassing pipeline.acquire's
      ogg re-encode that fermion's libsndfile cannot read (see _to_wav_16k).

    transcribe_fn=None -> lazy `from transcription.pipeline import transcribe`
    inside this function. phonon_transcribe_fn=None -> lazy
    `from transcription.backends.phonon_local import transcribe` inside this
    function (the backend's real signature: (path, duration_s, ...) -> list
    of turns). to_wav_fn=None -> _to_wav_16k (real ffmpeg); test seam."""
    # transcription/config.py reads the environment at import time, so this
    # must run before the lazy import below. setdefault (not assignment) so an
    # operator override in the real process environment survives.
    os.environ.setdefault("TRANSCRIBE_WHISPER_WORKERS", "1")

    if engine == "phonon_local":
        if phonon_transcribe_fn is None:
            from transcription.backends.phonon_local import (
                transcribe as phonon_transcribe_fn,
            )
            from transcription import segment as _tr_segment
            duration_probe = _tr_segment.ffprobe_duration
        else:
            duration_probe = lambda p: 0.0

        with tempfile.TemporaryDirectory(prefix="pa_voice_") as work_dir:
            wav_path = (to_wav_fn or _to_wav_16k)(audio_path, work_dir)
            duration_s = duration_probe(wav_path)
            turns = phonon_transcribe_fn(wav_path, duration_s)
            text = "\n".join(t.text for t in turns)
            return {
                "text": text,
                "turns": len(turns),
                "engine": engine,
                "duration_s": duration_s or None,
                "speakers": 1,
            }

    if transcribe_fn is None:
        from transcription.pipeline import transcribe as transcribe_fn

    with tempfile.TemporaryDirectory(prefix="pa_voice_") as work_dir:
        result = transcribe_fn(
            audio_path,
            engine=engine,
            out_dir=work_dir,
            language_hint=language,
            reconcile="off",
            progress=None,
        )
        duration_s = getattr(result, "duration_s", None)
        if duration_s is None:
            duration_s = getattr(result, "duration", None)
        return {
            "text": result.text,
            "turns": len(result.turns),
            "engine": engine,
            "duration_s": duration_s,
            "speakers": 1,
        }


def format_error(exc):
    """{"ok": False, "error_code": classify_error(exc), "error": str(exc) or repr(exc),
        "error_type": type(exc).__name__}"""
    return {
        "ok": False,
        "error_code": classify_error(exc),
        "error": str(exc) or repr(exc),
        "error_type": type(exc).__name__,
    }


def _engine_reason(attempt_engine, preference, requested_engine, plan):
    if requested_engine != "auto":
        return f"explicit --engine {requested_engine}"
    if attempt_engine in LOCAL_ENGINES:
        label = "Phonon-2" if attempt_engine == "phonon_local" else "local Whisper"
        if preference in ("local", "phonon", "phonon_local"):
            return f"engine_preference={preference}; cloud never attempted"
        if any(e in CLOUD_PROVIDERS for e in plan):
            return f"cloud candidates failed; fell back to {label}"
        return f"no cloud API key configured; used {label}"
    return f"cloud preferred; {_KEY_ENV_VAR[attempt_engine]} set"


def _provider_dead_for_call(exc):
    """True when re-attempting this provider within the SAME call is pure
    waste: the failure class is deterministic, not transient. Auth (401/403),
    other 4xx (a malformed request will fail identically every pass), an
    oversize file, and a vanished audio file can never succeed on a later
    pass. Transient classes — TLS/SSL, resets, timeouts, 429, 5xx — return
    False so the provider keeps its remaining passes."""
    if isinstance(exc, (CloudAuthError, OversizeError, FileNotFoundError)):
        return True
    if isinstance(exc, CloudHTTPError):
        status = getattr(exc, "status_code", None)
        return isinstance(status, int) and 400 <= status < 500
    return False


def _is_phonon_unavailable(exc):
    """True for the transcription package's PhononUnavailable.

    Matched by class NAME rather than isinstance: this module deliberately does
    not import the package at module level (see the module docstring — a
    cloud-only run must not drag the local-inference stack in), and by the time
    an attempt raises, the package is loaded but importing it again just to
    name a class would re-introduce exactly that dependency. The package owns
    the class; this file only reads its name.
    """
    return type(exc).__name__ == "PhononUnavailable"


def transcribe_to_envelope(
    audio_path,
    *,
    engine="auto",
    preference="auto",
    cloud_order=None,
    language=None,
    max_chars=None,
    env=None,
    post_fn=None,
    transcribe_fn=None,
    phonon_transcribe_fn=None,
    to_wav_fn=None,
):
    """The whole decision + execution + envelope path. Returns (envelope, exit_code).
    NEVER raises. This is the function voice_worker.py reuses (WP2)."""
    env = env if env is not None else os.environ
    cloud_order = list(cloud_order) if cloud_order else list(CLOUD_PROVIDERS)
    max_chars = DEFAULT_MAX_CHARS if max_chars is None else max_chars

    if not os.path.isfile(audio_path):
        return format_error(FileNotFoundError(f"No such audio file: {audio_path}")), 1

    try:
        plan = resolve_plan(engine, preference, cloud_order, env)
    except EngineUnavailable as exc:
        try:
            if engine in CLOUD_PROVIDERS and not _key_for(engine, env):
                append_sidecar_line(
                    audio_path,
                    {
                        "ts": _utc_ts(),
                        "provider": engine,
                        "attempt_n": 0,
                        "outcome": "skipped_no_key",
                        "status": None,
                        "latency_ms": 0,
                        "note": "no key, skipped",
                    },
                )
            else:
                for _p in cloud_order:
                    if _p in CLOUD_PROVIDERS and not _key_for(_p, env):
                        append_sidecar_line(
                            audio_path,
                            {
                                "ts": _utc_ts(),
                                "provider": _p,
                                "attempt_n": 0,
                                "outcome": "skipped_no_key",
                                "status": None,
                                "latency_ms": 0,
                                "note": "no key, skipped",
                            },
                        )
        except Exception:
            pass
        return format_error(exc), 1

    # Sidecar: record cloud providers skipped for missing keys (fail-open).
    # resolve_plan already filtered them out of `plan`; the lines explain why
    # only a subset was attempted. When the plan is local-only no cloud
    # provider was ever a candidate, so emitting these lines would let the TS
    # tail report "last: groq ..." for a run where nothing cloud ever ran
    # (false cloud evidence on a local-Whisper stall killed at timeout) --
    # skip the loop entirely in that case.
    if any(_p in CLOUD_PROVIDERS for _p in plan):
        try:
            for _p in cloud_order:
                if _p in CLOUD_PROVIDERS and _p not in plan and not _key_for(_p, env):
                    append_sidecar_line(
                        audio_path,
                        {
                            "ts": _utc_ts(),
                            "provider": _p,
                            "attempt_n": 0,
                            "outcome": "skipped_no_key",
                            "status": None,
                            "latency_ms": 0,
                            "note": "no key, skipped",
                        },
                    )
        except Exception:
            pass

    # Warm the HTTP stack before the shared cloud budget starts. `import
    # requests` is paid once per process inside the first cloud provider's
    # transcribe_cloud call; on a loaded or AV-scanned box it can stall for
    # minutes, and inside the budget it burned the first provider's slice and
    # the shared deadline without a single request going out — the
    # attempt_n=0 multi-minute 'timeout' that starved the fallback providers
    # (2026-11-24 vi-da4f8313ae96: a ~287 s pre-request stall failed the
    # whole cloud tier). Imported here it is still paid once per process, but
    # outside every provider slice and the shared budget. try/except keeps a
    # missing requests install on the original failure path inside
    # transcribe_cloud.
    if any(_p in CLOUD_PROVIDERS for _p in plan):
        try:
            import requests  # noqa: F401
        except ImportError:
            pass

    # One shared budget across every cloud attempt in THIS call -- see
    # CLOUD_TOTAL_BUDGET_S's docstring. Harmless (unused) when plan is
    # local-only. Both the budget and the per-request HTTP timeout scale with
    # a conservative size-derived duration estimate once it passes
    # CLOUD_SCALE_MIN_DURATION_S, so long-but-healthy recordings aren't killed
    # at the fixed floor; notes at or under it get the base constants
    # unchanged.
    est_duration_s = _estimated_duration_s(audio_path)
    total_budget_s = cloud_budget_s(est_duration_s)
    cloud_deadline = time.monotonic() + total_budget_s
    http_timeout_s = cloud_http_timeout_s(est_duration_s)

    explicit_phonon = engine in ("phonon", "phonon_local") or preference in (
        "phonon",
        "phonon_local",
    )
    attempt_errors = []

    def _record_skip(provider, outcome, note):
        append_sidecar_line(
            audio_path,
            {
                "ts": _utc_ts(),
                "provider": provider,
                "attempt_n": 0,
                "outcome": outcome,
                "status": None,
                "latency_ms": 0,
                "note": note,
            },
        )

    def _finish_success(attempt_engine, result, attempt_start):
        elapsed_s = time.monotonic() - attempt_start
        text = result["text"]
        truncated = False
        if len(text) > max_chars:
            text = text[:max_chars]
            truncated = True
        return {
            "ok": True,
            "text": text,
            "engine": attempt_engine,
            "engine_reason": _engine_reason(attempt_engine, preference, engine, plan),
            "turns": result.get("turns", 1),
            "duration_s": result.get("duration_s"),
            "elapsed_s": elapsed_s,
            "truncated": truncated,
            "fallback_from": plan[0] if attempt_engine != plan[0] else None,
            "speakers": result.get("speakers", 1),
        }, 0

    # --- Cloud tier: up to CLOUD_ATTEMPTS_PER_PROVIDER passes over the live
    # providers (operator ruling 2026-10-27). One failure advances to the next
    # provider immediately; the next pass is that provider's retry. A
    # deterministically dead provider (no key, auth, other 4xx, oversize,
    # vanished file) is never re-attempted in this call; a provider whose
    # remaining slice is below CLOUD_MIN_ATTEMPT_SLICE_S records
    # skipped_budget instead of the old ambiguous timeout-at-0ms.
    cloud_providers_in_plan = [p for p in plan if p in CLOUD_PROVIDERS]
    attempts_left = {p: CLOUD_ATTEMPTS_PER_PROVIDER for p in cloud_providers_in_plan}
    dead_providers = set()
    starved_providers = set()

    if cloud_providers_in_plan:
        while sum(attempts_left.values()) > 0:
            progressed = False
            for provider in cloud_providers_in_plan:
                if attempts_left[provider] <= 0:
                    continue
                if provider in dead_providers:
                    attempts_left[provider] = 0
                    _record_skip(
                        provider,
                        "skipped_dead",
                        "deterministic failure earlier in this call; remaining passes skipped",
                    )
                    continue
                now = time.monotonic()
                remaining_budget = cloud_deadline - now
                if remaining_budget < CLOUD_MIN_ATTEMPT_SLICE_S:
                    attempts_left[provider] = 0
                    starved_providers.add(provider)
                    _record_skip(
                        provider,
                        "skipped_budget",
                        "shared cloud budget exhausted before this pass could run",
                    )
                    continue
                progressed = True
                attempts_left[provider] -= 1
                # Fair-share slice: no attempt may take more than its
                # equal share of the remaining budget across the attempts
                # still owed (or the hard per-attempt cap), so one hung
                # provider can never starve the ones behind it.
                remaining_attempts = 1 + sum(
                    n for p2, n in attempts_left.items() if p2 != provider and n > 0
                )
                slice_s = min(
                    PA_TRANSCRIBE_PROVIDER_MAX_S,
                    remaining_budget * CLOUD_ATTEMPTS_PER_PROVIDER / remaining_attempts,
                )
                effective_deadline = min(cloud_deadline, now + slice_s)
                attempt_start = time.monotonic()
                try:
                    result = transcribe_cloud(
                        provider,
                        audio_path,
                        env=env,
                        post_fn=post_fn,
                        deadline=effective_deadline,
                        language=language,
                        http_timeout_s=min(http_timeout_s, slice_s),
                    )
                except Exception as exc:
                    if _provider_dead_for_call(exc):
                        dead_providers.add(provider)
                    attempt_errors.append((provider, exc))
                    continue
                return _finish_success(provider, result, attempt_start)
            if not progressed:
                break

    # --- Non-cloud tail (local engines; a remote tier slots in here the same
    # way): one attempt each, in plan order.
    for attempt_engine in plan:
        if attempt_engine in CLOUD_PROVIDERS:
            continue
        attempt_start = time.monotonic()
        try:
            if attempt_engine in LOCAL_ENGINES:
                result = transcribe_local(
                    audio_path, engine=attempt_engine, language=language,
                    transcribe_fn=transcribe_fn,
                    phonon_transcribe_fn=phonon_transcribe_fn,
                    to_wav_fn=to_wav_fn,
                )
            else:
                continue
        except Exception as exc:
            # A missing `transcription` package only means "nothing is
            # installed" -- unconditional now, so the priority table (not the
            # shape of the plan) decides whether it's actually reported when
            # a cloud attempt also failed (requirement 3 / D1).
            if isinstance(exc, ImportError) and attempt_engine in LOCAL_ENGINES:
                exc = EngineUnavailable(NO_ENGINE_HELP)
            elif attempt_engine == "phonon_local" and _is_phonon_unavailable(exc):
                # Phonon not usable here (CLI absent, model not fetched,
                # unsupported platform): an install/setup state. Chosen
                # explicitly (or the only attempt) -> record PHONON_HELP.
                # Merely part of the default local tail -> skip unrecorded, so
                # it cannot mask another engine's real failure and a machine
                # that never installed Phonon still sees NO_ENGINE_HELP.
                # len(plan) == 1 guarantees attempt_errors is never empty
                # without a success, so format_error(None) cannot happen.
                if explicit_phonon or len(plan) == 1:
                    exc = EngineUnavailable(PHONON_HELP)
                else:
                    continue
            attempt_errors.append((attempt_engine, exc))
            continue

        return _finish_success(attempt_engine, result, attempt_start)

    reported = select_reported_error(attempt_errors)
    envelope = format_error(reported)
    envelope["attempts"] = [
        {"engine": eng, "error_code": classify_error(exc), "error_type": type(exc).__name__}
        for eng, exc in attempt_errors
    ]
    return envelope, 1


def run(argv=None, **injections):
    parser = build_parser()
    args = parser.parse_args(argv)
    cloud_order = [p.strip() for p in args.cloud_order.split(",") if p.strip()]

    env = injections.pop("env", None)
    post_fn = injections.pop("post_fn", None)
    transcribe_fn = injections.pop("transcribe_fn", None)
    phonon_transcribe_fn = injections.pop("phonon_transcribe_fn", None)
    to_wav_fn = injections.pop("to_wav_fn", None)

    envelope, code = transcribe_to_envelope(
        args.audio_path,
        engine=args.engine,
        preference=args.engine_preference,
        cloud_order=cloud_order,
        language=args.language,
        max_chars=args.max_chars,
        env=env,
        post_fn=post_fn,
        transcribe_fn=transcribe_fn,
        phonon_transcribe_fn=phonon_transcribe_fn,
        to_wav_fn=to_wav_fn,
    )

    if hasattr(sys.stdout, "reconfigure"):
        sys.stdout.reconfigure(encoding="utf-8")
    print(json.dumps(envelope, ensure_ascii=False))
    return code


if __name__ == "__main__":
    raise SystemExit(run())
