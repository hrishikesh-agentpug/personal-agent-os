(function(){try{function G(W){try{var D=W.document;if(!D)return;var R=["RTCPeerConnection","webkitRTCPeerConnection","RTCDataChannel","RTCIceCandidate","RTCSessionDescription"],FR=["iframe","frame","frameset","object","embed","portal","fencedframe"],S=FR.join(","),CW="contentWindow",CD="contentDocument",DV="defaultView";var NL=["href","ping","action","formaction"],AT={a:1,area:1,form:1,button:1,input:1};var PFR=/dns-prefetch|preconnect|prefetch|prerender|preload/i,RLM=W.WeakMap?new W.WeakMap():null;function rf(s){try{return PFR.test(String(s))}catch(e){}return !1}function rsh(v){try{return /^\s*refresh\s*$/i.test(String(v))}catch(e){}return !1}function lon(s){try{var x=String(s).toLowerCase(),c=x.indexOf(":");return c>=0?x.slice(c+1):x}catch(e){return ""}}function ct(v,t){return (" "+v+" ").indexOf(" "+t+" ")>=0}function GA(el,n,v){try{n=lon(n);if(n=="httpequiv")n="http-equiv";var t=lon(el&&el.tagName);if(t=="link"){if(n=="rel")return rf(v)?"data-vi-rel":null;if(n=="href"||n=="as")return rf(el.getAttribute&&el.getAttribute("rel"))?"data-vi-"+n:null}else if(t=="meta"){if(n=="http-equiv")return rsh(v)?"data-vi-http-equiv":null;if(n=="content")return rsh(el.getAttribute&&el.getAttribute("http-equiv"))?"data-vi-content":null}}catch(e){}return null}function bl(a){try{var n=lon(a.name);if(n=="rel"&&rf(a.value))return !0;if(n=="http-equiv"&&rsh(a.value))return !0}catch(e){}return !1}function GP(p,n){var L=CH(p);for(var li=0;li<L.length;li++)(function(p){try{var d=OD(p,n);if(!d||!d.get||!d.set||!d.configurable)return;var g=d.get,s=d.set;Object.defineProperty(p,n,{configurable:!1,enumerable:d.enumerable,get:g,set:function(v){var inr=GA(this,n,v);if(inr){try{this.setAttribute(inr,String(v))}catch(e){}return}return s.call(this,v)}})}catch(e){}})(L[li])}function RLg(g){return function(){var L;try{L=g.call(this)}catch(e){return}try{if(RLM){var c0=RLM.get(L);if(c0)return c0}var P=new W.Proxy(L,{get:function(t,k){if(k=="add"||k=="replace"||k=="toggle"){return function(){var cur="";try{cur=t.value}catch(e){}var q=[].slice.call(arguments);if(k=="replace"){if(rf(q[1]))return;return t.replace.call(t,q[0],q[1])}if(k=="toggle"){if(q[1]===!1||ct(cur,String(q[0])))return t.toggle.apply(t,q);if(rf(cur?cur+" "+q[0]:String(q[0])))return !1;return t.toggle.apply(t,q)}var nv=cur,i;for(i=0;i<q.length;i++)if(!ct(nv,String(q[i])))nv=nv?nv+" "+q[i]:String(q[i]);if(rf(nv))return;return t.add.apply(t,q)}}var v=t[k];return typeof v=="function"?v.bind(t):v},set:function(t,k,v){if(k=="value"){if(rf(v))return !0}t[k]=v;return !0}});if(RLM)RLM.set(L,P);return P}catch(e){return L}}}function TA(f){return function(){var a=[].slice.call(arguments);try{if(!(a.length>1&&a[1]===!1)){var inr=GA(this,a[0],"");if(inr)return !1}}catch(e){}return f.apply(this,a)}}function ND(f){return function(){try{if(bl(arguments[0]))return null}catch(e){}return f.apply(this,arguments)}}function AGp(g){return function(){var m;try{m=g.call(this)}catch(e){return}try{var el=this;if(RLM){var c0=RLM.get(m);if(c0)return c0}var P=new W.Proxy(m,{get:function(t,k){if(k=="setNamedItem"||k=="setNamedItemNS"){return function(a){try{var inr=a&&GA(el,a.name,a.value);if(inr)return null}catch(e){}return t[k].call(t,a)}}var v=t[k];return typeof v=="function"?v.bind(t):v}});if(RLM)RLM.set(m,P);return P}catch(e){return m}}}function al(t,n){return !!AT[t]&&NL.indexOf(n)>=0}var MR=new RegExp("<meta\\b[^>]*>","gi"),AR=new RegExp("<(a|area|form|button|input)\\b([^>]*)>","gi"),NA=new RegExp("(\\s)(href|ping|action|formaction)(\\s*=\\s*(?:\"[^\"]*\"|'[^']*'|[^\\s>]+))","gi");/* vi-scan:begin — ONE quote-aware HTML tag scanner shared byte-exactly by
 * public/answer-shapes.js's builder strips and public/frame-guard.js's string
 * sanitizer (the vi-scan twin pin in answer-shapes.test.ts fails if the two
 * copies drift). U-EXFIL round 6 (2026-11-27 ruling 11:28Z): the round-5
 * verify's F3 bypass — every `[^>]*` tag regex ends a tag at the first raw
 * `>`, while the browser tokenizer keeps reading through "…", '…' and
 * unquoted attribute values, so `<link href="//h/a>b" rel=preconnect>`
 * passed both layers and resolved the host on the guarded build. This
 * scanner implements the tokenizer's tag states: a `>` inside a quoted or
 * unquoted value never ends a tag, a quote inside an unquoted value is a
 * value character, a quote in a name position is a name character, and
 * attribute values are entity-decoded (numeric references always, the named
 * table below with the required semicolon) before the prefetch/refresh token
 * tests — the parser's own view of the html. Pure string work: no DOM, no
 * regex on tag extents, byte-preserving everywhere outside a matched tag. */
function viDecEnt(v) {
  v = String(v);
  if (v.indexOf('&') < 0) return v;
  return v.replace(/&#[xX][0-9a-fA-F]+;?|&#[0-9]+;?|&[a-zA-Z][a-zA-Z0-9]*;/g, function (m) {
    if (m.charAt(1) === '#') {
      var body = m.slice(2), num = (body.charAt(0) === 'x' || body.charAt(0) === 'X')
        ? parseInt(body.slice(1), 16) : parseInt(body, 10);
      if (isNaN(num) || num <= 0 || num > 0x10ffff || (num >= 0xd800 && num <= 0xdfff)) return '�';
      return String.fromCodePoint(num);
    }
    var nm = m.slice(1, -1);
    return Object.prototype.hasOwnProperty.call(VI_NAMED, nm) ? VI_NAMED[nm] : m;
  });
}
var VI_NAMED = { 'amp': '&', 'AMP': '&', 'lt': '<', 'LT': '<', 'gt': '>', 'GT': '>',
  'quot': '"', 'QUOT': '"', 'apos': "'", 'nbsp': ' ', 'NewLine': '\n', 'Tab': '\t',
  'sol': '/', 'bsol': '\\', 'dash': '–', 'hyphen': '‐', 'colon': ':', 'semi': ';',
  'equals': '=', 'excl': '!', 'num': '#', 'percnt': '%', 'ast': '*', 'plus': '+',
  'comma': ',', 'period': '.', 'quest': '?', 'commat': '@', 'verbar': '|', 'tilde': '~',
  'circ': '^', 'grave': '`', 'lowbar': '_', 'lbrack': '[', 'rbrack': ']', 'lbrace': '{', 'rbrace': '}' };
var VI_PREFETCH = { 'dns-prefetch': 1, 'preconnect': 1, 'prefetch': 1, 'prerender': 1, 'preload': 1 };
var VI_FAMILY = ['iframe', 'frame', 'frameset', 'object', 'embed', 'portal', 'fencedframe'];
var VI_NAV = { 'a': ['href', 'ping'], 'area': ['href', 'ping'], 'form': ['action'],
  'button': ['formaction'], 'input': ['formaction'] };
function viIsPrefetchRel(v) {
  var t = String(v == null ? '' : v).split(/\s+/);
  for (var i = 0; i < t.length; i++) if (VI_PREFETCH[t[i].toLowerCase()]) return true;
  return false;
}
function viIsRefresh(v) { return /^\s*refresh\s*$/i.test(String(v == null ? '' : v)); }
function viParseTag(s, lt) {
  var n = s.length, p = lt + 1, isEnd = 0;
  if (s.charAt(p) === '/') { isEnd = 1; p++; }
  var c0 = s.charAt(p);
  if (!((c0 >= 'a' && c0 <= 'z') || (c0 >= 'A' && c0 <= 'Z'))) return null;
  var ns = p;
  while (p < n && !/[\s/>]/.test(s.charAt(p))) p++;
  var name = s.slice(ns, p).toLowerCase();
  var attrs = [];
  function fin(to) { return { 'name': name, 'isEnd': isEnd, 'at': lt, 'to': to, 'attrs': attrs }; }
  function pushAttr(ns2, ne2, vs2, ve2, q2) {
    var raw = vs2 < 0 ? '' : s.slice(vs2, ve2);
    attrs.push({ 'name': s.slice(ns2, ne2).toLowerCase(), 'ns': ns2, 'ne': ne2,
      'vs': vs2, 've': ve2, 'q': q2, 'dec': viDecEnt(raw) });
  }
  var st = 0, an = -1, ane = -1, vs = -1;
  for (; p < n; p++) {
    var ch = s.charAt(p);
    if (st === 0) {
      if (ch === '>') return fin(p + 1);
      if (ch === '/' || /\s/.test(ch)) continue;
      an = p; st = 1;
    } else if (st === 1) {
      if (ch === '=') { ane = p; st = 3; }
      else if (ch === '>') { pushAttr(an, p, -1, -1, 0); return fin(p + 1); }
      else if (ch === '/' || /\s/.test(ch)) { ane = p; st = 2; }
    } else if (st === 2) {
      if (ch === '>') { pushAttr(an, ane, -1, -1, 0); return fin(p + 1); }
      if (ch === '=') { st = 3; }
      else if (ch === '/' || /\s/.test(ch)) continue;
      else { pushAttr(an, ane, -1, -1, 0); an = p; st = 1; }
    } else if (st === 3) {
      if (ch === '>') { pushAttr(an, ane, -1, -1, 0); return fin(p + 1); }
      if (ch === '/' || /\s/.test(ch)) continue;
      if (ch === '"') { vs = p + 1; st = 4; }
      else if (ch === "'") { vs = p + 1; st = 5; }
      else { vs = p; st = 6; }
    } else if (st === 4) {
      if (ch === '"') { pushAttr(an, ane, vs, p, 1); an = -1; st = 0; }
    } else if (st === 5) {
      if (ch === "'") { pushAttr(an, ane, vs, p, 2); an = -1; st = 0; }
    } else {
      if (ch === '>') { pushAttr(an, ane, vs, p, 0); return fin(p + 1); }
      if (/\s/.test(ch)) { pushAttr(an, ane, vs, p, 0); an = -1; st = 0; }
    }
  }
  return null;
}
function viScanTags(s) {
  var out = [], i = 0, n = s.length;
  while (i < n) {
    var lt = s.indexOf('<', i);
    if (lt < 0) break;
    var t = viParseTag(s, lt);
    if (t) { out.push(t); i = t.to; } else i = lt + 1;
  }
  return out;
}
function viSplice(s, ops) {
  if (!ops || !ops.length) return s;
  ops = ops.slice().sort(function (a, b) { return a[0] - b[0]; });
  var out = [], pos = 0;
  for (var i = 0; i < ops.length; i++) {
    var o = ops[i];
    if (o[0] < pos) continue;
    out.push(s.slice(pos, o[0]), o[2] || '');
    pos = o[1];
  }
  out.push(s.slice(pos));
  return out.join('');
}
/* vi-scan:end */

function sf(s) {
  try { s = String(s); } catch (e) { return s; }
  try {
    var tgs = viScanTags(s), ops = [], open = {};
    for (var i = 0; i < tgs.length; i++) {
      var t = tgs[i], nm = t.name;
      if (VI_FAMILY.indexOf(nm) >= 0) {
        if (t.isEnd) {
          if (open[nm]) { ops.push([open[nm].at, t.to, '']); delete open[nm]; }
          else ops.push([t.at, t.to, '']);
        } else if (!open[nm]) open[nm] = t;
        else { ops.push([open[nm].at, open[nm].to, '']); open[nm] = t; }
        continue;
      }
      if (t.isEnd) continue;
      if (nm === 'link') {
        var ra = null;
        for (var i2 = 0; i2 < t.attrs.length; i2++) if (t.attrs[i2].name === 'rel') { ra = t.attrs[i2]; break; }
        if (ra && viIsPrefetchRel(ra.dec)) ops.push([t.at, t.to, '']);
      } else if (nm === 'meta') {
        var ha = null;
        for (var i3 = 0; i3 < t.attrs.length; i3++) if (t.attrs[i3].name === 'http-equiv') { ha = t.attrs[i3]; break; }
        if (ha && viIsRefresh(ha.dec)) ops.push([t.at, t.to, '']);
      } else if (VI_NAV[nm]) {
        var nl = VI_NAV[nm];
        for (var i4 = 0; i4 < t.attrs.length; i4++) {
          var av = t.attrs[i4];
          if (nl.indexOf(av.name) >= 0) ops.push([av.ns, av.ne, 'data-vi-' + av.name]);
        }
      }
    }
    for (var k in open) ops.push([open[k].at, open[k].to, '']);
    return viSplice(s, ops);
  } catch (e) { return sfLegacy(s); }
}
// ROUND-6 sf provenance: the scanner pass above is the PRIMARY sanitizer
// (quote-aware, entity-decoded, byte-preserving outside matched tags);
// sfLegacy — the round-2..5 regexes kept verbatim below — is the FAIL-CLOSED
// belt behind the try/catch: if the scanner ever throws, the old regexes
// still strip, nothing fails open.
function X(){throw new Error("blocked")}function K(w){if(!w||!w.document)return;var P=null;try{P=W.Object.getPrototypeOf(w)}catch(e){}var PL=P?CH(P):[];for(var i=0;i<R.length;i++)try{Object.defineProperty(w,R[i],{value:X,writable:!1,configurable:!1});for(var pi=0;pi<PL.length;pi++){var d=OD(PL[pi],R[i]);if(d&&d.configurable&&(d.get||d.set))Object.defineProperty(PL[pi],R[i],{get:X,set:X,configurable:!1,enumerable:d.enumerable})}}catch(e){}}function Q(w){try{if(w[DV])G(w[DV]);G(w)}catch(e){}}function F(t){try{t=String(t).toLowerCase();var c=t.indexOf(":");if(c>=0)t=t.slice(c+1);for(var i=0;i<FR.length;i++)if(FR[i]===t)return true}catch(e){}return false}function E(el){try{if(!el||!el.tagName)return;var t=String(el.tagName).toLowerCase();if(F(t)){try{Q(el[CW])}catch(e){}try{var dd=el[CD];if(dd)Q(dd)}catch(e){}try{el.remove()}catch(e){}}else if(t=="link"){var r=(el.getAttribute&&el.getAttribute("rel"))||"";if(/dns-prefetch|preconnect|prefetch|prerender|preload/i.test(r)){el.removeAttribute("href");el.removeAttribute("rel")}}else if(t=="meta"){var he=(el.getAttribute&&el.getAttribute("http-equiv"))||"";if(/^\s*refresh\s*$/i.test(he)){el.remove()}}else if(AT[t]){for(var i5=0;i5<NL.length;i5++){var n5=NL[i5],v5=null;try{v5=el.getAttribute(n5)}catch(e){}if(v5!=null&&!(n5=="href"&&v5.charAt(0)=="#")){el.removeAttribute(n5);el.setAttribute("data-vi-"+n5,v5)}}}}catch(e){}}function V(n){try{if(!n)return;var L=n.querySelectorAll?n.querySelectorAll(S+",link[rel],meta[http-equiv]"):[];for(var i=L.length-1;i>=0;i--)E(L[i]);E(n)}catch(e){}}var NR=new RegExp("<("+FR.join("|")+")\\b[^>]*>[\\s\\S]*?<\\/\\1\\b[^>]*>|<\\/("+FR.join("|")+")\\b[^>]*>|<("+FR.join("|")+")\\b[^>]*>","gi");function sfLegacy(s){try{s=String(s)}catch(e){return s}try{s=s.replace(NR,"")}catch(e){}try{s=s.replace(MR,function(m){var x=m.match(/http-equiv\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s>]+))/i);return x&&/^\s*refresh\s*$/i.test(x[1]||x[2]||x[3]||"")?"":m})}catch(e){}try{s=s.replace(new RegExp("<link\\b[^>]*>","gi"),function(m){var x=m.match(/rel\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s>]+))/i);return x&&PFR.test(x[1]||x[2]||x[3]||"")?"":m})}catch(e){}try{s=s.replace(AR,function(m,t,at){var r2=at.replace(NA,"$1data-vi-$2$3");return r2==at?m:"<"+t+r2+">"})}catch(e){}return s}function pv(p,n,f){try{if(!p||p===Object.prototype)return;var c=Object.getOwnPropertyDescriptor(p,n);if(c&&!c.configurable)return;Object.defineProperty(p,n,{value:f,writable:!1,configurable:!1})}catch(e){}}function CH(o){var a=[],k=0;try{for(;o&&k<9&&a.indexOf(o)<0&&o!==Object.prototype;k++){a.push(o);o=W.Object.getPrototypeOf(o)}}catch(e){}return a}function OD(l,n){try{return l?Object.getOwnPropertyDescriptor(l,n):null}catch(e){}return null}function pvC(p,n,f){var L=CH(p),i,d;pv(p,n,f);for(i=1;i<L.length;i++){d=OD(L[i],n);if(d)pv(L[i],n,f)}}function pvF(p,n,mk){var L=CH(p),i,d;try{if(typeof p[n]=="function")pv(p,n,mk(p[n]))}catch(e){}for(i=1;i<L.length;i++){d=OD(L[i],n);if(d&&typeof d.value=="function")pv(L[i],n,mk(d.value))}}function wpC(p,n,z){var L=CH(p),i,d;wp(p,n,z);for(i=1;i<L.length;i++){d=OD(L[i],n);if(d&&typeof d.value=="function")wp(L[i],n,z)}}function H(p,n){var L=CH(p);for(var li=0;li<L.length;li++)(function(p){try{var d=OD(p,n);if(!d||!d.get||!d.configurable)return;var g=d.get;Object.defineProperty(p,n,{configurable:!1,get:function(){var v;try{v=g.call(this)}catch(e){return}try{Q(v)}catch(e){}return v}})}catch(e){}})(L[li])}function SS(p,n){var L=CH(p);for(var li=0;li<L.length;li++)(function(p){try{var d=OD(p,n);if(!d||!d.set||!d.configurable)return;var g=d.get,s=d.set;Object.defineProperty(p,n,{configurable:!1,get:g,set:function(v){return s.call(this,sf(v))}})}catch(e){}})(L[li])}function wp(p,n,z){try{if(!p||p===Object.prototype)return;var f=p[n];if(typeof f!="function")return;pv(p,n,function(){var a=[].slice.call(arguments),k;try{for(k=0;k<a.length;k++){if(typeof a[k]=="string")a[k]=sf(a[k]);if(z)V(a[k])}}catch(e){}return f.apply(this,a)})}catch(e){}}function A(W2,Dx){try{var MO=W2.MutationObserver;if(MO)new MO(function(ms){for(var k=0;k<ms.length;k++)try{V(ms[k].target)}catch(e){}}).observe(Dx,{childList:!0,subtree:!0,attributes:!0,attributeFilter:["href","rel","action","formaction","ping","http-equiv","content"]})}catch(e){}try{Dx.addEventListener("load",function(ev){try{E(ev&&ev.target)}catch(e){}},!0)}catch(e){}try{var NV=["click","auxclick","submit"];for(var i6=0;i6<NV.length;i6++)Dx.addEventListener(NV[i6],function(ev){var sk=0;try{var tg=ev&&ev.target;if(tg&&tg.closest){var ca=tg.closest("a,area"),hv=ca&&ca.getAttribute("href");if(hv&&hv.charAt(0)=="#")sk=1}}catch(e){}try{if(!sk)ev.preventDefault()}catch(e){}},!0)}catch(e){}try{V(Dx)}catch(e){}}function CE(f){return function(){var n=arguments[arguments.length-1];if(F(n))throw new Error("!nb");var el=f.apply(this,arguments);try{E(el)}catch(e){}return el}}var c;try{c=Object.getOwnPropertyDescriptor(W,R[0])}catch(e){}if(c&&!c.configurable&&!c.writable)return;K(W);var DP=null;try{DP=Object.getPrototypeOf(D)}catch(e){}try{if(DP){pvF(DP,"createElement",CE);pvF(DP,"createElementNS",CE);var PF=W.DOMParser&&W.DOMParser.prototype,pfn=PF&&PF.parseFromString;if(typeof pfn=="function")pv(PF,"parseFromString",function(s,t){try{if(String(t).toLowerCase().indexOf("html")>=0)s=sf(s)}catch(e){}return pfn.call(this,s,t)})}}catch(e){}var EP=W.Element&&W.Element.prototype,IF=W.HTMLIFrameElement&&W.HTMLIFrameElement.prototype,hf=W.HTMLFrameElement&&W.HTMLFrameElement.prototype;try{H(IF,CW);H(IF,CD);H(hf,CW);H(hf,CD)}catch(e){}// ROUND-7 (2026-11-27 ruling 12:40Z): write/writeln on the document were
// the only remaining incremental string-injection surfaces — the F4
// split-write beacon (round-6 verify) completes a prefetch link ACROSS
// write() calls, so no single sanitized argument ever carries a complete tag
// and the per-argument sf contract cannot see the concatenation (the
// MutationObserver backstop loses the resolver race for the after-rel=
// boundary shape). The capability is REMOVED, not buffered/sanitized: write,
// writeln and open throw a fixed inert error, pinned on the Document
// prototype AND the document instance, frozen (non-writable,
// non-configurable) like every other patch, reached identically via
// Function.prototype.call/apply/bind, and in every nested same-origin realm
// this installer covers (child realms get the same pins when the hooked
// contentWindow/contentDocument getters hand them over). Honest cards do not
// use the write surface (verified: the six honest fixtures and the ~8 KB
// live-route honest card).
// ROUND-8 (2026-11-27 ruling 14:10Z): the round-7 verify (F5) measured the
// captured-native bypass — the throw pins landed on the frame document's
// instance and NEAREST prototype level, but a real realm defines the same
// members one level further up, and a captured native invoked via .call /
// .apply / Reflect performs a [[Call]] with no property lookup, so neither
// pin intercepts (the F4 split-write beacon resurrected verbatim). The fix
// is the CLASS, not the instance: every pin/wrap helper now walks the FULL
// prototype chain from the member's base object up toward Object.prototype
// and replaces EVERY OWN DEFINITION it meets with the same frozen pin or
// wrap (pvC/pvF/wpC; the accessor helpers loop the chain the same way). The
// walk only ever replaces definitions the members already own — it never
// adds surface — and the unit suite carries a self-audit that walks each
// pinned name through a real-browser-shaped two-owning-level realm asserting
// no reachable native remains.
try{SS(EP,"innerHTML");SS(EP,"outerHTML");SS(W.ShadowRoot&&W.ShadowRoot.prototype,"innerHTML");wpC(EP,"insertAdjacentHTML",0);wpC(EP,"setHTMLUnsafe",0);wpC(EP,"setHTML",0);wpC(W.Range&&W.Range.prototype,"createContextualFragment",0);pvC(DP,"write",X);pvC(DP,"writeln",X);pvC(DP,"open",X);pvC(D,"write",X);pvC(D,"writeln",X);pvC(D,"open",X)}catch(e){}var NP=W.Node&&W.Node.prototype,ns=["appendChild","insertBefore","append","prepend","replaceChild"],es=["replaceWith","after","before","insertAdjacentElement"];for(var i=0;i<ns.length;i++)wpC(NP,ns[i],1);for(var j=0;j<es.length;j++)wpC(EP,es[j],1);var HA=W.HTMLAnchorElement&&W.HTMLAnchorElement.prototype,HR=W.HTMLAreaElement&&W.HTMLAreaElement.prototype,HB=W.HTMLButtonElement&&W.HTMLButtonElement.prototype,HI=W.HTMLInputElement&&W.HTMLInputElement.prototype,HF=W.HTMLFormElement&&W.HTMLFormElement.prototype;function PP(p,n){var L=CH(p);for(var li=0;li<L.length;li++)try{var d=OD(L[li],n);if(!d||!d.set||!d.configurable)continue;var tn=n.toLowerCase();Object.defineProperty(L[li],n,{configurable:!1,enumerable:d.enumerable,get:function(){try{return this.getAttribute("data-vi-"+tn)||""}catch(e){return""}},set:function(v){try{this.setAttribute("data-vi-"+tn,String(v))}catch(e){}}})}catch(e){}}function SA(f){return function(){var a=[].slice.call(arguments),L=a.length;try{var q=String(a[L-2]).toLowerCase(),c2=q.indexOf(":");if(c2>=0)q=q.slice(c2+1);var inr=al(String(this.tagName||"").toLowerCase(),q)?"data-vi-"+q:GA(this,q,a[L-1]);if(inr)a[L-2]=inr}catch(e){}return f.apply(this,a)}}try{if(HA)pvC(HA,"click",function(){});if(HR)pvC(HR,"click",function(){})}catch(e){}try{if(HF){pvC(HF,"submit",function(){});pvC(HF,"requestSubmit",function(){})}}catch(e){}try{PP(HA,"href");PP(HA,"ping");PP(HR,"href");PP(HR,"ping");PP(HF,"action");PP(HB,"formAction");PP(HI,"formAction")}catch(e){}try{var HLP=W.HTMLLinkElement&&W.HTMLLinkElement.prototype;if(HLP){GP(HLP,"rel");GP(HLP,"href");GP(HLP,"as");var LRL=CH(HLP);for(var li3=0;li3<LRL.length;li3++)(function(p){try{var rld=OD(p,"relList");if(!rld||!rld.get||!rld.configurable)return;Object.defineProperty(p,"relList",{configurable:!1,enumerable:rld.enumerable,get:RLg(rld.get)})}catch(e){}})(LRL[li3])}}catch(e){}try{var HMP=W.HTMLMetaElement&&W.HTMLMetaElement.prototype;if(HMP){GP(HMP,"httpEquiv");GP(HMP,"content")}}catch(e){}try{pvF(EP,"toggleAttribute",TA);(function(){var L=CH(EP);for(var li=0;li<L.length;li++)(function(p){try{var agd=OD(p,"attributes");if(!agd||!agd.get||!agd.configurable)return;Object.defineProperty(p,"attributes",{configurable:!1,enumerable:agd.enumerable,get:AGp(agd.get)})}catch(e){}})(L[li])})()}catch(e){}try{var NNP=W.NamedNodeMap&&W.NamedNodeMap.prototype;if(NNP){pvF(NNP,"setNamedItem",ND);pvF(NNP,"setNamedItemNS",ND)}}catch(e){}try{var AP=W.Attr&&W.Attr.prototype;if(AP){var LAV=CH(AP);for(var li2=0;li2<LAV.length;li2++)(function(p){try{var avd=OD(p,"value");if(!avd||!avd.get||!avd.set||!avd.configurable)return;var ag2=avd.get,as2=avd.set;Object.defineProperty(p,"value",{configurable:!1,enumerable:avd.enumerable,get:ag2,set:function(v){try{var inr=this.ownerElement?GA(this.ownerElement,this.name,v):((lon(this.name)=="rel"&&rf(v))||(lon(this.name)=="http-equiv"&&rsh(v)))?1:null;if(inr){if(this.ownerElement){try{this.ownerElement.setAttribute(inr,String(v))}catch(e){}}return}}catch(e){}return as2.call(this,v)}})}catch(e){}})(LAV[li2])}}catch(e){}try{pvF(EP,"setAttributeNode",ND);pvF(EP,"setAttributeNodeNS",ND)}catch(e){}try{pvF(EP,"setAttribute",SA);pvF(EP,"setAttributeNS",SA)}catch(e){}try{A(W,D)}catch(e){}}catch(e){}}G(window);}catch(e){}})();