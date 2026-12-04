"""Preview-only: flatten the app stylesheet for an old WebKit renderer.
oklch/color-mix -> rgb(a), flex gap -> child margins, work-line grid -> flex,
phone-width media rules applied, light theme + desktop rules dropped."""
import re, math, sys

def oklch_to_rgb(L, C, H):
    h = math.radians(H); a = C*math.cos(h); b = C*math.sin(h)
    l_ = L + 0.3963377774*a + 0.2158037573*b
    m_ = L - 0.1055613458*a - 0.0638541728*b
    s_ = L - 0.0894841775*a - 1.2914855480*b
    l, m, s = l_**3, m_**3, s_**3
    r = 4.0767416621*l - 3.3077115913*m + 0.2309699292*s
    g = -1.2684380046*l + 2.6097574011*m - 0.3413193965*s
    bl = -0.0041960863*l - 0.7034186147*m + 1.7076147010*s
    def enc(x):
        x = max(0.0, min(1.0, x))
        return 12.92*x if x <= 0.0031308 else 1.055*x**(1/2.4) - 0.055
    return tuple(round(enc(v)*255) for v in (r, g, bl))

def matching_paren(s, i):
    d = 0
    for j in range(i, len(s)):
        if s[j] == '(': d += 1
        elif s[j] == ')':
            d -= 1
            if d == 0: return j
    return -1

def strip_comments(css): return re.sub(r'/\*[\s\S]*?\*/', '', css)

def block_end(css, open_idx):
    d = 0
    for j in range(open_idx, len(css)):
        if css[j] == '{': d += 1
        elif css[j] == '}':
            d -= 1
            if d == 0: return j
    return -1

NAMED = {'black': (0,0,0,1.0), 'white': (255,255,255,1.0), 'transparent': (0,0,0,0.0)}

class Colors:
    def __init__(self): self.tokens = {}
    def parse(self, v):
        """colour expression -> (r,g,b,a) or None"""
        v = v.strip()
        m = re.fullmatch(r'var\((--[a-z0-9-]+)\)', v)
        if m: return self.tokens.get(m.group(1))
        if v in NAMED: return NAMED[v]
        m = re.fullmatch(r'oklch\(\s*([\d.]+)\s+([\d.]+)\s+([\d.]+)\s*(?:/\s*([\d.]+%?))?\)', v)
        if m:
            r, g, b = oklch_to_rgb(float(m.group(1)), float(m.group(2)), float(m.group(3)))
            a = 1.0
            if m.group(4):
                a = float(m.group(4)[:-1])/100 if m.group(4).endswith('%') else float(m.group(4))
            return (r, g, b, a)
        if v.startswith('color-mix('):
            inner = v[len('color-mix('):-1]
            parts = self.split_args(inner)
            c1, p1 = self.pct(parts[1]); c2, p2 = self.pct(parts[2])
            A, B = self.parse(c1), self.parse(c2)
            if A is None or B is None: return None
            if p1 is None and p2 is None: p1 = 50
            if p1 is None: p1 = 100 - p2
            w = p1/100
            if B[3] == 0:   # mixing with transparent = alpha scale
                return (A[0], A[1], A[2], A[3]*w)
            if A[3] == 0:
                return (B[0], B[1], B[2], B[3]*(1-w))
            return tuple(round(A[i]*w + B[i]*(1-w)) for i in range(3)) + (A[3]*w + B[3]*(1-w),)
        m = re.fullmatch(r'#([0-9a-fA-F]{6})', v)
        if m:
            h = m.group(1); return (int(h[0:2],16), int(h[2:4],16), int(h[4:6],16), 1.0)
        return None
    @staticmethod
    def split_args(s):
        out, d, cur = [], 0, ''
        for ch in s:
            if ch == '(': d += 1
            if ch == ')': d -= 1
            if ch == ',' and d == 0: out.append(cur); cur = ''
            else: cur += ch
        out.append(cur); return [x.strip() for x in out]
    @staticmethod
    def pct(s):
        m = re.fullmatch(r'(.*?)\s+([\d.]+)%', s)
        return (m.group(1), float(m.group(2))) if m else (s, None)
    @staticmethod
    def fmt(c):
        return f'rgb({c[0]}, {c[1]}, {c[2]})' if c[3] >= 0.999 else f'rgba({c[0]}, {c[1]}, {c[2]}, {c[3]:.3f})'
    def rewrite(self, css):
        out, i = '', 0
        while True:
            m = re.search(r'\b(color-mix|oklch)\(', css[i:])
            if not m: return out + css[i:]
            st = i + m.start(); en = matching_paren(css, st + len(m.group(1)))
            expr = css[st:en+1]; c = self.parse(expr)
            out += css[i:st] + (self.fmt(c) if c else 'transparent'); i = en + 1

def flatten(app_css, extra_css):
    css = strip_comments(app_css)
    # dark tokens
    col = Colors()
    root = re.search(r':root\s*\{', css); ro = css.index('{', root.start()); rc = block_end(css, ro)
    body = css[ro+1:rc]
    decls = [d for d in body.split(';') if ':' in d]
    new_decls = []
    for d in decls:
        k, v = d.split(':', 1); k = k.strip(); v = v.strip()
        c = col.parse(v)
        if c is not None: col.tokens[k] = c; new_decls.append(f'{k}: {col.fmt(c)}')
        else: new_decls.append(f'{k}: {v}')
    css = css[:ro+1] + ';\n'.join(new_decls) + ';' + css[rc:]
    # drop the light-theme block and desktop-only (min-width) media blocks; unwrap phone max-width blocks
    def drop_media(css, pattern, unwrap):
        while True:
            m = re.search(pattern, css)
            if not m: return css
            o = css.index('{', m.start()); c = block_end(css, o)
            css = css[:m.start()] + (css[o+1:c] if unwrap else '') + css[c+1:]
    css = drop_media(css, r'@media\s*\(prefers-color-scheme:\s*light\)', False)
    css = drop_media(css, r'@media\s*\(min-width:[^)]*\)', False)
    css = drop_media(css, r'@media\s*\(max-width:\s*(?:4[0-9]{2}|[5-6][0-9]{2})px\)', True)
    css = drop_media(css, r'@media\s*\(prefers-reduced-motion[^)]*\)', False)
    css = css + '\n' + strip_comments(extra_css)
    css = col.rewrite(css)
    css = re.sub(r'env\([^)]*\)', '0px', css)
    css = re.sub(r'min\(\s*92vw\s*,\s*460px\s*\)', '460px', css)
    # flex gap -> child margins (old WebKit has no flex gap)
    shims = []
    for m in re.finditer(r'([^{}@]+)\{([^{}]*)\}', css):
        sel, body = m.group(1).strip(), m.group(2)
        if not sel or sel.startswith('@') or 'keyframes' in sel: continue
        g = re.search(r'(?<![-\w])gap\s*:\s*([^;]+)', body)
        cg = re.search(r'column-gap\s*:\s*([^;]+)', body)
        rg = re.search(r'row-gap\s*:\s*([^;]+)', body)
        col_dir = re.search(r'flex-direction\s*:\s*column', body) is not None
        gaps = g.group(1).split() if g else []
        row_gap = rg.group(1).strip() if rg else (gaps[0] if gaps else None)
        col_gap = cg.group(1).strip() if cg else (gaps[-1] if gaps else None)
        for s in [x.strip() for x in sel.split(',')]:
            if col_dir and row_gap: shims.append(f'{s} > * + * {{ margin-top: {row_gap}; }}')
            elif not col_dir and col_gap: shims.append(f'{s} > * + * {{ margin-left: {col_gap}; }}')
    css = '/* render shims (first, so real margins win) */\n' + '\n'.join(shims) + '\n' + css
    css += '''
.work-line-head { display: flex !important; align-items: baseline; }
.work-line-head > .work-line-text { flex: 1 1 auto; min-width: 0; }
.work-line-head > .work-line-time { flex: 0 0 72px; margin-left: 12px !important; }
.log { display: block !important; }
.log > * + * { margin-top: 26px !important; display: block; }
.log > .turn-said { display: flex !important; }
.fu-msg > * + * { margin-top: 2px !important; }
.log > .waiting-compact { margin-top: 8px !important; }
.fu-countrow > * + * { margin-left: 8px; }
'''
    return css

if __name__ == '__main__':
    app = open(sys.argv[1]).read(); mock = open(sys.argv[2]).read()
    extra = re.search(r'<style>([\s\S]*?)</style>', mock).group(1)
    flat = flatten(app, extra)
    out = re.sub(r'<link rel="stylesheet" href="\.\./public/styles\.css">', '<link rel="stylesheet" href="flat.css">', mock)
    out = re.sub(r'<style>[\s\S]*?</style>', '', out, count=1)
    # inline colour literals in style="" attributes
    col = Colors(); col.tokens = {}
    out = re.sub(r'style="([^"]*)"', lambda m: 'style="' + re.sub(r'env\([^)]*\)', '0px', m.group(1)) + '"', out)
    open(sys.argv[3] + '/flat.css', 'w').write(flat)
    open(sys.argv[3] + '/mock.html', 'w').write(out)
    print('ok', len(flat))
