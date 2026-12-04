"""Unit tests for pa/scripts/transcribe_voice.py"""
import contextlib
import io
import json
import os
import shutil
import sys
import tempfile
import time
import unittest
from pathlib import Path
from unittest import mock

sys.path.insert(0, os.path.dirname(os.path.dirname(os.path.abspath(__file__))))
import transcribe_voice as tv


class FakeHTTPError(Exception):
    def __init__(self, status_code):
        self.status_code = status_code
        super().__init__(f"HTTP {status_code}")


class FakeTranscriptResult:
    def __init__(self, text, turns=1):
        self.text = text
        self.turns = list(range(turns))


class FakeTurn:
    """Minimal stand-in for transcription.result.Turn — only .text is read."""

    def __init__(self, text):
        self.start_s = 0.0
        self.text = text
        self.end_s = None
        self.speaker = None


def ok_phonon(text):
    """A phonon_transcribe_fn that returns `text` as one turn.

    Signature mirrors the real backend: (audio_path, duration_s) -> list[Turn]."""
    return lambda wav_path, duration_s, **kw: [FakeTurn(text)] if text else []


def fake_to_wav(audio_path, work_dir):
    """to_wav_fn stand-in: returns a .wav path without running ffmpeg (the
    fake audio files in these tests are zero-byte stubs ffmpeg would reject)."""
    return os.path.join(work_dir, "audio.wav")


def make_temp_audio_file(size_bytes=16):
    fd, path = tempfile.mkstemp(suffix=".oga", prefix="pa_voice_test_")
    with os.fdopen(fd, "wb") as fh:
        fh.write(b"\x00" * size_bytes)
    return path


def make_isolated_audio(testcase, name="audio.oga", size_bytes=16):
    """Audio file inside a private temp dir, removed after the test. Sidecar
    reads in the tests below MUST use this: sidecar_path_for lands next to
    the audio, and the system temp dir holds one shared
    transcribe-attempts.jsonl accumulated by every cloud-failure test in this
    file (across runs, never cleaned) -- reading beside a shared-dir audio
    file would see other tests' lines."""
    d = tempfile.mkdtemp(prefix="pa_voice_sidecar_")
    testcase.addCleanup(lambda: shutil.rmtree(d, ignore_errors=True))
    path = os.path.join(d, name)
    with open(path, "wb") as fh:
        fh.write(b"\x00" * size_bytes)
    return path


class TranscribeVoiceTestCase(unittest.TestCase):
    def setUp(self):
        self.audio_path = make_temp_audio_file()
        self.addCleanup(lambda: os.path.exists(self.audio_path) and os.remove(self.audio_path))

    def run_capturing_stdout(self, argv, **injections):
        buf = io.StringIO()
        with contextlib.redirect_stdout(buf):
            code = tv.run(argv, **injections)
        return code, buf.getvalue()


class TestModuleImports(TranscribeVoiceTestCase):
    def test_module_imports_without_optional_dependencies(self):
        stub = lambda *a, **kw: FakeTranscriptResult("hello world")
        code, out = self.run_capturing_stdout(
            [self.audio_path], env={}, transcribe_fn=stub,
            phonon_transcribe_fn=ok_phonon("hello world"), to_wav_fn=fake_to_wav,
        )
        self.assertEqual(code, 0)
        envelope = json.loads(out)
        self.assertTrue(envelope["ok"])
        self.assertNotIn("transcription", sys.modules)
        self.assertNotIn("faster_whisper", sys.modules)


class TestResolvePlanTable(unittest.TestCase):
    """Parameterised table test covering every row of D3."""

    ORDER = ["groq", "openai", "deepgram"]

    def _env(self, keys_set):
        env = {}
        for k in keys_set:
            env[tv._KEY_ENV_VAR[k]] = "secret"
        return env

    def test_table(self):
        cases = [
            # (engine, preference, keys_set) -> expected plan (list) or "error"
            ("groq", "auto", {"groq"}, ["groq"]),
            ("groq", "auto", set(), "error"),
            ("openai", "cloud", {"openai"}, ["openai"]),
            ("deepgram", "local", set(), "error"),
            ("local", "auto", set(), ["phonon_local", "whisper_local"]),
            ("whisper_local", "cloud", {"groq"}, ["whisper_local"]),
            ("cloud", "auto", {"groq", "deepgram"}, ["groq", "deepgram"]),
            ("cloud", "auto", set(), "error"),
            ("auto", "cloud", {"groq", "deepgram"}, ["groq", "deepgram"]),
            ("auto", "cloud", set(), "error"),
            ("auto", "local", {"groq", "openai", "deepgram"}, ["phonon_local", "whisper_local"]),
            ("auto", "auto", {"groq", "deepgram"}, ["groq", "deepgram", "phonon_local", "whisper_local"]),
            ("auto", "auto", set(), ["phonon_local", "whisper_local"]),
            ("phonon", "auto", set(), ["phonon_local"]),
            ("phonon_local", "cloud", {"groq"}, ["phonon_local"]),
            ("auto", "phonon", {"groq"}, ["phonon_local"]),
        ]
        for engine, preference, keys_set, expected in cases:
            with self.subTest(engine=engine, preference=preference, keys=keys_set):
                env = self._env(keys_set)
                if expected == "error":
                    with self.assertRaises(tv.EngineUnavailable):
                        tv.resolve_plan(engine, preference, self.ORDER, env)
                else:
                    plan = tv.resolve_plan(engine, preference, self.ORDER, env)
                    self.assertEqual(plan, expected)


class TestResolvePlanErrors(unittest.TestCase):
    def test_resolve_plan_cloud_only_with_no_keys_raises_no_engine(self):
        with self.assertRaises(tv.EngineUnavailable) as ctx:
            tv.resolve_plan("cloud", "auto", ["groq", "openai", "deepgram"], {})
        self.assertEqual(str(ctx.exception), tv.NO_ENGINE_HELP)
        self.assertEqual(tv.classify_error(ctx.exception), "no-engine")

    def test_preference_local_never_attempts_cloud(self):
        calls = []

        def post_fn(url, **kwargs):
            calls.append((url, kwargs))
            return {"text": "unused"}

        env = {"GROQ_API_KEY": "k", "OPENAI_API_KEY": "k", "DEEPGRAM_API_KEY": "k"}
        plan = tv.resolve_plan("auto", "local", ["groq", "openai", "deepgram"], env)
        self.assertEqual(plan, ["phonon_local", "whisper_local"])
        # confirm post_fn is genuinely never touched in a full envelope run
        audio_path = make_temp_audio_file()
        try:
            transcribe_fn = lambda *a, **kw: FakeTranscriptResult("hi")
            envelope, code = tv.transcribe_to_envelope(
                audio_path,
                engine="auto",
                preference="local",
                cloud_order=["groq", "openai", "deepgram"],
                env=env,
                post_fn=post_fn,
                transcribe_fn=transcribe_fn,
                phonon_transcribe_fn=ok_phonon("hi"),
                to_wav_fn=fake_to_wav,
            )
        finally:
            os.remove(audio_path)
        self.assertTrue(envelope["ok"])
        self.assertEqual(envelope["engine"], "phonon_local")
        self.assertEqual(calls, [])


class TestEnvelopeBehaviour(TranscribeVoiceTestCase):
    def test_auto_auto_falls_back_to_local_after_all_cloud_fail(self):
        def post_fn(url, **kwargs):
            raise RuntimeError("cloud down")

        env = {"GROQ_API_KEY": "k", "OPENAI_API_KEY": "k"}
        envelope, code = tv.transcribe_to_envelope(
            self.audio_path,
            engine="auto",
            preference="auto",
            cloud_order=["groq", "openai", "deepgram"],
            env=env,
            post_fn=post_fn,
            transcribe_fn=lambda *a, **kw: FakeTranscriptResult("unused"),
            phonon_transcribe_fn=ok_phonon("local text"),
            to_wav_fn=fake_to_wav,
        )
        self.assertEqual(code, 0)
        self.assertTrue(envelope["ok"])
        self.assertEqual(envelope["engine"], "phonon_local")
        self.assertEqual(envelope["fallback_from"], "groq")

    def test_preference_cloud_does_not_fall_back_to_local(self):
        def post_fn(url, **kwargs):
            raise RuntimeError("cloud down")

        local_calls = []

        def transcribe_fn(*a, **kw):
            local_calls.append(("whisper", a, kw))
            return FakeTranscriptResult("should not run")

        def phonon_fn(*a, **kw):
            local_calls.append(("phonon", a, kw))
            return [FakeTurn("should not run")]

        env = {"GROQ_API_KEY": "k", "OPENAI_API_KEY": "k"}
        envelope, code = tv.transcribe_to_envelope(
            self.audio_path,
            engine="auto",
            preference="cloud",
            cloud_order=["groq", "openai", "deepgram"],
            env=env,
            post_fn=post_fn,
            transcribe_fn=transcribe_fn,
            phonon_transcribe_fn=phonon_fn,
            to_wav_fn=fake_to_wav,
        )
        self.assertEqual(code, 1)
        self.assertFalse(envelope["ok"])
        self.assertEqual(local_calls, [])

    def test_success_envelope_single_json_line(self):
        transcribe_fn = lambda *a, **kw: FakeTranscriptResult("hello there")
        code, out = self.run_capturing_stdout(
            [self.audio_path], env={}, transcribe_fn=transcribe_fn,
            phonon_transcribe_fn=ok_phonon("hello there"), to_wav_fn=fake_to_wav,
        )
        lines = out.splitlines()
        self.assertEqual(len(lines), 1)
        envelope = json.loads(lines[0])
        self.assertEqual(code, 0)
        self.assertTrue(envelope["ok"])
        self.assertEqual(envelope["text"], "hello there")
        self.assertEqual(envelope["engine"], "phonon_local")
        self.assertEqual(envelope["turns"], 1)
        self.assertFalse(envelope["truncated"])

    def test_truncation_sets_flag_and_caps_length(self):
        transcribe_fn = lambda *a, **kw: FakeTranscriptResult("x" * 5000)
        envelope, code = tv.transcribe_to_envelope(
            self.audio_path,
            engine="local",
            env={},
            max_chars=100,
            transcribe_fn=transcribe_fn,
            phonon_transcribe_fn=lambda *a, **kw: [FakeTurn("x" * 5000)],
            to_wav_fn=fake_to_wav,
        )
        self.assertEqual(len(envelope["text"]), 100)
        self.assertTrue(envelope["truncated"])

    def test_engine_failure_returns_error_envelope(self):
        def transcribe_fn(*a, **kw):
            raise RuntimeError("boom")

        def phonon_fn(*a, **kw):
            raise RuntimeError("boom")

        envelope, code = tv.transcribe_to_envelope(
            self.audio_path, engine="local", env={}, transcribe_fn=transcribe_fn,
            phonon_transcribe_fn=phonon_fn, to_wav_fn=fake_to_wav,
        )
        self.assertEqual(code, 1)
        self.assertFalse(envelope["ok"])
        self.assertEqual(envelope["error_type"], "RuntimeError")
        self.assertEqual(envelope["error_code"], "other")
        self.assertTrue(envelope["error"])

        buf = io.StringIO()
        with contextlib.redirect_stdout(buf):
            print(json.dumps(envelope))
        self.assertEqual(len(buf.getvalue().splitlines()), 1)
        json.loads(buf.getvalue())

    def test_missing_file_never_invokes_any_engine(self):
        flags = {"cloud": False, "local": False}

        def post_fn(url, **kwargs):
            flags["cloud"] = True
            return {"text": "x"}

        def transcribe_fn(*a, **kw):
            flags["local"] = True
            return FakeTranscriptResult("x")

        def phonon_fn(*a, **kw):
            flags["local"] = True
            return [FakeTurn("x")]

        envelope, code = tv.transcribe_to_envelope(
            "D:/nonexistent/path/does-not-exist.oga",
            engine="auto",
            env={"GROQ_API_KEY": "k"},
            post_fn=post_fn,
            transcribe_fn=transcribe_fn,
            phonon_transcribe_fn=phonon_fn,
            to_wav_fn=fake_to_wav,
        )
        self.assertEqual(code, 1)
        self.assertEqual(envelope["error_code"], "missing-file")
        self.assertFalse(flags["cloud"])
        self.assertFalse(flags["local"])

    def test_empty_transcript_is_success(self):
        transcribe_fn = lambda *a, **kw: FakeTranscriptResult("", turns=0)
        envelope, code = tv.transcribe_to_envelope(
            self.audio_path, engine="local", env={}, transcribe_fn=transcribe_fn,
            phonon_transcribe_fn=ok_phonon(""), to_wav_fn=fake_to_wav,
        )
        self.assertEqual(code, 0)
        self.assertTrue(envelope["ok"])
        self.assertEqual(envelope["text"], "")


class TestLocalEngine(TranscribeVoiceTestCase):
    def test_local_passes_whisper_local_and_reconcile_off_and_out_dir(self):
        captured = {}

        def transcribe_fn(audio_path, **kwargs):
            captured.update(kwargs)
            self.assertTrue(os.path.isdir(kwargs["out_dir"]))
            return FakeTranscriptResult("ok")

        tv.transcribe_local(self.audio_path, transcribe_fn=transcribe_fn)
        self.assertEqual(captured["engine"], "whisper_local")
        self.assertEqual(captured["reconcile"], "off")
        self.assertTrue(captured["out_dir"])

    def test_whisper_workers_forced_to_one(self):
        os.environ.pop("TRANSCRIBE_WHISPER_WORKERS", None)
        seen = {}

        def transcribe_fn(audio_path, **kwargs):
            seen["value"] = os.environ.get("TRANSCRIBE_WHISPER_WORKERS")
            return FakeTranscriptResult("ok")

        tv.transcribe_local(self.audio_path, transcribe_fn=transcribe_fn)
        self.assertEqual(seen["value"], "1")

        os.environ["TRANSCRIBE_WHISPER_WORKERS"] = "3"
        try:
            tv.transcribe_local(self.audio_path, transcribe_fn=transcribe_fn)
            self.assertEqual(seen["value"], "3")
        finally:
            os.environ.pop("TRANSCRIBE_WHISPER_WORKERS", None)


class TestCloudEngine(TranscribeVoiceTestCase):
    def test_groq_request_shape(self):
        calls = []

        def post_fn(url, **kwargs):
            calls.append((url, kwargs))
            return {"segments": [{"text": "hi"}]}

        tv.transcribe_cloud(
            "groq", self.audio_path, env={"GROQ_API_KEY": "abc123"}, post_fn=post_fn
        )
        self.assertEqual(len(calls), 1)
        url, kwargs = calls[0]
        self.assertEqual(url, "https://api.groq.com/openai/v1/audio/transcriptions")
        self.assertEqual(kwargs["headers"]["Authorization"], "Bearer abc123")
        self.assertEqual(kwargs["data"]["model"], tv.GROQ_MODEL)
        self.assertEqual(kwargs["data"]["response_format"], "verbose_json")

    def test_deepgram_request_shape(self):
        calls = []

        def post_fn(url, **kwargs):
            calls.append((url, kwargs))
            return {"results": {"utterances": [{"transcript": "hi"}]}}

        tv.transcribe_cloud(
            "deepgram", self.audio_path, env={"DEEPGRAM_API_KEY": "xyz"}, post_fn=post_fn
        )
        url, kwargs = calls[0]
        self.assertEqual(kwargs["headers"]["Authorization"], "Token xyz")
        self.assertEqual(kwargs["params"]["diarize"], "true")
        self.assertEqual(kwargs["params"]["punctuate"], "true")
        self.assertEqual(kwargs["params"]["utterances"], "true")

    def test_real_post_fn_gets_single_deadline_bounded_timeout(self):
        # Regression: deadline_aware_post injects kwargs["timeout"]; the real
        # _make_post_fn post_fn used to pass timeout=... AND **kwargs to
        # requests.post -> "multiple values for keyword argument 'timeout'",
        # failing every real cloud transcription. Drives the public entry
        # point with requests injected via sys.modules (post_fn=None path).
        seen = []

        class FakeResp:
            status_code = 200
            text = ""

            def json(self):
                return {"segments": [{"text": "hi"}]}

        class FakeRequests:
            @staticmethod
            def post(url, **kw):
                seen.append((url, kw))
                return FakeResp()

        budget = 7.0
        self.assertGreater(tv.CLOUD_HTTP_TIMEOUT_S, budget)
        with mock.patch.dict(sys.modules, {"requests": FakeRequests}):
            result = tv.transcribe_cloud(
                "groq",
                self.audio_path,
                env={"GROQ_API_KEY": "abc123"},
                deadline=time.monotonic() + budget,
            )
        self.assertEqual(result["text"], "hi")
        self.assertEqual(len(seen), 1)
        kw = seen[0][1]
        self.assertIn("timeout", kw)
        self.assertGreater(kw["timeout"], 0)
        self.assertLessEqual(kw["timeout"], budget)
        self.assertLess(kw["timeout"], tv.CLOUD_HTTP_TIMEOUT_S)

    def test_cloud_response_without_segments_uses_flat_text(self):
        def post_fn(url, **kwargs):
            return {"text": "flat text here"}

        result = tv.transcribe_cloud(
            "groq", self.audio_path, env={"GROQ_API_KEY": "k"}, post_fn=post_fn
        )
        self.assertEqual(result["text"], "flat text here")

    def test_cloud_single_attempt_semantics(self):
        # Operator ruling 2026-10-27: no same-provider retry inside one
        # attempt — a 500 propagates immediately and the NEXT LADDER PASS is
        # the retry. transcribe_cloud is therefore strictly one request now.
        calls = {"n": 0}

        def post_fn_500_then_ok(url, **kwargs):
            calls["n"] += 1
            if calls["n"] == 1:
                raise FakeHTTPError(500)
            return {"text": "ok"}

        with self.assertRaises(FakeHTTPError):
            tv.transcribe_cloud(
                "groq", self.audio_path, env={"GROQ_API_KEY": "k"}, post_fn=post_fn_500_then_ok
            )
        self.assertEqual(calls["n"], 1)

        result = tv.transcribe_cloud(
            "groq", self.audio_path, env={"GROQ_API_KEY": "k"}, post_fn=post_fn_500_then_ok
        )
        self.assertEqual(result["text"], "ok")

        calls_401 = {"n": 0}

        def post_fn_401(url, **kwargs):
            calls_401["n"] += 1
            raise FakeHTTPError(401)

        with self.assertRaises(tv.CloudAuthError):
            tv.transcribe_cloud(
                "groq", self.audio_path, env={"GROQ_API_KEY": "k"}, post_fn=post_fn_401
            )
        self.assertEqual(calls_401["n"], 1)

    def test_401_classifies_as_cloud_auth(self):
        def post_fn(url, **kwargs):
            raise FakeHTTPError(401)

        with mock.patch.object(tv.time, "sleep"):
            envelope, code = tv.transcribe_to_envelope(
                self.audio_path,
                engine="auto",
                preference="cloud",
                cloud_order=["groq"],
                env={"GROQ_API_KEY": "k"},
                post_fn=post_fn,
            )
        self.assertEqual(code, 1)
        self.assertEqual(envelope["error_code"], "cloud-auth")

    def test_ffmpeg_error_classifies_as_ffmpeg_missing(self):
        def transcribe_fn(*a, **kw):
            raise RuntimeError("ffmpeg not found on PATH")

        envelope, code = tv.transcribe_to_envelope(
            self.audio_path, engine="local", env={}, transcribe_fn=transcribe_fn,
            phonon_transcribe_fn=lambda *a, **kw: [FakeTurn("x")],
            # phonon goes first: its WAV conversion is what reports a missing ffmpeg
            to_wav_fn=lambda *a, **kw: (_ for _ in ()).throw(FileNotFoundError("ffmpeg not found on PATH")),
        )
        self.assertEqual(envelope["error_code"], "ffmpeg-missing")

    def test_oversize_file_rejected_before_post(self):
        calls = []

        def post_fn(url, **kwargs):
            calls.append(1)
            return {"text": "unused"}

        with mock.patch.object(tv.os.path, "getsize", return_value=30 * 1024 * 1024):
            with self.assertRaises(tv.OversizeError) as ctx:
                tv.transcribe_cloud(
                    "groq", self.audio_path, env={"GROQ_API_KEY": "k"}, post_fn=post_fn
                )
        self.assertIn("25 MiB", str(ctx.exception))
        self.assertEqual(calls, [])
        self.assertEqual(tv.classify_error(ctx.exception), "oversize")


class TestNoEngineHelpText(unittest.TestCase):
    def test_no_engine_help_text_leads_with_the_cloud_recipe(self):
        text = tv.NO_ENGINE_HELP
        self.assertIn("console.groq.com/keys", text)
        self.assertIn("GROQ_API_KEY", text)
        self.assertIn("pa svc restart voice-inbox", text)
        self.assertLess(text.index("GROQ_API_KEY"), text.index("pip install"))
        self.assertIn("docs/CONFIGURATION.md", text)
        self.assertIn("docs/TROUBLESHOOTING.md", text)


class TestErrorCodeVocabulary(TranscribeVoiceTestCase):
    def test_every_error_code_is_in_the_closed_vocabulary(self):
        cases = []

        # no-engine
        cases.append(tv.format_error(tv.EngineUnavailable(tv.NO_ENGINE_HELP)))
        # cloud-auth
        cases.append(tv.format_error(tv.CloudAuthError("bad key")))
        # ffmpeg-missing
        cases.append(tv.format_error(RuntimeError("ffmpeg not found on PATH")))
        # oversize
        cases.append(tv.format_error(tv.OversizeError("too big")))
        # missing-file
        cases.append(tv.format_error(FileNotFoundError("nope")))
        # other
        cases.append(tv.format_error(RuntimeError("something else")))

        for envelope in cases:
            self.assertIn("error_code", envelope)
            self.assertIn(envelope["error_code"], tv.ERROR_CODES)


class TestEncoding(TranscribeVoiceTestCase):
    def test_non_ascii_survives_round_trip(self):
        transcribe_fn = lambda *a, **kw: FakeTranscriptResult("\u0928\u092e\u0938\u094d\u0924\u0947 caf\u00e9")
        envelope, code = tv.transcribe_to_envelope(
            self.audio_path, engine="local", env={}, transcribe_fn=transcribe_fn,
            phonon_transcribe_fn=ok_phonon("\u0928\u092e\u0938\u094d\u0924\u0947 caf\u00e9"), to_wav_fn=fake_to_wav,
        )
        dumped = json.dumps(envelope, ensure_ascii=False)
        parsed = json.loads(dumped)
        self.assertEqual(parsed["text"], "\u0928\u092e\u0938\u094d\u0924\u0947 caf\u00e9")


class TestMaxCharsDefault(TranscribeVoiceTestCase):
    def test_max_chars_default_is_40000_not_4000(self):
        transcribe_fn = lambda *a, **kw: FakeTranscriptResult("y" * 45000)
        envelope, code = tv.transcribe_to_envelope(
            self.audio_path, engine="local", env={}, transcribe_fn=transcribe_fn,
            phonon_transcribe_fn=lambda *a, **kw: [FakeTurn("y" * 45000)],
            to_wav_fn=fake_to_wav,
        )
        self.assertEqual(len(envelope["text"]), tv.DEFAULT_MAX_CHARS)
        self.assertEqual(tv.DEFAULT_MAX_CHARS, 40000)
        self.assertTrue(envelope["truncated"])

        transcribe_fn2 = lambda *a, **kw: FakeTranscriptResult("z" * 30000)
        envelope2, code2 = tv.transcribe_to_envelope(
            self.audio_path, engine="local", env={}, transcribe_fn=transcribe_fn2,
            phonon_transcribe_fn=lambda *a, **kw: [FakeTurn("z" * 30000)],
            to_wav_fn=fake_to_wav,
        )
        self.assertEqual(len(envelope2["text"]), 30000)
        self.assertFalse(envelope2["truncated"])


class FakeClock:
    """Deterministic stand-in for time.monotonic() -- advances only when
    told to (by a sleep_fn), so retry/deadline math is exactly reproducible."""

    def __init__(self, start=0.0):
        self.now = start

    def __call__(self):
        return self.now

    def advance(self, seconds):
        self.now += seconds


class TestErrorPrecedence(TranscribeVoiceTestCase):
    def test_cloud_auth_beats_local_import_error(self):
        def post_fn(url, **kwargs):
            raise FakeHTTPError(401)

        def transcribe_fn(*a, **kw):
            raise ImportError("no transcription package")

        def phonon_fn(*a, **kw):
            raise ImportError("no transcription package")

        envelope, code = tv.transcribe_to_envelope(
            self.audio_path,
            engine="auto",
            preference="auto",
            cloud_order=["groq"],
            env={"GROQ_API_KEY": "k"},
            post_fn=post_fn,
            transcribe_fn=transcribe_fn,
            phonon_transcribe_fn=phonon_fn,
            to_wav_fn=fake_to_wav,
        )
        self.assertEqual(code, 1)
        self.assertEqual(envelope["error_code"], "cloud-auth")
        # A 401 is deterministic: groq is dead for this call after ONE
        # attempt — passes 2..5 are skipped, not retried.
        self.assertEqual(len(envelope["attempts"]), 3)
        self.assertEqual(envelope["attempts"][0], {"engine": "groq", "error_code": "cloud-auth", "error_type": "CloudAuthError"})
        self.assertEqual(envelope["attempts"][1], {"engine": "phonon_local", "error_code": "no-engine", "error_type": "EngineUnavailable"})
        self.assertEqual(envelope["attempts"][2], {"engine": "whisper_local", "error_code": "no-engine", "error_type": "EngineUnavailable"})

    def test_ties_break_to_earliest_attempt(self):
        def post_fn(url, **kwargs):
            if "groq" in url:
                raise RuntimeError("groq broke")
            raise RuntimeError("openai broke")

        envelope, code = tv.transcribe_to_envelope(
            self.audio_path,
            engine="auto",
            preference="cloud",
            cloud_order=["groq", "openai"],
            env={"GROQ_API_KEY": "k", "OPENAI_API_KEY": "k"},
            post_fn=post_fn,
        )
        self.assertEqual(code, 1)
        self.assertEqual(envelope["error"], "groq broke")
        self.assertEqual(envelope["error_code"], "other")
        # Transient class: 5 passes × 2 providers = 10 recorded attempts,
        # alternating groq/openai.
        self.assertEqual(
            [a["engine"] for a in envelope["attempts"]],
            ["groq", "openai"] * tv.CLOUD_ATTEMPTS_PER_PROVIDER,
        )

    def test_import_error_rewrite_is_unconditional_even_when_local_is_not_the_only_attempt(self):
        # Before this fix, an ImportError only became EngineUnavailable when
        # local was the SOLE plan entry; now it always does, and the priority
        # table (not the plan shape) decides what gets reported.
        def post_fn(url, **kwargs):
            raise RuntimeError("cloud down, not auth-related")

        def transcribe_fn(*a, **kw):
            raise ImportError("transcription package missing")

        def phonon_transcribe_fn(*a, **kw):
            raise ImportError("transcription package missing")

        envelope, code = tv.transcribe_to_envelope(
            self.audio_path,
            engine="auto",
            preference="auto",
            cloud_order=["groq"],
            env={"GROQ_API_KEY": "k"},
            post_fn=post_fn,
            transcribe_fn=transcribe_fn,
            phonon_transcribe_fn=phonon_transcribe_fn,
            to_wav_fn=fake_to_wav,
        )
        self.assertEqual(code, 1)
        codes = {a["engine"]: a["error_code"] for a in envelope["attempts"]}
        self.assertEqual(
            codes, {"groq": "other", "phonon_local": "no-engine", "whisper_local": "no-engine"}
        )
        # A generic RuntimeError is transient: groq keeps all 5 passes.
        self.assertEqual(
            [a["engine"] for a in envelope["attempts"]],
            ["groq"] * tv.CLOUD_ATTEMPTS_PER_PROVIDER + ["phonon_local", "whisper_local"],
        )
        # "no-engine" outranks "other" in _ERROR_CODE_PRIORITY.
        self.assertEqual(envelope["error_code"], "no-engine")


class PhononUnavailable(RuntimeError):
    """Stand-in with the exact class NAME the transcription package uses; the
    script matches by name, never by import."""


class TestPhononEngine(TranscribeVoiceTestCase):
    def _fakes(self, phonon, whisper):
        """Returns injection kwargs: each side is either an exception instance
        (raised) or a text (returned). Phonon uses the backend seam
        (path, duration_s) -> turns; whisper uses the pipeline seam."""
        def phonon_fn(audio_path, duration_s, **kwargs):
            if isinstance(phonon, BaseException):
                raise phonon
            return [FakeTurn(phonon)] if phonon else []

        def whisper_fn(audio_path, **kwargs):
            if isinstance(whisper, BaseException):
                raise whisper
            return FakeTranscriptResult(whisper)

        return {
            "phonon_transcribe_fn": phonon_fn,
            "transcribe_fn": whisper_fn,
            "to_wav_fn": fake_to_wav,
        }

    def test_engine_phonon_selects_phonon_local(self):
        seen = []

        def recorder(audio_path, duration_s, **kwargs):
            seen.append(audio_path)
            return [FakeTurn("phonon text")]

        code, out = self.run_capturing_stdout(
            [self.audio_path, "--engine", "phonon"], env={},
            phonon_transcribe_fn=recorder, to_wav_fn=fake_to_wav,
        )
        envelope = json.loads(out)
        self.assertEqual(code, 0)
        self.assertEqual(len(seen), 1)
        self.assertTrue(seen[0].endswith(".wav"), "phonon backend must receive the WAV, not the webm")
        self.assertEqual(envelope["engine"], "phonon_local")
        self.assertEqual(envelope["engine_reason"], "explicit --engine phonon")

    def test_engine_preference_phonon_never_attempts_cloud(self):
        calls = []

        def post_fn(url, **kwargs):
            calls.append(url)
            return {"text": "unused"}

        env = {"GROQ_API_KEY": "k", "OPENAI_API_KEY": "k", "DEEPGRAM_API_KEY": "k"}
        code, out = self.run_capturing_stdout(
            [self.audio_path, "--engine-preference", "phonon"],
            env=env,
            post_fn=post_fn,
            **self._fakes("hi", "unused"),
        )
        envelope = json.loads(out)
        self.assertEqual(code, 0)
        self.assertEqual(calls, [])
        self.assertEqual(envelope["engine"], "phonon_local")
        self.assertEqual(envelope["engine_reason"], "engine_preference=phonon; cloud never attempted")

    def test_default_tail_phonon_not_installed_falls_to_whisper(self):
        envelope, code = tv.transcribe_to_envelope(
            self.audio_path,
            engine="auto",
            preference="auto",
            env={},
            **self._fakes(PhononUnavailable("no fermion"), "whisper text"),
        )
        self.assertEqual(code, 0)
        self.assertTrue(envelope["ok"])
        self.assertEqual(envelope["engine"], "whisper_local")
        self.assertEqual(envelope["fallback_from"], "phonon_local")
        self.assertEqual(envelope["engine_reason"], "no cloud API key configured; used local Whisper")

    def test_default_tail_neither_installed_reports_general_help(self):
        envelope, code = tv.transcribe_to_envelope(
            self.audio_path,
            engine="auto",
            preference="auto",
            env={},
            **self._fakes(PhononUnavailable("no fermion"), ImportError("no pkg")),
        )
        self.assertEqual(code, 1)
        self.assertFalse(envelope["ok"])
        self.assertEqual(envelope["error"], tv.NO_ENGINE_HELP)
        self.assertNotEqual(envelope["error"], tv.PHONON_HELP)
        self.assertEqual(envelope["error_code"], "no-engine")
        self.assertEqual(
            envelope["attempts"],
            [{"engine": "whisper_local", "error_code": "no-engine", "error_type": "EngineUnavailable"}],
        )

    def test_explicit_phonon_not_installed_reports_phonon_help(self):
        envelope, code = tv.transcribe_to_envelope(
            self.audio_path,
            engine="phonon",
            env={},
            **self._fakes(PhononUnavailable("no fermion"), "unused"),
        )
        self.assertEqual(code, 1)
        self.assertFalse(envelope["ok"])
        self.assertEqual(envelope["error"], tv.PHONON_HELP)
        self.assertEqual(envelope["error_code"], "no-engine")
        self.assertEqual(
            envelope["attempts"],
            [{"engine": "phonon_local", "error_code": "no-engine", "error_type": "EngineUnavailable"}],
        )

    def test_unavailable_phonon_does_not_mask_real_whisper_failure(self):
        envelope, code = tv.transcribe_to_envelope(
            self.audio_path,
            engine="auto",
            preference="auto",
            env={},
            **self._fakes(PhononUnavailable("no fermion"), RuntimeError("whisper broke")),
        )
        self.assertEqual(code, 1)
        self.assertEqual(envelope["error_code"], "other")
        self.assertEqual(envelope["error"], "whisper broke")

    def test_phonon_runtime_failure_falls_through_to_whisper(self):
        envelope, code = tv.transcribe_to_envelope(
            self.audio_path,
            engine="auto",
            preference="auto",
            env={},
            **self._fakes(RuntimeError("fermion exploded"), "whisper text"),
        )
        self.assertEqual(code, 0)
        self.assertTrue(envelope["ok"])
        self.assertEqual(envelope["engine"], "whisper_local")
        self.assertEqual(envelope["fallback_from"], "phonon_local")

    def test_phonon_never_sees_a_webm(self):
        """Regression for WP-16: the local phonon path must hand a WAV to the
        backend — the pipeline's ogg re-encode is what libsndfile rejects."""
        audio = make_isolated_audio(self, name="audio.webm")
        seen = []
        converted = []

        def recorder(wav_path, duration_s, **kwargs):
            seen.append(wav_path)
            return [FakeTurn("ok")]

        def to_wav(path, work_dir):
            converted.append(path)
            return os.path.join(work_dir, "audio.wav")

        envelope, code = tv.transcribe_to_envelope(
            audio, engine="auto", preference="auto", env={},
            phonon_transcribe_fn=recorder, to_wav_fn=to_wav,
        )
        self.assertEqual(code, 0)
        self.assertEqual(converted, [audio], "the ORIGINAL file is what gets converted")
        self.assertTrue(seen[0].endswith(".wav"))
        self.assertFalse(seen[0].endswith(".webm"))

    def test_engine_reason_cases(self):
        cases = [
            (("phonon_local", "auto", "auto", ["phonon_local", "whisper_local"]),
             "no cloud API key configured; used Phonon-2"),
            (("phonon_local", "auto", "auto", ["groq", "phonon_local", "whisper_local"]),
             "cloud candidates failed; fell back to Phonon-2"),
            (("whisper_local", "local", "auto", ["phonon_local", "whisper_local"]),
             "engine_preference=local; cloud never attempted"),
        ]
        for args, expected in cases:
            with self.subTest(args=args):
                self.assertEqual(tv._engine_reason(*args), expected)

    def test_transcribe_local_passes_phonon_engine(self):
        captured = {}

        def recorder(audio_path, duration_s, **kwargs):
            captured["path"] = audio_path
            return [FakeTurn("ok")]

        result = tv.transcribe_local(
            self.audio_path, engine="phonon_local",
            phonon_transcribe_fn=recorder, to_wav_fn=fake_to_wav,
        )
        self.assertTrue(captured["path"].endswith(".wav"))
        self.assertEqual(result["engine"], "phonon_local")

    def test_parser_accepts_phonon_and_rejects_phonon_local_preference(self):
        parser = tv.build_parser()
        self.assertEqual(parser.parse_args(["a.oga", "--engine", "phonon"]).engine, "phonon")
        self.assertEqual(parser.parse_args(["a.oga", "--engine", "phonon_local"]).engine, "phonon_local")
        self.assertEqual(
            parser.parse_args(["a.oga", "--engine-preference", "phonon"]).engine_preference, "phonon"
        )
        with contextlib.redirect_stderr(io.StringIO()):
            with self.assertRaises(SystemExit):
                parser.parse_args(["a.oga", "--engine-preference", "phonon_local"])


class TestCloudPassPolicy(TranscribeVoiceTestCase):
    """The 2026-10-27 operator policy: up to CLOUD_ATTEMPTS_PER_PROVIDER passes
    over the live providers; one failure advances to the next provider
    immediately; deterministically dead providers are never re-attempted; a
    provider starved of budget records skipped_budget."""

    def test_transient_failure_runs_all_passes_and_advances_between(self):
        audio = make_isolated_audio(self)
        calls = []

        def post_fn(url, **kwargs):
            calls.append(url)
            raise TimeoutError("request timed out")

        env = {"GROQ_API_KEY": "k", "OPENAI_API_KEY": "k"}
        envelope, code = tv.transcribe_to_envelope(
            audio,
            engine="cloud",
            cloud_order=["groq", "openai"],
            env=env,
            post_fn=post_fn,
        )
        self.assertEqual(code, 1)
        # 5 passes, each provider tried once per pass, alternating.
        providers = ["groq" if "groq" in u else "openai" for u in calls]
        self.assertEqual(
            providers, ["groq", "openai"] * tv.CLOUD_ATTEMPTS_PER_PROVIDER
        )
        self.assertEqual(
            [a["engine"] for a in envelope["attempts"]],
            ["groq", "openai"] * tv.CLOUD_ATTEMPTS_PER_PROVIDER,
        )

    def test_transient_failure_succeeds_on_a_later_pass(self):
        audio = make_isolated_audio(self)
        calls = {"n": 0}

        def post_fn(url, **kwargs):
            calls["n"] += 1
            if "groq" in url and calls["n"] <= 1:
                # Pass 1 groq fails; openai fails too (always). Pass 2 groq
                # succeeds — the retry is a new pass, not a same-pass retry.
                raise TimeoutError("request timed out")
            if "groq" in url:
                return {"text": "groq pass-2 text"}
            raise TimeoutError("openai always down")

        env = {"GROQ_API_KEY": "k", "OPENAI_API_KEY": "k"}
        envelope, code = tv.transcribe_to_envelope(
            audio, engine="cloud", cloud_order=["groq", "openai"],
            env=env, post_fn=post_fn,
        )
        self.assertEqual(code, 0)
        self.assertEqual(envelope["engine"], "groq")
        self.assertEqual(envelope["text"], "groq pass-2 text")
        self.assertEqual(calls["n"], 3)  # groq, openai (pass1) + groq (pass2)

    def test_deterministic_failure_never_reattempted(self):
        audio = make_isolated_audio(self)
        calls = []

        def post_fn(url, **kwargs):
            calls.append(url)
            if "groq" in url:
                raise FakeHTTPError(401)
            raise TimeoutError("openai down")

        env = {"GROQ_API_KEY": "k", "OPENAI_API_KEY": "k"}
        envelope, code = tv.transcribe_to_envelope(
            audio, engine="cloud", cloud_order=["groq", "openai"],
            env=env, post_fn=post_fn,
        )
        self.assertEqual(code, 1)
        groq_calls = [u for u in calls if "groq" in u]
        self.assertEqual(len(groq_calls), 1, "a 401 must not be retried on later passes")
        records = []
        with open(tv.sidecar_path_for(audio), encoding="utf-8") as fh:
            records = [json.loads(l) for l in fh if l.strip()]
        skips = [r for r in records if r.get("outcome") == "skipped_dead"]
        self.assertTrue(skips, "expected a skipped_dead sidecar record")
        self.assertEqual(skips[0]["provider"], "groq")

    def test_other_4xx_is_deterministic_too(self):
        for status in (400, 404, 422):
            with self.subTest(status=status):
                self.assertTrue(
                    tv._provider_dead_for_call(tv.CloudHTTPError(status, "bad request"))
                )

    def test_transient_classes_are_not_dead(self):
        for exc in (
            TimeoutError("t"),
            FakeHTTPError(429),
            FakeHTTPError(500),
            RuntimeError("SSLEOFError(8, '[SSL: UNEXPECTED_EOF_WHILE_READING]')"),
            ConnectionResetError("reset"),
        ):
            self.assertFalse(tv._provider_dead_for_call(exc), exc)

    def test_budget_starvation_records_skipped_budget_not_timeout(self):
        audio = make_isolated_audio(self)

        def post_fn(url, **kwargs):
            if "groq" in url:
                # Each groq attempt eats ~1 s, draining the shared budget so
                # openai (and later groq passes) starve.
                time.sleep(1.0)
                raise TimeoutError("slow then dead")
            raise TimeoutError("openai never reached")

        with mock.patch.object(tv, "cloud_budget_s", return_value=2.0):
            envelope, code = tv.transcribe_to_envelope(
                audio, engine="cloud", cloud_order=["groq", "openai"],
                env={"GROQ_API_KEY": "k", "OPENAI_API_KEY": "k"},
                post_fn=post_fn,
            )
        self.assertEqual(code, 1)
        records = []
        with open(tv.sidecar_path_for(audio), encoding="utf-8") as fh:
            records = [json.loads(l) for l in fh if l.strip()]
        outcomes = [(r["provider"], r["outcome"]) for r in records]
        self.assertIn(("openai", "skipped_budget"), outcomes)
        self.assertNotIn(("openai", "timeout"), outcomes,
                         "a starved provider must not masquerade as a real timeout")

    def test_keyless_provider_never_appears_on_any_pass(self):
        audio = make_isolated_audio(self)
        calls = []

        def post_fn(url, **kwargs):
            calls.append(url)
            raise TimeoutError("down")

        env = {"GROQ_API_KEY": "k"}  # openai keyless
        envelope, code = tv.transcribe_to_envelope(
            audio, engine="auto", cloud_order=["groq", "openai"],
            env=env, post_fn=post_fn, transcribe_fn=lambda *a, **k: FakeTranscriptResult("x"),
            phonon_transcribe_fn=ok_phonon("x"), to_wav_fn=fake_to_wav,
        )
        self.assertEqual(code, 0)
        # groq's endpoint contains "/openai/v1/" — match the real openai host.
        self.assertFalse(any("api.openai.com" in u for u in calls))
        records = []
        with open(tv.sidecar_path_for(audio), encoding="utf-8") as fh:
            records = [json.loads(l) for l in fh if l.strip()]
        self.assertEqual(
            [r["outcome"] for r in records if r["provider"] == "openai"],
            ["skipped_no_key"],
        )

    def test_attempts_bounded_when_only_one_provider(self):
        calls = {"n": 0}

        def post_fn(url, **kwargs):
            calls["n"] += 1
            raise TimeoutError("down")

        envelope, code = tv.transcribe_to_envelope(
            self.audio_path, engine="groq",
            env={"GROQ_API_KEY": "k"}, post_fn=post_fn,
        )
        self.assertEqual(code, 1)
        self.assertEqual(calls["n"], tv.CLOUD_ATTEMPTS_PER_PROVIDER)

    def test_cloud_budget_shared_across_providers_in_one_envelope_call(self):
        seen_deadlines = []

        def spy(provider, audio_path, **kwargs):
            seen_deadlines.append(kwargs.get("deadline"))
            raise RuntimeError("boom")

        with mock.patch.object(tv, "transcribe_cloud", side_effect=spy):
            tv.transcribe_to_envelope(
                self.audio_path,
                engine="auto",
                preference="cloud",
                cloud_order=["groq", "openai"],
                env={"GROQ_API_KEY": "k", "OPENAI_API_KEY": "k"},
            )

        # 5 passes x 2 providers; every deadline inside the shared window.
        self.assertEqual(len(seen_deadlines), 2 * tv.CLOUD_ATTEMPTS_PER_PROVIDER)
        now = time.monotonic()
        for dl in seen_deadlines:
            self.assertIsNotNone(dl)
            self.assertGreater(dl, now)
            self.assertLessEqual(dl, now + tv.CLOUD_TOTAL_BUDGET_S)

    def test_call_once_deadline_guards_and_auth_wrap(self):
        def attempt():
            self.fail("attempt_fn must never be called once the deadline has passed")

        with self.assertRaises(TimeoutError):
            tv._call_once(attempt, deadline=-1.0)

        def bad():
            raise FakeHTTPError(401)

        with self.assertRaises(tv.CloudAuthError):
            tv._call_once(bad, deadline=None)

        def flaky():
            raise FakeHTTPError(500)

        with self.assertRaises(FakeHTTPError):
            tv._call_once(flaky, deadline=None)

    def test_budget_fits_spawn_ceiling(self):
        # The whole cloud tier's worst-case spend must stay inside the bot's
        # PA_VOICE_TRANSCRIBE_TIMEOUT_MS default (600 s) with margin.
        self.assertLessEqual(tv.CLOUD_TOTAL_BUDGET_CAP_S, 450.0)
        self.assertLess(tv.CLOUD_TOTAL_BUDGET_CAP_S, 600.0)
        self.assertEqual(tv.CLOUD_ATTEMPTS_PER_PROVIDER, 5)

    def test_requests_import_runs_before_the_cloud_budget_window(self):
        """Regression (2026-11-24 vi-da4f8313ae96): `import requests` used to
        run inside the first provider's transcribe_cloud call — inside its
        slice and the shared budget — so a pre-request stall (AV/load) was
        recorded as that provider's attempt_n=0 'timeout' and starved every
        fallback. The import is now warmed in transcribe_to_envelope before
        cloud_deadline is set."""
        import builtins
        events = []
        real_import = builtins.__import__

        def spy_import(name, globals=None, locals=None, fromlist=(), level=0):
            events.append(("import", name))
            return real_import(name, globals, locals, fromlist, level)

        real_cloud = tv.transcribe_cloud

        def spy_cloud(*args, **kwargs):
            events.append(("cloud", None))
            return real_cloud(*args, **kwargs)

        audio = make_isolated_audio(self)

        def post_fn(url, **kwargs):
            return {"text": "ok"}

        with mock.patch.object(builtins, "__import__", spy_import), mock.patch.object(
            tv, "transcribe_cloud", spy_cloud
        ):
            envelope, code = tv.transcribe_to_envelope(
                audio,
                engine="cloud",
                cloud_order=["groq"],
                env={"GROQ_API_KEY": "k"},
                post_fn=post_fn,
            )
        self.assertEqual(code, 0)
        req = [i for i, e in enumerate(events) if e == ("import", "requests")]
        cloud = [i for i, e in enumerate(events) if e[0] == "cloud"]
        self.assertTrue(req, "expected a requests import during the envelope run")
        self.assertTrue(cloud)
        self.assertLess(req[0], cloud[0])


class TestSkippedNoKeyScope(TranscribeVoiceTestCase):
    """skipped_no_key sidecar lines are emitted only when a cloud provider
    was actually a candidate -- never for a local-only plan (false cloud
    evidence the TS tail would otherwise render on a local-Whisper stall)."""

    def _sidecar_records(self, audio_path):
        path = tv.sidecar_path_for(audio_path)
        if not os.path.exists(path):
            return []
        with open(path, encoding="utf-8") as fh:
            return [json.loads(line) for line in fh if line.strip()]

    def test_local_only_plan_emits_no_skipped_no_key_lines(self):
        audio = make_isolated_audio(self)
        transcribe_fn = lambda *a, **kw: FakeTranscriptResult("hello")
        envelope, code = tv.transcribe_to_envelope(
            audio,
            engine="auto",
            preference="auto",
            cloud_order=["groq", "openai", "deepgram"],
            env={},
            transcribe_fn=transcribe_fn,
            phonon_transcribe_fn=ok_phonon("hello"), to_wav_fn=fake_to_wav,
        )
        self.assertEqual(code, 0)
        outcomes = [r.get("outcome") for r in self._sidecar_records(audio)]
        self.assertNotIn("skipped_no_key", outcomes)

    def test_explicit_local_with_keys_configured_emits_no_skipped_lines(self):
        audio = make_isolated_audio(self)
        transcribe_fn = lambda *a, **kw: FakeTranscriptResult("hello")
        env = {"GROQ_API_KEY": "k", "OPENAI_API_KEY": "k", "DEEPGRAM_API_KEY": "k"}
        envelope, code = tv.transcribe_to_envelope(
            audio,
            engine="auto",
            preference="local",
            cloud_order=["groq", "openai", "deepgram"],
            env=env,
            transcribe_fn=transcribe_fn,
            phonon_transcribe_fn=ok_phonon("hello"), to_wav_fn=fake_to_wav,
        )
        self.assertEqual(code, 0)
        outcomes = [r.get("outcome") for r in self._sidecar_records(audio)]
        self.assertNotIn("skipped_no_key", outcomes)

    def test_cloud_plan_still_records_keyless_providers_as_skipped(self):
        # Guard against over-correction: with a cloud candidate in the plan,
        # keyless providers are still explained.
        audio = make_isolated_audio(self)

        def post_fn(url, **kwargs):
            raise RuntimeError("cloud down")

        envelope, code = tv.transcribe_to_envelope(
            audio,
            engine="auto",
            preference="cloud",
            cloud_order=["groq", "openai"],
            env={"GROQ_API_KEY": "k"},
            post_fn=post_fn,
        )
        self.assertEqual(code, 1)
        records = self._sidecar_records(audio)
        skipped = [r for r in records if r.get("outcome") == "skipped_no_key"]
        self.assertEqual([r["provider"] for r in skipped], ["openai"])

    def test_no_engine_error_still_records_the_keyless_provider(self):
        # The EngineUnavailable handler only fires for cloud-requested
        # configs, so its skipped_no_key lines are accurate evidence.
        audio = make_isolated_audio(self)
        envelope, code = tv.transcribe_to_envelope(
            audio,
            engine="groq",
            cloud_order=["groq", "openai", "deepgram"],
            env={},
        )
        self.assertEqual(code, 1)
        self.assertEqual(envelope["error_code"], "no-engine")
        records = self._sidecar_records(audio)
        self.assertEqual(
            [(r["provider"], r["outcome"]) for r in records],
            [("groq", "skipped_no_key")],
        )


class TestVanishedFileSidecarNote(TranscribeVoiceTestCase):
    """os.path.getsize's FileNotFoundError inside transcribe_cloud (the file
    vanished mid-run) gets an accurate sidecar note -- note text only, the
    outcome stays http_error and classification is untouched."""

    def test_getsize_file_not_found_writes_accurate_note(self):
        # Same isolated dir, name never created: the file "vanished".
        gone = make_isolated_audio(self) + ".gone.oga"

        def post_fn(url, **kwargs):
            self.fail("no HTTP attempt runs when the file is already gone")

        with self.assertRaises(FileNotFoundError):
            tv.transcribe_cloud("groq", gone, env={"GROQ_API_KEY": "k"}, post_fn=post_fn)

        with open(tv.sidecar_path_for(gone), encoding="utf-8") as fh:
            records = [json.loads(line) for line in fh if line.strip()]
        self.assertEqual(len(records), 1)
        self.assertEqual(records[0]["provider"], "groq")
        self.assertEqual(records[0]["attempt_n"], 0)
        self.assertEqual(records[0]["outcome"], "http_error")
        self.assertIsNone(records[0]["status"])
        self.assertEqual(records[0]["note"], "file vanished mid-run")

    def test_vanished_file_classification_is_unchanged(self):
        # Control-flow pin: the note change must not move the envelope code.
        self.assertEqual(
            tv._sidecar_outcome_for_exc(FileNotFoundError("gone.oga")),
            ("http_error", None, "file vanished mid-run"),
        )
        self.assertEqual(tv.classify_error(FileNotFoundError("gone.oga")), "missing-file")


class TestMakePostFn(unittest.TestCase):
    class _FakeResp:
        def __init__(self, status_code, text="", body=None):
            self.status_code = status_code
            self.text = text
            self._body = body or {}

        def json(self):
            return self._body

    def test_uses_injected_requests_module_and_the_new_timeout_constant(self):
        calls = []

        class FakeRequests:
            def post(self, url, **kwargs):
                calls.append((url, kwargs))
                return TestMakePostFn._FakeResp(200, body={"text": "hi"})

        post_fn = tv._make_post_fn(FakeRequests())
        result = post_fn("http://x", data={"a": 1})
        self.assertEqual(result, {"text": "hi"})
        self.assertEqual(calls[0][1]["timeout"], tv.CLOUD_HTTP_TIMEOUT_S)
        self.assertEqual(tv.CLOUD_HTTP_TIMEOUT_S, 45.0)

    def test_raises_cloud_http_error_on_4xx(self):
        class FakeRequests:
            def post(self, url, **kwargs):
                return TestMakePostFn._FakeResp(404, text="not found")

        post_fn = tv._make_post_fn(FakeRequests())
        with self.assertRaises(tv.CloudHTTPError) as ctx:
            post_fn("http://x")
        self.assertEqual(ctx.exception.status_code, 404)

    def test_explicit_timeout_s_overrides_the_default_constant(self):
        calls = []

        class FakeRequests:
            def post(self, url, **kwargs):
                calls.append(kwargs)
                return TestMakePostFn._FakeResp(200, body={"text": "hi"})

        post_fn = tv._make_post_fn(FakeRequests(), timeout_s=120.0)
        post_fn("http://x")
        self.assertEqual(calls[0]["timeout"], 120.0)


class TestScaledCloudBudget(unittest.TestCase):
    def test_cloud_budget_flat_then_linear_then_capped(self):
        self.assertEqual(tv.cloud_budget_s(0), 180.0)
        self.assertEqual(tv.cloud_budget_s(299), 180.0)
        self.assertEqual(tv.cloud_budget_s(300), 180.0)
        self.assertEqual(tv.cloud_budget_s(600), 450.0)  # 180 + 1.0 * 300 -> capped
        self.assertEqual(tv.cloud_budget_s(400), 280.0)
        self.assertEqual(tv.cloud_budget_s(9000), 450.0)  # cap
        self.assertEqual(tv.cloud_budget_s(-5), 180.0)  # negatives clamp to the floor

    def test_cloud_http_timeout_flat_then_linear_then_capped(self):
        self.assertEqual(tv.cloud_http_timeout_s(0), 45.0)
        self.assertEqual(tv.cloud_http_timeout_s(300), 45.0)
        self.assertEqual(tv.cloud_http_timeout_s(600), 195.0)  # 45 + 0.5 * 300
        self.assertEqual(tv.cloud_http_timeout_s(9000), 300.0)  # cap
        self.assertEqual(tv.cloud_http_timeout_s(-5), 45.0)

    def test_estimated_duration_from_file_size_never_raises(self):
        path = make_temp_audio_file(16)
        try:
            est = tv._estimated_duration_s(path)
            self.assertGreater(est, 0)
            self.assertLess(est, 1.0)
        finally:
            os.remove(path)
        self.assertEqual(tv._estimated_duration_s(os.path.join("no", "such", "file.oga")), 0.0)

    def test_envelope_threads_scaled_budget_and_timeout_into_transcribe_cloud(self):
        seen = {}

        def spy(provider, audio_path, **kwargs):
            seen.update(kwargs)
            raise RuntimeError("boom")  # end the single groq attempt

        path = make_temp_audio_file(6 * 1024 * 1024)  # est ~= 2097 s -> both capped
        self.addCleanup(lambda: os.path.exists(path) and os.remove(path))
        before = time.monotonic()
        with mock.patch.object(tv, "transcribe_cloud", side_effect=spy):
            envelope, code = tv.transcribe_to_envelope(
                path, engine="groq", env={"GROQ_API_KEY": "k"}
            )

        self.assertEqual(code, 1)
        # Per-attempt slice caps the timeout at PA_TRANSCRIBE_PROVIDER_MAX_S
        # (90 s) even when the note's scaled request timeout is larger.
        self.assertAlmostEqual(seen["http_timeout_s"], 90.0)
        # The same slice bounds the deadline: 5 passes of one provider, each
        # capped at min(90, remaining_budget * 5 / attempts_left) = 90 on
        # pass 1 (instant failures leave the budget untouched).
        self.assertLessEqual(abs(seen["deadline"] - (before + 90.0)), 2.0)


class TestWhitespaceApiKeys(TranscribeVoiceTestCase):
    def test_whitespace_only_key_is_not_configured_for_explicit_engine(self):
        with self.assertRaises(tv.EngineUnavailable):
            tv.resolve_plan("groq", "auto", ["groq"], {"GROQ_API_KEY": "   "})

    def test_available_list_excludes_whitespace_only_keys(self):
        env = {"GROQ_API_KEY": "  ", "OPENAI_API_KEY": "real-key"}
        plan = tv.resolve_plan("cloud", "auto", ["groq", "openai"], env)
        self.assertEqual(plan, ["openai"])

    def test_transmitted_key_is_stripped(self):
        calls = []

        def post_fn(url, **kwargs):
            calls.append(kwargs["headers"]["Authorization"])
            return {"text": "hi"}

        tv.transcribe_cloud(
            "groq", self.audio_path, env={"GROQ_API_KEY": "  abc123  "}, post_fn=post_fn
        )
        self.assertEqual(calls[0], "Bearer abc123")


class TestDeepgramSizeGuard(TranscribeVoiceTestCase):
    def test_deepgram_oversize_rejected_before_post(self):
        calls = []

        def post_fn(url, **kwargs):
            calls.append(1)
            return {"results": {"utterances": []}}

        with mock.patch.object(tv.os.path, "getsize", return_value=3 * tv.GiB):
            with self.assertRaises(tv.OversizeError) as ctx:
                tv.transcribe_cloud(
                    "deepgram", self.audio_path, env={"DEEPGRAM_API_KEY": "k"}, post_fn=post_fn
                )
        self.assertIn("2 GiB", str(ctx.exception))
        self.assertEqual(calls, [])
        self.assertEqual(tv.classify_error(ctx.exception), "oversize")

    def test_deepgram_under_ceiling_is_not_rejected(self):
        def post_fn(url, **kwargs):
            return {"results": {"utterances": []}}

        with mock.patch.object(tv.os.path, "getsize", return_value=30 * tv.MiB):
            tv.transcribe_cloud(
                "deepgram", self.audio_path, env={"DEEPGRAM_API_KEY": "k"}, post_fn=post_fn
            )  # should not raise


class TestFfmpegMisclassification(unittest.TestCase):
    def test_ffmpeg_mentioned_in_cloud_error_body_is_not_ffmpeg_missing(self):
        exc = tv.CloudHTTPError(400, "our ffmpeg-based pipeline could not decode this file")
        self.assertEqual(tv.classify_error(exc), "other")

    def test_posix_missing_ffmpeg_file_not_found_classifies_as_ffmpeg_missing(self):
        exc = FileNotFoundError("[Errno 2] No such file or directory: 'ffmpeg'")
        self.assertEqual(tv.classify_error(exc), "ffmpeg-missing")

    def test_generic_file_not_found_still_classifies_as_missing_file(self):
        exc = FileNotFoundError("No such audio file: /tmp/gone.oga")
        self.assertEqual(tv.classify_error(exc), "missing-file")

    def test_cloud_http_error_401_classifies_cloud_auth_never_text_sniffed(self):
        exc = tv.CloudHTTPError(401, "unauthorized, ffmpeg mentioned here too")
        self.assertEqual(tv.classify_error(exc), "cloud-auth")


class TestUploadPart(unittest.TestCase):
    def test_openai_oga_normalized_to_ogg(self):
        filename, mime = tv._upload_part("openai", "/tmp/foo.oga")
        self.assertEqual(filename, "foo.ogg")
        self.assertEqual(mime, "audio/ogg")

    def test_openai_opus_normalized_to_ogg(self):
        filename, mime = tv._upload_part("openai", "/tmp/bar.opus")
        self.assertEqual(filename, "bar.ogg")
        self.assertEqual(mime, "audio/ogg")

    def test_groq_oga_normalized_to_ogg(self):
        filename, mime = tv._upload_part("groq", "/tmp/foo.oga")
        self.assertEqual(filename, "foo.ogg")
        self.assertEqual(mime, "audio/ogg")

    def test_groq_opus_normalized_to_ogg(self):
        filename, mime = tv._upload_part("groq", "/tmp/bar.opus")
        self.assertEqual(filename, "bar.ogg")
        self.assertEqual(mime, "audio/ogg")

    def test_mp4_mime_recognized(self):
        filename, mime = tv._upload_part("groq", "/tmp/clip.mp4")
        self.assertEqual(filename, "clip.mp4")
        self.assertEqual(mime, "audio/mp4")

    def test_unknown_extension_falls_back_to_octet_stream(self):
        filename, mime = tv._upload_part("groq", "/tmp/clip.xyz")
        self.assertEqual(mime, "application/octet-stream")


class TestLanguageThreading(TranscribeVoiceTestCase):
    def test_groq_language_uses_iso_part_before_region(self):
        calls = []

        def post_fn(url, **kwargs):
            calls.append(kwargs["data"].get("language"))
            return {"text": "hi"}

        tv.transcribe_cloud(
            "groq", self.audio_path, env={"GROQ_API_KEY": "k"}, post_fn=post_fn, language="en-US"
        )
        self.assertEqual(calls[0], "en")

    def test_openai_language_uses_iso_part_before_region(self):
        calls = []

        def post_fn(url, **kwargs):
            calls.append(kwargs["data"].get("language"))
            return {"text": "hi"}

        tv.transcribe_cloud(
            "openai", self.audio_path, env={"OPENAI_API_KEY": "k"}, post_fn=post_fn, language="hi-IN"
        )
        self.assertEqual(calls[0], "hi")

    def test_deepgram_language_is_region_qualified(self):
        calls = []

        def post_fn(url, **kwargs):
            calls.append(kwargs["params"].get("language"))
            return {"results": {"utterances": []}}

        tv.transcribe_cloud(
            "deepgram", self.audio_path, env={"DEEPGRAM_API_KEY": "k"}, post_fn=post_fn, language="en-US"
        )
        self.assertEqual(calls[0], "en-US")

    def test_language_key_omitted_when_not_set(self):
        calls = []

        def post_fn(url, **kwargs):
            calls.append(kwargs["data"])
            return {"text": "hi"}

        tv.transcribe_cloud("groq", self.audio_path, env={"GROQ_API_KEY": "k"}, post_fn=post_fn)
        self.assertNotIn("language", calls[0])

    def test_local_language_hint_still_threaded(self):
        captured = {}

        def transcribe_fn(audio_path, **kwargs):
            captured.update(kwargs)
            return FakeTranscriptResult("ok")

        tv.transcribe_local(self.audio_path, language="fr", transcribe_fn=transcribe_fn)
        self.assertEqual(captured["language_hint"], "fr")


class TestNonEnglishShortClipRetry(TranscribeVoiceTestCase):
    """2026-10-13 voice-inbox incident: short English notes came back as Greek
    ("Χαίρε, πάμε τώρα.") and Icelandic ("Það er gott nú."). Fixtures mirror that
    sweep's shape: strongly non-English garble vs clean English."""

    GARBLED = ["Χαίρε, πάμε τώρα.", "Það er gott nú.", "Þa er gott nú."]
    CLEAN = [
        "See, Dovena.", "Where are we now?", "If no.", "Thank you.", "Yes, yes, yes, yes.",
        "Also what is 44 ABC?", "Where are we on this?", "No, I am said send it.",
        "Will it auto report here?", "What about the other one from the list?",
    ]

    def _sidecar_lines(self, audio):
        with open(tv.sidecar_path_for(audio), encoding="utf-8") as fh:
            return [json.loads(line) for line in fh if line.strip()]

    def test_detector_flags_garbled_and_passes_clean(self):
        for text in self.GARBLED:
            self.assertTrue(tv.looks_non_english(text), text)
        for text in self.CLEAN:
            self.assertFalse(tv.looks_non_english(text), text)

    def test_greek_short_clip_retries_on_full_model_and_keeps_english(self):
        audio = make_isolated_audio(self)
        calls = []

        def post_fn(url, **kwargs):
            calls.append(dict(kwargs["data"]))
            if len(calls) == 1:
                return {"text": " Χαίρε, πάμε τώρα.", "duration": 1.32}
            return {"text": " See you, Dovena.", "duration": 1.32}

        result = tv.transcribe_cloud(
            "groq", audio, env={"GROQ_API_KEY": "k"}, post_fn=post_fn, language="en"
        )
        self.assertEqual(result["text"], " See you, Dovena.")
        self.assertEqual([c["model"] for c in calls], ["whisper-large-v3-turbo", "whisper-large-v3"])
        self.assertEqual(calls[1]["language"], "en")
        lines = self._sidecar_lines(audio)
        self.assertEqual([l["outcome"] for l in lines], ["ok", "ok"])
        self.assertEqual(lines[1]["retry"], "non_english")
        self.assertEqual(lines[1]["note"], "non-english retry (whisper-large-v3): accepted")
        self.assertNotIn("Dovena", json.dumps(lines))

    def test_envelope_carries_retried_text(self):
        audio = make_isolated_audio(self)
        replies = iter([{"text": "Þa er gott nú.", "duration": 1.86}, {"text": "Where are we now?", "duration": 1.86}])
        envelope, code = tv.transcribe_to_envelope(
            audio, engine="groq", language="en", env={"GROQ_API_KEY": "k"},
            post_fn=lambda url, **kw: next(replies),
        )
        self.assertEqual(code, 0)
        self.assertEqual(envelope["text"], "Where are we now?")

    def test_retry_that_is_no_better_keeps_first(self):
        audio = make_isolated_audio(self)
        replies = iter([{"text": "Þa er gott nú.", "duration": 1.86}, {"text": "Það er gott nú.", "duration": 1.86}])
        result = tv.transcribe_cloud(
            "groq", audio, env={"GROQ_API_KEY": "k"}, post_fn=lambda url, **kw: next(replies), language="en"
        )
        self.assertEqual(result["text"], "Þa er gott nú.")
        self.assertIn("kept first", self._sidecar_lines(audio)[-1]["note"])

    def test_retry_failure_keeps_first_and_is_logged(self):
        audio = make_isolated_audio(self)
        calls = []

        def post_fn(url, **kwargs):
            calls.append(1)
            if len(calls) == 1:
                return {"text": "Χαίρε, πάμε τώρα.", "duration": 1.32}
            raise FakeHTTPError(400)

        result = tv.transcribe_cloud("groq", audio, env={"GROQ_API_KEY": "k"}, post_fn=post_fn, language="en")
        self.assertEqual(result["text"], "Χαίρε, πάμε τώρα.")
        last = self._sidecar_lines(audio)[-1]
        self.assertEqual(last["outcome"], "ok")
        self.assertEqual(last["note"], "non-english retry (whisper-large-v3) failed: HTTP 400; kept first")

    def test_no_retry_for_clean_english_long_clip_or_non_english_target(self):
        cases = [
            ("en", {"text": "Where are we on this?", "duration": 2.88}),
            ("en", {"text": "Χαίρε, πάμε τώρα.", "duration": 60.0}),
            (None, {"text": "Χαίρε, πάμε τώρα.", "duration": 1.32}),
            ("hi-IN", {"text": "अभी बताओ।", "duration": 1.32}),
        ]
        for language, reply in cases:
            calls = []

            def post_fn(url, **kwargs):
                calls.append(1)
                return reply

            tv.transcribe_cloud(
                "groq", self.audio_path, env={"GROQ_API_KEY": "k"}, post_fn=post_fn, language=language
            )
            self.assertEqual(len(calls), 1, (language, reply))


class TestSpeakerLabels(TranscribeVoiceTestCase):
    def test_single_speaker_deepgram_output_byte_identical_to_today(self):
        def post_fn(url, **kwargs):
            return {"results": {"utterances": [{"transcript": "hello"}, {"transcript": "world"}]}}

        result = tv.transcribe_cloud(
            "deepgram", self.audio_path, env={"DEEPGRAM_API_KEY": "k"}, post_fn=post_fn
        )
        self.assertEqual(result["text"], "hello world")
        self.assertEqual(result["speakers"], 1)

    def test_multi_speaker_deepgram_output_gets_labelled_lines(self):
        def post_fn(url, **kwargs):
            return {
                "results": {
                    "utterances": [
                        {"transcript": "hi there", "speaker": 0},
                        {"transcript": "hello back", "speaker": 1},
                        {"transcript": "how are you", "speaker": 0},
                    ]
                }
            }

        result = tv.transcribe_cloud(
            "deepgram", self.audio_path, env={"DEEPGRAM_API_KEY": "k"}, post_fn=post_fn
        )
        self.assertEqual(
            result["text"],
            "Speaker 1: hi there\nSpeaker 2: hello back\nSpeaker 1: how are you",
        )
        self.assertEqual(result["speakers"], 2)

    def test_groq_openai_local_always_report_one_speaker(self):
        def post_fn(url, **kwargs):
            return {"text": "hi"}

        result = tv.transcribe_cloud("groq", self.audio_path, env={"GROQ_API_KEY": "k"}, post_fn=post_fn)
        self.assertEqual(result["speakers"], 1)

        transcribe_fn = lambda *a, **kw: FakeTranscriptResult("hi")
        local_result = tv.transcribe_local(self.audio_path, transcribe_fn=transcribe_fn)
        self.assertEqual(local_result["speakers"], 1)

    def test_envelope_carries_speakers_field(self):
        def post_fn(url, **kwargs):
            return {
                "results": {
                    "utterances": [
                        {"transcript": "hi", "speaker": 0},
                        {"transcript": "yo", "speaker": 1},
                    ]
                }
            }

        envelope, code = tv.transcribe_to_envelope(
            self.audio_path,
            engine="deepgram",
            env={"DEEPGRAM_API_KEY": "k"},
            post_fn=post_fn,
        )
        self.assertEqual(code, 0)
        self.assertEqual(envelope["speakers"], 2)


class TestDurationParsing(TranscribeVoiceTestCase):
    def test_groq_duration_parsed_from_verbose_json(self):
        def post_fn(url, **kwargs):
            return {"text": "hi", "duration": 12.5}

        result = tv.transcribe_cloud("groq", self.audio_path, env={"GROQ_API_KEY": "k"}, post_fn=post_fn)
        self.assertEqual(result["duration_s"], 12.5)

    def test_deepgram_duration_parsed_from_metadata(self):
        def post_fn(url, **kwargs):
            return {"results": {"metadata": {"duration": 30.0}, "utterances": []}}

        result = tv.transcribe_cloud(
            "deepgram", self.audio_path, env={"DEEPGRAM_API_KEY": "k"}, post_fn=post_fn
        )
        self.assertEqual(result["duration_s"], 30.0)

    def test_duration_absent_is_none_not_an_error(self):
        def post_fn(url, **kwargs):
            return {"text": "hi"}

        result = tv.transcribe_cloud("groq", self.audio_path, env={"GROQ_API_KEY": "k"}, post_fn=post_fn)
        self.assertIsNone(result["duration_s"])

    def test_local_duration_none_when_result_lacks_it(self):
        transcribe_fn = lambda *a, **kw: FakeTranscriptResult("hi")
        result = tv.transcribe_local(self.audio_path, transcribe_fn=transcribe_fn)
        self.assertIsNone(result["duration_s"])

    def test_local_duration_used_when_result_exposes_it(self):
        class ResultWithDuration(FakeTranscriptResult):
            def __init__(self, text):
                super().__init__(text)
                self.duration_s = 42.0

        transcribe_fn = lambda *a, **kw: ResultWithDuration("hi")
        result = tv.transcribe_local(self.audio_path, transcribe_fn=transcribe_fn)
        self.assertEqual(result["duration_s"], 42.0)


class TestUnknownCloudOrderEntry(unittest.TestCase):
    def test_unknown_cloud_order_entry_warns_and_drops(self):
        with self.assertLogs(level="WARNING") as cm:
            plan = tv.resolve_plan("cloud", "auto", ["groq", "bogus"], {"GROQ_API_KEY": "k"})
        self.assertEqual(plan, ["groq"])
        self.assertTrue(any("bogus" in msg for msg in cm.output))

    def test_all_unknown_cloud_order_entries_falls_back_to_no_engine(self):
        with self.assertLogs(level="WARNING"):
            with self.assertRaises(tv.EngineUnavailable):
                tv.resolve_plan("cloud", "auto", ["bogus1", "bogus2"], {})


class TestNoEngineHelpNoTodoPlaceholder(unittest.TestCase):
    def test_no_engine_help_contains_no_todo_placeholder(self):
        self.assertNotIn("TODO", tv.NO_ENGINE_HELP)

    def test_no_engine_help_still_offers_the_editable_install_recipe(self):
        self.assertIn("pip install -e <path to your", tv.NO_ENGINE_HELP)


class TestPerProviderCeiling(TranscribeVoiceTestCase):
    """Tests for per-provider ceiling (DD WP-14): no single provider attempt
    may use more than a fixed share of the overall attempt budget."""

    def _sidecar_records(self, audio_path):
        path = tv.sidecar_path_for(audio_path)
        if not os.path.exists(path):
            return []
        with open(path, encoding="utf-8") as fh:
            return [json.loads(line) for line in fh if line.strip()]

    def test_hung_provider_hits_ceiling_and_chain_continues(self):
        """A fake groq post_fn that sleeps past the ceiling; the run must call
        deepgram with a non-trivial budget and succeed, and the attempts file
        shows groq timeout then deepgram ok."""
        audio = make_isolated_audio(self, size_bytes=100 * 1024)  # ~33s estimated

        groq_started = []
        deepgram_called = []

        def post_fn(url, **kwargs):
            timeout = kwargs.get("timeout", 45.0)
            if "groq" in url:
                groq_started.append(time.monotonic())
                # Simulate a hung request that would exceed the timeout.
                # The deadline-aware wrapper will inject a timeout based on the
                # per-provider ceiling. We respect it by raising TimeoutError.
                time.sleep(0.05)
                raise TimeoutError("request timed out")
            if "openai" in url:
                # Also timeout to force fallthrough to deepgram
                time.sleep(0.05)
                raise TimeoutError("request timed out")
            if "deepgram" in url:
                deepgram_called.append(time.monotonic())
                return {"results": {"utterances": [{"transcript": "deepgram ok"}]}}
            raise RuntimeError(f"unexpected provider in url: {url}")

        env = {
            "GROQ_API_KEY": "k",
            "OPENAI_API_KEY": "k",
            "DEEPGRAM_API_KEY": "k",
        }
        envelope, code = tv.transcribe_to_envelope(
            audio,
            engine="cloud",
            preference="cloud",
            cloud_order=["groq", "openai", "deepgram"],
            env=env,
            post_fn=post_fn,
        )

        # Should succeed via deepgram
        self.assertEqual(code, 0, f"envelope: {envelope}")
        self.assertTrue(envelope["ok"])
        self.assertEqual(envelope["engine"], "deepgram")
        self.assertEqual(envelope["text"], "deepgram ok")

        # Sidecar should show groq timeout then deepgram ok
        records = self._sidecar_records(audio)
        outcomes = [(r["provider"], r["outcome"]) for r in records]
        self.assertIn(("groq", "timeout"), outcomes)
        self.assertIn(("deepgram", "ok"), outcomes)
        # groq timeout should come before deepgram ok
        groq_idx = next(i for i, (p, o) in enumerate(outcomes) if p == "groq" and o == "timeout")
        deepgram_idx = next(i for i, (p, o) in enumerate(outcomes) if p == "deepgram" and o == "ok")
        self.assertLess(groq_idx, deepgram_idx)

    def test_normal_fast_groq_success_unchanged(self):
        """A normal fast groq success is unchanged by the ceiling logic."""
        audio = make_isolated_audio(self, size_bytes=100 * 1024)

        calls = []

        def post_fn(url, **kwargs):
            calls.append(url)
            return {"text": "fast groq ok"}

        env = {"GROQ_API_KEY": "k", "OPENAI_API_KEY": "k", "DEEPGRAM_API_KEY": "k"}
        envelope, code = tv.transcribe_to_envelope(
            audio,
            engine="cloud",
            preference="cloud",
            cloud_order=["groq", "openai", "deepgram"],
            env=env,
            post_fn=post_fn,
        )

        self.assertEqual(code, 0)
        self.assertTrue(envelope["ok"])
        self.assertEqual(envelope["engine"], "groq")
        self.assertEqual(envelope["text"], "fast groq ok")
        self.assertEqual(len(calls), 1)
        self.assertIn("groq", calls[0])

    def test_total_wall_time_stays_inside_overall_budget(self):
        """The total wall time of a multi-provider attempt stays inside the
        overall budget even when a provider hits its ceiling."""
        audio = make_isolated_audio(self, size_bytes=100 * 1024)

        # Groq hits timeout; deepgram succeeds fast
        def post_fn(url, **kwargs):
            timeout = kwargs.get("timeout", 45.0)
            if "groq" in url:
                time.sleep(0.05)
                raise TimeoutError("request timed out")
            if "deepgram" in url:
                return {"results": {"utterances": [{"transcript": "ok"}]}}
            if "openai" in url:
                return {"text": "openai ok"}
            raise RuntimeError(f"unexpected: {url}")

        env = {"GROQ_API_KEY": "k", "OPENAI_API_KEY": "k", "DEEPGRAM_API_KEY": "k"}
        start = time.monotonic()
        envelope, code = tv.transcribe_to_envelope(
            audio,
            engine="cloud",
            preference="cloud",
            cloud_order=["groq", "openai", "deepgram"],
            env=env,
            post_fn=post_fn,
        )
        elapsed = time.monotonic() - start

        self.assertEqual(code, 0)
        self.assertTrue(envelope["ok"])
        # ~34 s estimated audio -> flat 180 s budget tier. With fair-share
        # slices the whole ladder finishes far under that.
        self.assertLess(elapsed, 120, f"total elapsed {elapsed:.1f}s exceeded overall budget")


    def test_hung_first_provider_is_abandoned_at_its_slice_wallclock(self):
        """2026-11-18 prod incident: requests' timeout is per-socket-op, so a
        stalled TLS connection ran one groq attempt 205-291 s against a <=90 s
        slice and starved deepgram. The slice must bound WALL-CLOCK time."""
        import threading

        audio = make_isolated_audio(self)
        release = threading.Event()
        self.addCleanup(release.set)
        block_s = 15.0

        def post_fn(url, **kwargs):
            if "groq" in url:
                release.wait(block_s)  # a connection that never answers
                raise RuntimeError("late SSLEOFError after the slice")
            return {"text": "deepgram-ish second provider text"}

        start = time.monotonic()
        with mock.patch.object(tv, "cloud_budget_s", return_value=20.0),                 mock.patch.object(tv, "PA_TRANSCRIBE_PROVIDER_MAX_S", 2.0):
            envelope, code = tv.transcribe_to_envelope(
                audio, engine="cloud", cloud_order=["groq", "openai"],
                env={"GROQ_API_KEY": "k", "OPENAI_API_KEY": "k"},
                post_fn=post_fn,
            )
        elapsed = time.monotonic() - start

        self.assertEqual(code, 0)
        self.assertTrue(envelope["ok"])
        self.assertEqual(envelope["engine"], "openai")
        self.assertLess(elapsed, 8.0, f"hung provider held the run {elapsed:.1f}s")
        with open(tv.sidecar_path_for(audio), encoding="utf-8") as fh:
            records = [json.loads(l) for l in fh if l.strip()]
        first = records[0]
        self.assertEqual((first["provider"], first["outcome"]), ("groq", "timeout"))
        self.assertGreaterEqual(first["latency_ms"], 1500)
        self.assertLess(first["latency_ms"], 4000, "latency must track the slice, not the hang")
        self.assertEqual(records[1]["provider"], "openai")
        self.assertEqual(records[1]["outcome"], "ok")

class TestDeepgramKeywords(TranscribeVoiceTestCase):
    """2026-11-24: deepgram nova-2 (the fallback engine) garbled the operator's
    proper nouns ("Qorvandia" -> "Qorvila", "Dusnevi" -> "Dusajni") while groq
    was stalled. The canonical-name corpus now rides the deepgram `keywords`
    query param. All tests offline: tmp corpus files, injected post_fn."""

    KILL_SWITCH = "PA_TRANSCRIBE_DEEPGRAM_KEYWORDS"

    def setUp(self):
        super().setUp()
        # Fresh cache + injectable corpus path for every test.
        self._cache_patch = mock.patch.object(tv, "_deepgram_keywords_cache", None)
        self._cache_patch.start()
        self.addCleanup(self._cache_patch.stop)
        fd, path = tempfile.mkstemp(suffix=".json", prefix="pa_voice_corpus_")
        os.close(fd)
        self.corpus_path = path
        self._path_patch = mock.patch.object(tv, "_NAME_CORPUS_PATH", Path(path))
        self._path_patch.start()
        self.addCleanup(self._path_patch.stop)
        self.addCleanup(lambda: os.path.exists(path) and os.remove(path))

    def _write_corpus(self, payload):
        with open(self.corpus_path, "w", encoding="utf-8") as fh:
            fh.write(payload if isinstance(payload, str) else json.dumps(payload))

    def test_missing_corpus_yields_empty_list_and_never_raises(self):
        os.remove(self.corpus_path)
        self.assertEqual(tv.load_deepgram_keywords({}), [])

    def test_corrupt_corpus_yields_empty_list(self):
        self._write_corpus("{not json at all")
        self.assertEqual(tv.load_deepgram_keywords({}), [])

    def test_wrong_schema_version_yields_empty_list(self):
        self._write_corpus({"v": 2, "names": ["Qorvandia"]})
        self.assertEqual(tv.load_deepgram_keywords({}), [])

    def test_non_string_or_empty_names_fail_validation(self):
        self._write_corpus({"v": 1, "names": ["Qorvandia", ""]})
        self.assertEqual(tv.load_deepgram_keywords({}), [])
        self._write_corpus({"v": 1, "names": ["Qorvandia", 42]})
        self.assertEqual(tv.load_deepgram_keywords({}), [])

    def test_cap_at_50_keywords(self):
        self._write_corpus({"v": 1, "names": [f"Name{i}" for i in range(60)]})
        keywords = tv.load_deepgram_keywords({})
        self.assertEqual(len(keywords), 50)
        self.assertEqual(keywords, [f"Name{i}" for i in range(50)])

    def test_kill_switch_env_returns_empty_list(self):
        self._write_corpus({"v": 1, "names": ["Qorvandia"]})
        for value in ("off", "0", "false"):
            self.assertEqual(
                tv.load_deepgram_keywords({self.KILL_SWITCH: value}), [], value
            )

    def test_kill_switch_reads_os_environ_when_env_is_none(self):
        self._write_corpus({"v": 1, "names": ["Qorvandia"]})
        with mock.patch.dict(os.environ, {self.KILL_SWITCH: "off"}):
            self.assertEqual(tv.load_deepgram_keywords(), [])

    def test_real_deepgram_branch_carries_keywords_param(self):
        # Wiring: the deepgram branch injects the loaded keywords into params
        # (requests encodes a list value as repeated keywords=... params).
        self._write_corpus({"v": 1, "names": ["Qorvandia", "Dusnevi", "Tavrek Volmir"]})
        captured = {}

        def post_fn(url, **kwargs):
            captured.update(kwargs)
            return {"results": {"utterances": []}}

        env = {"DEEPGRAM_API_KEY": "x"}
        tv.transcribe_cloud("deepgram", self.audio_path, env=env, post_fn=post_fn)
        self.assertEqual(
            captured["params"]["keywords"], ["Qorvandia", "Dusnevi", "Tavrek Volmir"]
        )
        # Nothing else in the request shape changed.
        self.assertEqual(captured["params"]["model"], tv.DEEPGRAM_MODEL)
        self.assertEqual(captured["params"]["diarize"], "true")

    def test_deepgram_branch_omits_keywords_under_kill_switch(self):
        self._write_corpus({"v": 1, "names": ["Qorvandia"]})
        captured = {}

        def post_fn(url, **kwargs):
            captured.update(kwargs)
            return {"results": {"utterances": []}}

        env = {"DEEPGRAM_API_KEY": "x", self.KILL_SWITCH: "off"}
        tv.transcribe_cloud("deepgram", self.audio_path, env=env, post_fn=post_fn)
        self.assertNotIn("keywords", captured["params"])

    def test_groq_branch_never_carries_keywords(self):
        # The keywords vocabulary is deepgram-only.
        self._write_corpus({"v": 1, "names": ["Qorvandia"]})
        captured = {}

        def post_fn(url, **kwargs):
            captured.update(kwargs)
            return {"text": "hi"}

        tv.transcribe_cloud("groq", self.audio_path, env={"GROQ_API_KEY": "x"}, post_fn=post_fn)
        self.assertNotIn("keywords", captured.get("data", {}))


if __name__ == "__main__":
    unittest.main()
