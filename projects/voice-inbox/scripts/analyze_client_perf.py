#!/usr/bin/env python3
"""Analyse the phone's performance telemetry uploaded by the voice-inbox PWA.

The app (public/app.js, shell v153+) writes `perf {json}` events (level 'perf')
into its diagnostic ring; they reach ~/.pa/voice-inbox/logs/client-logs.jsonl
through POST /api/v1/client-logs. This script reads them back and prints:
snapshot lines, an endpoint table, long-task / slow-tap / render / view-open /
boot summaries, a phone-vs-server-vs-relay comparison when the server logs
exist, and threshold-driven HINTS.

Usage: python scripts/analyze_client_perf.py [--since ISO8601] [--all] [--json]
Python 3 stdlib only. PA_HOME overrides ~/.pa.
"""
import argparse
import glob
import json
import math
import os
import re
import sys
from datetime import datetime, timezone

ASIA_COLOS = {'BOM', 'DEL', 'MAA', 'BLR', 'HYD', 'CCU', 'SIN', 'HKG', 'NRT', 'KIX', 'ICN', 'KUL', 'CGK', 'MNL', 'BKK'}


def pa_home():
    return os.environ.get('PA_HOME') or os.path.join(os.path.expanduser('~'), '.pa')


def logs_dir():
    return os.path.join(pa_home(), 'voice-inbox', 'logs')


def parse_ts(s):
    try:
        return datetime.fromisoformat(str(s).replace('Z', '+00:00')).astimezone(timezone.utc)
    except Exception:
        return None


def norm_path(p):
    """Same normalisation as the app's perfKey(): no origin/prefix/query, ids and tokens masked."""
    p = str(p).split('#')[0].split('?')[0]
    i = p.find('/api/v1')
    if i >= 0:
        p = p[i + 7:]
    p = re.sub(r'/vi-[0-9a-f]{12}(?=/|$)', '/:id', p)
    p = re.sub(r'/[a-z]{1,3}-[0-9a-f]{12}(?=/|$)', '/:id', p)
    p = re.sub(r'/[A-Za-z0-9_-]{20,}(?=/|$)', '/:tok', p)
    return p[:60] or '/'


def client_log_files():
    d = logs_dir()
    files = sorted(glob.glob(os.path.join(d, 'client-logs-*.log')))
    main = os.path.join(d, 'client-logs.jsonl')
    if os.path.exists(main):
        files.append(main)
    return files


def load_snapshots(since, include_all=False):
    """Returns (snapshots, excluded_non_phone). Desktop-browser uploads (wrapper false) are dropped unless include_all."""
    snaps = []
    excluded = 0
    for path in client_log_files():
        try:
            fh = open(path, encoding='utf-8', errors='replace')
        except OSError:
            continue
        with fh:
            for line in fh:
                try:
                    rec = json.loads(line)
                except Exception:
                    continue
                if not isinstance(rec, dict):
                    continue
                phone = rec.get('wrapper') is True
                for ev in rec.get('events') or []:
                    if not isinstance(ev, dict) or ev.get('level') != 'perf':
                        continue
                    msg = str(ev.get('msg', ''))
                    if not msg.startswith('perf '):
                        continue
                    try:
                        data = json.loads(msg[5:])
                    except Exception:
                        continue
                    ts = parse_ts(ev.get('ts')) or parse_ts(rec.get('ts'))
                    if since and ts and ts < since:
                        continue
                    if not phone and not include_all:
                        excluded += 1
                        continue
                    snaps.append({'ts': ts, 'shell': rec.get('shell', ''), 'data': data})
    # the same event can arrive twice (a failed upload retried): de-duplicate on (ts, msg-ish)
    seen, out = set(), []
    for s in sorted(snaps, key=lambda x: x['ts'] or datetime.min.replace(tzinfo=timezone.utc)):
        k = (str(s['ts']), json.dumps(s['data'], sort_keys=True))
        if k not in seen:
            seen.add(k)
            out.append(s)
    return out, excluded


def pctl(vals, q):
    if not vals:
        return None
    s = sorted(vals)
    return s[max(0, math.ceil(q * len(s)) - 1)]


def aggregate(snaps):
    endpoints = {}
    lt = {'n': 0, 'sum': 0, 'max': 0}
    ev = {'n': 0, 'top': []}
    rend = {}
    opens = []
    boot = []
    polls = {'t': 0, 's': 0}
    colo = {}
    window_s = 0
    for s in snaps:
        d = s['data']
        window_s += d.get('w') or 0
        for k, r in (d.get('req') or {}).items():
            e = endpoints.setdefault(k, {'n': 0, 'p50w': 0.0, 'p95': 0, 'max': 0, 'w': {}, 'nc': 0, 'nd': 0, 'jmax': 0})
            n = r.get('n') or 0
            e['n'] += n
            e['p50w'] += (r.get('p50') or 0) * n
            e['p95'] = max(e['p95'], r.get('p95') or 0)
            e['max'] = max(e['max'], r.get('max') or 0)
            e['nc'] += r.get('nc') or 0
            e['nd'] += r.get('nd') or 0
            e['jmax'] = max(e['jmax'], r.get('jmax') or 0)
            for f in ('ttfb50', 'dl50', 'wait50', 'kb50', 'dkb50'):
                a = e['w'].setdefault(f, [0.0, 0])
                a[0] += (r.get(f) or 0) * n
                a[1] += n
        l = d.get('lt') or {}
        lt['n'] += l.get('n') or 0
        lt['sum'] += l.get('sum') or 0
        lt['max'] = max(lt['max'], l.get('max') or 0)
        e2 = d.get('ev') or {}
        ev['n'] += e2.get('n') or 0
        ev['top'].extend(e2.get('top') or [])
        for k, r in (d.get('rend') or {}).items():
            a = rend.setdefault(k, {'n': 0, 'sum': 0, 'max': 0, 'nodes': 0, 'tasks': 0})
            a['n'] += r.get('n') or 0
            a['sum'] += r.get('sum') or 0
            a['max'] = max(a['max'], r.get('max') or 0)
            a['nodes'] = max(a['nodes'], r.get('nodes') or 0)
            a['tasks'] = max(a['tasks'], r.get('tasks') or 0)
        opens.extend(d.get('open') or [])
        if d.get('nav') or d.get('bootList') is not None or d.get('fcp') is not None:
            boot.append({'nav': d.get('nav'), 'fcp': d.get('fcp'), 'bootList': d.get('bootList'), 'sw': d.get('sw')})
        p = d.get('poll') or {}
        polls['t'] += p.get('t') or 0
        polls['s'] += p.get('s') or 0
        for k, v in (d.get('colo') or {}).items():
            colo[k] = colo.get(k, 0) + v
    table = {}
    for k, e in endpoints.items():
        row = {'n': e['n'], 'p50': round(e['p50w'] / e['n']) if e['n'] else 0, 'p95': e['p95'], 'max': e['max'],
               'nc': e['nc'], 'nd': e['nd'], 'jmax': e['jmax']}
        for f, (tot, cnt) in e['w'].items():
            row[f] = round(tot / cnt) if cnt else 0
        table[k] = row
    ev['top'] = sorted(ev['top'], key=lambda x: -(x.get('ms') or 0))[:8]
    return {'snapshots': len(snaps), 'window_s': window_s, 'endpoints': table, 'longtasks': lt, 'events': ev,
            'renders': rend, 'opens': opens, 'boot': boot, 'polls': polls, 'colo': colo}


def read_jsonl_ms(pattern_files, t_from, t_to):
    """Return {normalised path: [ms, ...]} for lines inside [t_from, t_to]."""
    out = {}
    for path in pattern_files:
        try:
            fh = open(path, encoding='utf-8', errors='replace')
        except OSError:
            continue
        with fh:
            for line in fh:
                try:
                    r = json.loads(line)
                except Exception:
                    continue
                ts = parse_ts(r.get('ts')) if isinstance(r, dict) else None
                if not ts or ts < t_from or ts > t_to or not isinstance(r.get('ms'), (int, float)):
                    continue
                out.setdefault(norm_path(r.get('path', '')), []).append(r['ms'])
    return out


def server_side(snaps):
    ts = [s['ts'] for s in snaps if s['ts']]
    d = logs_dir()
    req_files = glob.glob(os.path.join(d, 'requests*.log'))
    relay = os.path.join(d, 'relay-poller.log')
    if not ts or not req_files or not os.path.exists(relay):
        return None
    t_from, t_to = min(ts), max(ts)
    # a snapshot covers the window BEFORE its timestamp (<= 5 min, longer for the first)
    t_from = datetime.fromtimestamp(t_from.timestamp() - 300, timezone.utc)
    srv = read_jsonl_ms(req_files, t_from, t_to)
    rel = read_jsonl_ms([relay], t_from, t_to)
    return {'server_p50': {k: pctl(v, 0.5) for k, v in srv.items()},
            'relay_p50': {k: pctl(v, 0.5) for k, v in rel.items()}}


def hints(agg, comp):
    out = []
    for k, r in agg['endpoints'].items():
        if r.get('wait50', 0) > 1000:
            out.append(f"{k}: wait50={r['wait50']} ms -> requests queue behind each other (single-file relay)")
        srv = (comp or {}).get('server_p50', {}).get(k)
        if srv is not None and r.get('ttfb50', 0) > max(3 * srv, srv + 300):
            out.append(f"{k}: phone ttfb50={r['ttfb50']} ms vs server {srv} ms -> delay is in the network/relay, not the server")
    if agg['window_s'] and agg['longtasks']['sum'] > 0.2 * agg['window_s'] * 1000:
        out.append(f"long tasks total {agg['longtasks']['sum']} ms of {agg['window_s']} s -> phone main thread is saturated")
    for k, r in agg['renders'].items():
        if r['max'] > 300:
            out.append(f"{k} render max {r['max']} ms -> slow renders")
    if agg['polls']['s'] > 0:
        out.append(f"{agg['polls']['s']} poll ticks skipped (of {agg['polls']['t'] + agg['polls']['s']}) -> polls overlapped")
    if agg['colo']:
        top = max(agg['colo'], key=lambda c: agg['colo'][c])
        if top not in ASIA_COLOS:
            out.append(f"dominant data-centre {top} ({agg['colo'][top]} responses) -> phone reaches the relay through a far "
                       f"data-centre; each request pays that round trip")
    return out


def fmt_ts(ts):
    return ts.strftime('%m-%d %H:%M:%S') if ts else '?'


def main():
    ap = argparse.ArgumentParser(description=__doc__.splitlines()[0])
    ap.add_argument('--since', help='ISO8601 lower bound for snapshot time')
    ap.add_argument('--all', action='store_true', help='include desktop-browser uploads (default: phone app only, wrapper == true)')
    ap.add_argument('--json', action='store_true', help='dump the aggregated data as JSON')
    args = ap.parse_args()
    since = parse_ts(args.since) if args.since else None
    if args.since and not since:
        print(f'bad --since value: {args.since}', file=sys.stderr)
        return 2
    snaps, excluded = load_snapshots(since, args.all)
    if not snaps:
        print('no perf events yet')
        return 0
    agg = aggregate(snaps)
    comp = server_side(snaps)
    hs = hints(agg, comp)
    if args.json:
        print(json.dumps({'aggregate': agg, 'compare': comp, 'hints': hs}, indent=2, default=str))
        return 0

    print(f"== {excluded} snapshot(s) excluded as non-phone (use --all to include) ==" if not args.all
          else f"== --all: desktop-browser snapshots included ({excluded} excluded) ==")
    print(f"== {agg['snapshots']} snapshot(s), {agg['window_s']} s of phone time ==")
    for s in snaps:
        d = s['data']
        net = d.get('net') or {}
        colo = ' '.join(f'{k}:{v}' for k, v in (d.get('colo') or {}).items())
        print(f"{fmt_ts(s['ts'])} shell={s['shell'] or '?'} why={d.get('why')} w={d.get('w')}s "
              f"net={net.get('et')}/{net.get('rtt')}ms/{net.get('dl')}Mbps mem={d.get('mem')}GB cpu={d.get('cpu')} "
              f"scr={d.get('scr')} heap={d.get('heap')}MB vis={d.get('vis')} colo=[{colo}] noRay={d.get('cn', 0)}")

    print('\n== Endpoints (ms unless noted; kb = KB; nc = new connections) ==')
    cols = ['n', 'p50', 'p95', 'max', 'ttfb50', 'dl50', 'wait50', 'kb50', 'dkb50', 'nc']
    print(f"{'endpoint':<44}" + ''.join(f'{c:>8}' for c in cols))
    for k, r in sorted(agg['endpoints'].items(), key=lambda kv: -kv[1]['n'] * kv[1]['p50']):
        print(f'{k:<44}' + ''.join(f'{r.get(c, 0):>8}' for c in cols))

    lt = agg['longtasks']
    print(f"\n== Long tasks == n={lt['n']} sum={lt['sum']} ms max={lt['max']} ms")
    print(f"== Slow interactions (>=100 ms) == n={agg['events']['n']}")
    for e in agg['events']['top']:
        print(f"  {e.get('t')} {e.get('ms')} ms (input delay {e.get('delay')} ms) on {e.get('tg') or '-'}")
    print('== Renders ==')
    for k, r in agg['renders'].items():
        avg = round(r['sum'] / r['n']) if r['n'] else 0
        print(f"  {k}: n={r['n']} avg={avg} ms max={r['max']} ms nodes<={r['nodes']} tasks<={r['tasks']}")
    print('== View-open latency ==')
    for o in agg['opens']:
        print(f"  {o.get('v')}: {o.get('ms')} ms ({o.get('tasks')} items)")
    print('== Navigation / boot ==')
    for b in agg['boot']:
        nav = b.get('nav') or {}
        print(f"  nav={nav.get('type')} ttfb={nav.get('ttfb')} dcl={nav.get('dcl')} load={nav.get('load')} "
              f"tsize={nav.get('tsize')} fcp={b.get('fcp')} sw={b.get('sw')} bootList={b.get('bootList')}")
    print(f"== Polling == executed={agg['polls']['t']} skipped={agg['polls']['s']}")
    if agg['colo']:
        print('== Data-centres == ' + ' '.join(f'{k}:{v}' for k, v in sorted(agg['colo'].items(), key=lambda kv: -kv[1])))

    if comp:
        print('\n== Phone vs server vs relay (p50 ms, same window) ==')
        print(f"{'endpoint':<44}{'phone':>8}{'ttfb':>8}{'relay':>8}{'server':>8}")
        for k, r in agg['endpoints'].items():
            print(f"{k:<44}{r['p50']:>8}{r.get('ttfb50', 0):>8}{str(comp['relay_p50'].get(k, '-')):>8}"
                  f"{str(comp['server_p50'].get(k, '-')):>8}")
    else:
        print('\n(server-side comparison skipped: requests.log / relay-poller.log not found)')

    print('\n== HINTS ==')
    for h in hs or ['nothing crosses a threshold in this data']:
        print('  - ' + h)
    return 0


if __name__ == '__main__':
    sys.exit(main())
