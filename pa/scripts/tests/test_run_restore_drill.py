#!/usr/bin/env python3
"""Tests for run_restore_drill.py"""
import io
import os
import sys
import json
import gzip
import tarfile
import tempfile
from pathlib import Path
import unittest
from unittest.mock import Mock, patch, MagicMock
from datetime import datetime, timezone, timedelta

# Add scripts dir to path
sys.path.insert(0, str(Path(__file__).resolve().parent.parent))
import run_restore_drill  # noqa: E402


class TestRestoreDrill(unittest.TestCase):
    """Test the restore drill script."""

    def test_decrypt_and_verify_success(self):
        """Test successful decrypt and verify with valid backup."""
        # Create a minimal valid backup blob
        # We'll mock the decrypt function to return a valid tar.gz
        with patch('run_restore_drill.decrypt') as mock_decrypt:
            # Create a mock tar.gz with a valid .env file
            tar_buffer = io.BytesIO()
            with tarfile.open(fileobj=tar_buffer, mode="w") as tar:
                # Add a valid .env file
                env_content = b"TEST_KEY=test_value\nANOTHER_KEY=value\n"
                info = tarfile.TarInfo(name="pa/secrets.env")
                info.size = len(env_content)
                tar.addfile(info, io.BytesIO(env_content))

                # Add a valid JSON file
                json_content = b'{"key": "value"}\n'
                info = tarfile.TarInfo(name="pa/test.json")
                info.size = len(json_content)
                tar.addfile(info, io.BytesIO(json_content))

            tar_bytes = tar_buffer.getvalue()
            gzipped = gzip.compress(tar_bytes)
            mock_decrypt.return_value = gzipped

            # Mock passphrase
            with patch('run_restore_drill._secret', return_value='test_passphrase_16chars'):
                success, errors = run_restore_drill.restore_and_verify(b"dummy_blob")

        assert success is True
        assert len(errors) == 0

    def test_decrypt_failure(self):
        """Test decrypt failure handling."""
        with patch('run_restore_drill.decrypt', side_effect=Exception("wrong passphrase")):
            with patch('run_restore_drill._secret', return_value='test_passphrase_16chars'):
                success, errors = run_restore_drill.restore_and_verify(b"dummy_blob")

        assert success is False
        assert len(errors) == 1
        assert "Decryption failed" in errors[0]

    def test_verify_invalid_env_file(self):
        """Test validation catches malformed .env file."""
        with patch('run_restore_drill.decrypt') as mock_decrypt:
            # Create a tar with an invalid .env (empty key)
            tar_buffer = io.BytesIO()
            with tarfile.open(fileobj=tar_buffer, mode="w") as tar:
                # Invalid env: line with "= value" (empty key)
                env_content = b"=value_without_key\n"
                info = tarfile.TarInfo(name="pa/secrets.env")
                info.size = len(env_content)
                tar.addfile(info, io.BytesIO(env_content))

            tar_bytes = tar_buffer.getvalue()
            gzipped = gzip.compress(tar_bytes)
            mock_decrypt.return_value = gzipped

            with patch('run_restore_drill._secret', return_value='test_passphrase_16chars'):
                success, errors = run_restore_drill.restore_and_verify(b"dummy_blob")

        assert success is False
        assert any("empty key" in e for e in errors)

    def test_verify_invalid_json_file(self):
        """Test validation catches malformed JSON file."""
        with patch('run_restore_drill.decrypt') as mock_decrypt:
            # Create a tar with an invalid JSON
            tar_buffer = io.BytesIO()
            with tarfile.open(fileobj=tar_buffer, mode="w") as tar:
                json_content = b'{"invalid": json missing close brace\n'
                info = tarfile.TarInfo(name="pa/test.json")
                info.size = len(json_content)
                tar.addfile(info, io.BytesIO(json_content))

            tar_bytes = tar_buffer.getvalue()
            gzipped = gzip.compress(tar_bytes)
            mock_decrypt.return_value = gzipped

            with patch('run_restore_drill._secret', return_value='test_passphrase_16chars'):
                success, errors = run_restore_drill.restore_and_verify(b"dummy_blob")

        assert success is False
        assert any("JSON parse error" in e for e in errors)

    def test_verify_invalid_sqlite_file(self):
        """Test validation catches SQLite file without magic header."""
        with patch('run_restore_drill.decrypt') as mock_decrypt:
            # Create a tar with a file claiming to be .db but without magic header
            tar_buffer = io.BytesIO()
            with tarfile.open(fileobj=tar_buffer, mode="w") as tar:
                db_content = b"not a sqlite database"
                info = tarfile.TarInfo(name="pa/test.db")
                info.size = len(db_content)
                tar.addfile(info, io.BytesIO(db_content))

            tar_bytes = tar_buffer.getvalue()
            gzipped = gzip.compress(tar_bytes)
            mock_decrypt.return_value = gzipped

            with patch('run_restore_drill._secret', return_value='test_passphrase_16chars'):
                success, errors = run_restore_drill.restore_and_verify(b"dummy_blob")

        assert success is False
        assert any("missing SQLite magic header" in e for e in errors)

    @patch('run_restore_drill._drive')
    @patch('run_restore_drill._get_or_create_folder')
    @patch('run_restore_drill._secret')
    def test_download_newest_backup(self, mock_secret, mock_folder, mock_drive):
        """Test downloading the newest backup from Drive."""
        # Setup mocks
        mock_secret.return_value = 'test_passphrase_16chars'

        mock_service = Mock()
        mock_drive.return_value = mock_service

        # Mock folder hierarchy
        mock_folder.side_effect = ["root_id", "folder_id"]

        # Mock file list with newest file
        mock_service.files().list().execute.return_value = {
            "files": [
                {
                    "id": "file123",
                    "name": "pa-secrets-20260817T120000Z.pab",
                    "createdTime": "2026-08-17T12:00:00.000Z"
                }
            ]
        }

        # Mock download
        mock_service.files().get_media().execute.return_value = b"dummy_blob_content"

        blob, filename, created_time = run_restore_drill.download_newest_backup()

        assert filename == "pa-secrets-20260817T120000Z.pab"
        assert blob == b"dummy_blob_content"
        assert created_time.isoformat() == "2026-08-17T12:00:00+00:00"

    @patch('run_restore_drill._drive')
    @patch('run_restore_drill._get_or_create_folder')
    @patch('run_restore_drill._secret')
    def test_download_no_backups_found(self, mock_secret, mock_folder, mock_drive):
        """Test handling when no backups exist in Drive."""
        mock_secret.return_value = 'test_passphrase_16chars'
        mock_service = Mock()
        mock_drive.return_value = mock_service
        mock_folder.side_effect = ["root_id", "folder_id"]

        # Empty file list
        mock_service.files().list().execute.return_value = {"files": []}

        with self.assertRaises(RuntimeError) as ctx:
            run_restore_drill.download_newest_backup()
        self.assertRegex(str(ctx.exception), "No pa-secrets-.* backups found")

    @patch('run_restore_drill._drive')
    @patch('run_restore_drill._get_or_create_folder')
    def test_check_fitness_blob_ok(self, mock_folder, mock_drive):
        """Test fitness blob check with valid recent blob."""
        mock_service = Mock()
        mock_drive.return_value = mock_service
        mock_folder.return_value = "root_id"

        # Mock file list with fitness blob
        recent_time = (datetime.now(timezone.utc) - timedelta(days=30)).isoformat()
        mock_service.files().list().execute.return_value = {
            "files": [
                {
                    "id": "fitness123",
                    "name": "pa-fitness-20260817.fab",
                    "createdTime": recent_time
                }
            ]
        }

        # Mock header download
        mock_service.files().get_media().execute.return_value = b"PAFIT\x01"

        result = run_restore_drill.check_fitness_blob()

        assert result["status"] == "ok"
        assert result["filename"] == "pa-fitness-20260817.fab"
        assert result["age_days"] == 30

    @patch('run_restore_drill._drive')
    @patch('run_restore_drill._get_or_create_folder')
    def test_check_fitness_blob_stale(self, mock_folder, mock_drive):
        """Test fitness blob check detects stale (>90 days) blob."""
        mock_service = Mock()
        mock_drive.return_value = mock_service
        mock_folder.return_value = "root_id"

        # Mock file list with old fitness blob
        old_time = (datetime.now(timezone.utc) - timedelta(days=100)).isoformat()
        mock_service.files().list().execute.return_value = {
            "files": [
                {
                    "id": "fitness123",
                    "name": "pa-fitness-20260517.fab",
                    "createdTime": old_time
                }
            ]
        }

        mock_service.files().get_media().execute.return_value = b"PAFIT\x01"

        result = run_restore_drill.check_fitness_blob()

        assert result["status"] == "ok"
        assert result["age_days"] == 100

    @patch('run_restore_drill._drive')
    @patch('run_restore_drill._get_or_create_folder')
    def test_check_fitness_blob_not_found(self, mock_folder, mock_drive):
        """Test fitness blob check when no blob exists."""
        mock_service = Mock()
        mock_drive.return_value = mock_service
        mock_folder.return_value = "root_id"

        # Empty file list
        mock_service.files().list().execute.return_value = {"files": []}

        result = run_restore_drill.check_fitness_blob()

        assert result["status"] == "not_found"

    @patch('run_restore_drill._drive')
    @patch('run_restore_drill._get_or_create_folder')
    def test_check_fitness_blob_invalid_header(self, mock_folder, mock_drive):
        """Test fitness blob check detects invalid header."""
        mock_service = Mock()
        mock_drive.return_value = mock_service
        mock_folder.return_value = "root_id"

        mock_service.files().list().execute.return_value = {
            "files": [
                {
                    "id": "fitness123",
                    "name": "pa-fitness-20260817.fab",
                    "createdTime": datetime.now(timezone.utc).isoformat()
                }
            ]
        }

        # Mock invalid header
        mock_service.files().get_media().execute.return_value = b"INVALID_HEADER"

        result = run_restore_drill.check_fitness_blob()

        assert result["status"] == "invalid_header"
        assert result["filename"] == "pa-fitness-20260817.fab"

    def test_pa_home_respects_env_var(self):
        """Test that PA_HOME environment variable is respected."""
        with patch.dict(os.environ, {"PA_HOME": "C:\\custom_pa_home"}):
            result = run_restore_drill._pa_home()
            assert result == Path("C:\\custom_pa_home")

    def test_pa_home_fallback(self):
        """Test that PA_HOME falls back to ~/.pa when not set."""
        with patch.dict(os.environ, {}, clear=False):
            # Remove PA_HOME if it exists
            original = os.environ.pop("PA_HOME", None)
            try:
                result = run_restore_drill._pa_home()
                assert result == Path.home() / ".pa"
            finally:
                if original:
                    os.environ["PA_HOME"] = original

    def test_secret_loads_from_env(self):
        """Test that _secret loads from environment variable."""
        with patch.dict(os.environ, {"TEST_SECRET": "env_value"}):
            result = run_restore_drill._secret("TEST_SECRET", required=False)
            assert result == "env_value"

    def test_secret_raises_when_missing_and_required(self):
        """_secret with required=True raises when the var is in neither env
        nor a secrets.env file (PA_HOME pointed at an empty temp dir)."""
        with tempfile.TemporaryDirectory() as tmp:
            original_pa_home = os.environ.pop("PA_HOME", None)
            original = os.environ.pop("TEST_SECRET", None)
            os.environ["PA_HOME"] = tmp
            try:
                with self.assertRaises(RuntimeError) as ctx:
                    run_restore_drill._secret("TEST_SECRET", required=True)
                self.assertRegex(str(ctx.exception), "TEST_SECRET not set")
            finally:
                if original:
                    os.environ["TEST_SECRET"] = original
                if original_pa_home:
                    os.environ["PA_HOME"] = original_pa_home
                else:
                    os.environ.pop("PA_HOME", None)

    def test_path_traversal_guard(self):
        """Test that path traversal attacks are blocked."""
        with patch('run_restore_drill.decrypt') as mock_decrypt:
            # Create a tar with a path traversal attempt
            tar_buffer = io.BytesIO()
            with tarfile.open(fileobj=tar_buffer, mode="w") as tar:
                # Try to escape the temp directory
                content = b"malicious content"
                info = tarfile.TarInfo(name="../../../etc/passwd")
                info.size = len(content)
                tar.addfile(info, io.BytesIO(content))

            tar_bytes = tar_buffer.getvalue()
            gzipped = gzip.compress(tar_bytes)
            mock_decrypt.return_value = gzipped

            with patch('run_restore_drill._secret', return_value='test_passphrase_16chars'):
                # Should succeed without extracting the malicious file
                success, errors = run_restore_drill.restore_and_verify(b"dummy_blob")

        # The malicious file should be skipped, so validation passes (no files checked)
        assert success is True
        assert len(errors) == 0


class TestNoDataFilterFallback(unittest.TestCase):
    """Pythons without tarfile.data_filter (e.g. 3.9.6) must still restore safely."""

    def _archive(self):
        buf = io.BytesIO()
        with tarfile.open(fileobj=buf, mode="w") as tar:
            body = b"K=v\n"
            info = tarfile.TarInfo(name="pa/secrets.env")
            info.size = len(body)
            tar.addfile(info, io.BytesIO(body))
            link = tarfile.TarInfo(name="pa/link.env")
            link.type = tarfile.SYMTYPE
            link.linkname = "/etc/passwd"
            tar.addfile(link)
            hard = tarfile.TarInfo(name="pa/hard.env")
            hard.type = tarfile.LNKTYPE
            hard.linkname = "pa/secrets.env"
            tar.addfile(hard)
            esc = tarfile.TarInfo(name="../escape.env")
            esc.size = len(body)
            tar.addfile(esc, io.BytesIO(body))
        return gzip.compress(buf.getvalue())

    def _no_filter(self):
        # Force the fallback branch on any interpreter (tarfile itself needs
        # its own data_filter global on 3.12+, so patch the capability check).
        p = patch('backup_secrets._has_data_filter', return_value=False)
        p.start()
        self.addCleanup(p.stop)

    def test_drill_extracts_regular_files_only_without_filter(self):
        self._no_filter()
        seen = {}

        def capture(out_dir):
            seen["files"] = sorted(
                p.relative_to(out_dir).as_posix() for p in out_dir.rglob("*") if p.is_file() or p.is_symlink()
            )
            seen["escape"] = (out_dir.parent / "escape.env").exists()
            return []

        with patch('run_restore_drill.decrypt', return_value=self._archive()), \
                patch('run_restore_drill._secret', return_value='test_passphrase_16chars'), \
                patch('run_restore_drill.verify_extracted_members', side_effect=capture):
            success, errors = run_restore_drill.restore_and_verify(b"dummy_blob")

        assert success is True, errors
        assert seen["files"] == ["pa/secrets.env"], seen
        assert seen["escape"] is False

    def test_restore_secrets_extracts_regular_files_only_without_filter(self):
        import tempfile
        import restore_secrets
        self._no_filter()
        with tempfile.TemporaryDirectory() as tmp:
            blob = Path(tmp) / "b.bin"
            blob.write_bytes(b"x")
            out = Path(tmp) / "out"
            argv = ["restore_secrets.py", str(blob), str(out)]
            with patch.object(sys, "argv", argv), \
                    patch.dict(os.environ, {"PA_BACKUP_PASSPHRASE": "p" * 16}), \
                    patch('restore_secrets.decrypt', return_value=self._archive()):
                rc = restore_secrets.main()
            found = sorted(p.relative_to(out).as_posix() for p in out.rglob("*") if p.is_file() or p.is_symlink())
            assert rc == 0
            assert found == ["pa/secrets.env"], found
            assert not (Path(tmp) / "escape.env").exists()

    def test_safe_extract_direct_rejects_escapes_and_fixes_unreadable_modes(self):
        import backup_secrets
        self._no_filter()
        body = b"K=v\n"
        buf = io.BytesIO()
        with tarfile.open(fileobj=buf, mode="w") as tar:
            def add_file(name, mode):
                info = tarfile.TarInfo(name=name)
                info.size = len(body)
                info.mode = mode
                tar.addfile(info, io.BytesIO(body))
            add_file("../escape", 0o644)
            add_file("/tmp/abs-escape-member-test", 0o644)
            add_file("pa/locked.env", 0o000)
            d = tarfile.TarInfo(name="pa/lockeddir")
            d.type = tarfile.DIRTYPE
            d.mode = 0o000
            tar.addfile(d)
            add_file("pa/lockeddir/inner.env", 0o000)
        abs_target = Path("/tmp/abs-escape-member-test")
        abs_target.unlink(missing_ok=True)
        with tempfile.TemporaryDirectory() as tmp:
            out = Path(tmp) / "out"
            out.mkdir()
            buf.seek(0)
            results = {}
            with tarfile.open(fileobj=buf, mode="r") as tar:
                for member in tar.getmembers():
                    results[member.name] = backup_secrets.safe_extract(tar, member, out)
            assert results["../escape"] is False
            assert results["/tmp/abs-escape-member-test"] is False
            assert not (Path(tmp) / "escape").exists()
            assert not abs_target.exists()
            locked = out / "pa" / "locked.env"
            inner = out / "pa" / "lockeddir" / "inner.env"
            assert locked.read_bytes() == body
            assert inner.read_bytes() == body
            assert os.stat(locked).st_mode & 0o600 == 0o600
            assert os.stat(out / "pa" / "lockeddir").st_mode & 0o700 == 0o700


class TestDriveFolderParity(unittest.TestCase):
    """The drill must read the exact Drive folders the backup writes."""

    def test_drill_folders_match_backup_secrets(self):
        import backup_secrets
        assert run_restore_drill.DRIVE_ROOT_FOLDER == backup_secrets.DRIVE_ROOT_FOLDER
        assert run_restore_drill.DRIVE_SUB_FOLDER == backup_secrets.DRIVE_SUB_FOLDER


if __name__ == "__main__":
    unittest.main()
