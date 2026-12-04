#!/usr/bin/env python3
"""Parallel DAG driver for free-stack work packages.

Usage: python dag-driver.py <dag.json> <briefs-dir> <done-csv> [--max N]

dag.json maps WP -> {"files": [...], "after": [...]}. A WP becomes READY when every "after" entry is
done (it is in done-csv, or its verify log carries `VERDICT: PASS WP-<id>`). A ready WP starts only
when its files are disjoint from every running WP's files. Each WP runs in its own lane (build, then
verify) via lane-v2.sh, launched detached through WMI so a session restart cannot kill it. A WP whose
lane halts (FAIL/BLOCKED) parks; its dependants never start. The status lines go to lane.status.
"""
import json, os, re, subprocess, sys, time, glob
from pathlib import Path

ROOT = str(Path(__file__).resolve().parents[3])  # repo root, from this file's own location
LOGDIR = f'{ROOT}/scratch/urb-logs'
STATE_FILE = f'{ROOT}/scratch/dag-state.json'  # wp -> [pids]; makes restarts idempotent
STATUS = f'{LOGDIR}/lane.status'
LANE = f'{ROOT}/pa/scripts/free-stack/lane-v2.sh'
BASH = r'D:\Program Files\Git\bin\bash.exe'


def log(msg):
    with open(STATUS, 'a', encoding='utf-8') as f:
        f.write(time.strftime('%H:%M:%S') + f' DAG {msg}\n')


def passed(wp):
    for p in glob.glob(f'{LOGDIR}/run-{wp}-verify-*.log') + [f'{LOGDIR}/{wp}-verify-REPORT.md']:
        try:
            if re.search(rf'VERDICT: PASS WP-{wp}\b', open(p, encoding='utf-8', errors='replace').read()):
                return True
        except OSError:
            pass
    return False


def halted(wp):
    try:
        st = open(STATUS, encoding='utf-8', errors='replace').read()
    except OSError:
        return False
    return re.search(rf'HALT {wp}-(build|verify)\b', st) is not None


def launch(wp, briefs):
    q = f'{ROOT}/scratch/queue-dag-{wp}.txt'
    open(q, 'w').write(f'{wp}-build\n{wp}-verify\n')
    subprocess.run(['powershell', '-NoProfile', '-Command',
                    f"Get-CimInstance Win32_Process | Where-Object {{ $_.CommandLine -like '*{wp}-build.md*' -or $_.CommandLine -like '*{wp}-verify.md*' }} | ForEach-Object {{ Stop-Process -Id $_.ProcessId -Force -ErrorAction SilentlyContinue }}"],
                    capture_output=True, text=True)
    out = subprocess.run(['powershell', '-NoProfile', '-File', f'{ROOT}/pa/scripts/free-stack/launch-lane.ps1',
                          '-Briefs', briefs, '-Queue', q, '-Label', f'dag-{wp}'],
                         capture_output=True, text=True).stdout.strip().splitlines()
    out = out[-1].strip() if out else ''
    return int(out) if out.isdigit() else None


def alive(pid):
    if not pid:
        return False
    out = subprocess.run(['powershell', '-NoProfile', '-Command',
                          f"if (Get-Process -Id {pid} -ErrorAction SilentlyContinue) {{ 'y' }}"],
                         capture_output=True, text=True).stdout.strip()
    return out == 'y'


def _live_build_exists(wp):
    out = subprocess.run(['powershell', '-NoProfile', '-Command',
                          f"if (Get-CimInstance Win32_Process | ? {{ $_.CommandLine -match '{wp}-build' -and $_.Name -in 'kilo.exe','opencode.exe','claude.exe' }}) {{ 'y' }}"],
                         capture_output=True, text=True).stdout.strip()
    return out == 'y'


def _external_pid(wp):
    out = subprocess.run(['powershell', '-NoProfile', '-Command',
                          f"Get-CimInstance Win32_Process | ? {{ $_.CommandLine -match '{wp}-build' -and $_.Name -ne 'powershell.exe' }} | % {{ $_.ProcessId }}"],
                         capture_output=True, text=True).stdout.split()
    return int(out[0]) if out else None


def main():
    dag = json.load(open(sys.argv[1]))
    briefs = sys.argv[2]
    done = set(x for x in sys.argv[3].split(',') if x)
    mx = int(sys.argv[sys.argv.index('--max') + 1]) if '--max' in sys.argv else 6
    external = set(sys.argv[sys.argv.index('--external') + 1].split(',')) if '--external' in sys.argv else set()
    ext_pids = {}
    running = {}
    retry = {}
    last_decision = time.time()
    try:
        running = {w: (v[0] if isinstance(v, list) else v) for w, v in json.load(open(STATE_FILE)).items()}
    except Exception:
        pass

    def save():
        json.dump({w: [v] for w, v in running.items()}, open(STATE_FILE, 'w'))
    log(f'start: {len(dag)} WPs, done={sorted(done)}, max={mx}')
    while True:
        for wp in list(external):
            if passed(wp):
                done.add(wp); external.discard(wp); log(f'{wp} PASSED (external lane)')
            elif halted(wp):
                external.discard(wp); log(f'{wp} external lane died; re-adopting')
        for wp, pid in list(running.items()):
            if passed(wp):
                done.add(wp); del running[wp]; log(f'{wp} PASSED'); save()
            elif halted(wp):
                del running[wp]; log(f'{wp} HALTED — checking for a duplicate-claim block, retrying once'); save()
                retry[wp] = retry.get(wp, 0) + 1
                if retry[wp] == 1 and not passed(wp):
                    pid = launch(wp, briefs)
                    running[wp] = pid; log(f'{wp} relaunched (retry {retry[wp]}) pid={pid}'); save(); continue
            elif not alive(pid):
                del running[wp]; log(f'{wp} lane exited without a PASS — parked'); save()
        parked = {w for w in dag if halted(w)}
        for wp in list(running):
            if not alive(running[wp]) and not _live_build_exists(wp):
                del running[wp]  # truly dead, safe to relaunch
        for wp in dag:
            if wp not in running and wp not in done and _live_build_exists(wp):
                running[wp] = None  # adopted: someone (usually a prior driver) is building it
                save()
                log(f'{wp} adopted an already-running build')
        for wp in [w for w in external if w not in ext_pids]:
            ext_pids[wp] = _external_pid(wp)
        for wp in [w for w in external if w in ext_pids and not alive(ext_pids[w]) and not passed(w) and not halted(w)]:
            ext_pids[wp] = _external_pid(wp)
        pending = [w for w in dag if w not in done and w not in running and w not in parked and w not in external and not _live_build_exists(w)]
        if time.time() - LAST_LOG > 1200 and any(w not in done for w in dag):
            log('CRITICAL: no scheduling decision for 20 min with WPs pending — exiting so the orchestrator notices')
            return
        if not pending and not running:
            log('all reachable WPs finished'); return
        busy = set(f for w in running for f in dag[w]['files'])
        for wp in pending:
            if len(running) >= mx:
                break
            if all(a in done or passed(a) for a in dag[wp]['after']) and not (set(dag[wp]['files']) & busy):
                pid = launch(wp, briefs)
                running[wp] = pid; busy |= set(dag[wp]['files'])
                log(f'{wp} launched pid={pid}'); save()
        time.sleep(60)


if __name__ == '__main__':
    main()
