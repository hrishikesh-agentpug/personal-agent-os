import os
import sys
import unittest

# Helper runs the arm script as a subprocess.
# (Import the script under test first so the helper can locate it.)
SCRIPT_PATH = os.path.abspath(
    os.path.join(os.path.dirname(__file__), '..', 'arm-background-tasks.ps1')
)

# Only consumed by the Windows-only tests below; .get keeps module import portable.
ACCOUNT = os.environ.get('COMPUTERNAME', '') + '\\' + os.environ.get('USERNAME', '')


def run_arm(*args, input_text=''):
    """Run the arm-background-tasks.ps1 PowerShell script and return (exit_code, stdout)."""
    import subprocess
    cmd = [
        'powershell.exe',
        '-NoProfile',
        '-ExecutionPolicy', 'Bypass',
        '-File', SCRIPT_PATH,
    ] + list(args)
    result = subprocess.run(
        cmd,
        capture_output=True,
        text=True,
        timeout=60,
        input=input_text,
    )
    return result.returncode, result.stdout


class TestArmBackgroundTasks(unittest.TestCase):
    @unittest.skipUnless(sys.platform == 'win32', 'Windows-only tests')
    def test_ab1_dry_run_comma_separated(self):
        """AB1 -TaskName A-1,B-2 -DryRun -> exit 0, stdout lines exactly PLAN A-1 account=... PLAN B-2 account=..."""
        exit_code, stdout = run_arm('-TaskName', 'A-1,B-2', '-DryRun')
        self.assertEqual(exit_code, 0, f"expected exit 0, got {exit_code}\nstdout: {stdout!r}")
        lines = [l for l in stdout.splitlines() if l.strip()]
        self.assertEqual(lines, ['PLAN A-1 account=' + ACCOUNT, 'PLAN B-2 account=' + ACCOUNT])

    @unittest.skipUnless(sys.platform == 'win32', 'Windows-only tests')
    def test_ab2_dry_run_spaced_name(self):
        """AB2 -TaskName " C-3 " -DryRun -> exit 0, exactly PLAN C-3 account=..."""
        exit_code, stdout = run_arm('-TaskName', ' C-3 ', '-DryRun')
        self.assertEqual(exit_code, 0, f"expected exit 0, got {exit_code}\nstdout: {stdout!r}")
        lines = [l for l in stdout.splitlines() if l.strip()]
        self.assertEqual(lines, ['PLAN C-3 account=' + ACCOUNT])

    @unittest.skipUnless(sys.platform == 'win32', 'Windows-only tests')
    def test_ab3_no_task_name(self):
        """AB3 -TaskName "," -DryRun -> exit 2, FAILED: no task name given"""
        exit_code, stdout = run_arm('-TaskName', ',', '-DryRun')
        self.assertEqual(exit_code, 2, f"expected exit 2, got {exit_code}\nstdout: {stdout!r}")
        self.assertIn('FAILED: no task name given', stdout)

    @unittest.skipUnless(sys.platform == 'win32', 'Windows-only tests')
    def test_ab4_missing_password(self):
        """AB4 -TaskName PA-ArmTest-never-exists with stdin '' -> exit 2, FAILED: no password on stdin"""
        exit_code, stdout = run_arm('-TaskName', 'PA-ArmTest-never-exists', input_text='')
        self.assertEqual(exit_code, 2, f"expected exit 2, got {exit_code}\nstdout: {stdout!r}")
        self.assertIn('FAILED: no password on stdin', stdout)

    @unittest.skipUnless(sys.platform == 'win32', 'Windows-only tests')
    def test_ab5_script_parses(self):
        """AB5 the script parses: powershell ParseFile -> 0 parse errors"""
        import subprocess
        ps = ("$e=$null; [System.Management.Automation.Language.Parser]::ParseFile("
              "'" + SCRIPT_PATH + "',[ref]$null,[ref]$e) | Out-Null; $e.Count")
        result = subprocess.run(
            ['powershell.exe', '-NoProfile', '-Command', ps],
            capture_output=True, text=True, timeout=60,
        )
        self.assertEqual(result.stdout.strip(), '0', f"parse errors: {result.stdout!r} {result.stderr!r}")

    @unittest.skipUnless(sys.platform == 'win32', 'Windows-only tests')
    def test_ab6_source_pin(self):
        """AB6 source pin (safety, not behaviour): the file text contains neither schtasks nor /rp"""
        with open(SCRIPT_PATH, 'r', encoding='utf8') as f:
            content = f.read()
        self.assertNotIn('schtasks', content, 'script must not contain schtasks')
        self.assertNotIn('/rp', content, 'script must not contain /rp')


if __name__ == '__main__':
    unittest.main()