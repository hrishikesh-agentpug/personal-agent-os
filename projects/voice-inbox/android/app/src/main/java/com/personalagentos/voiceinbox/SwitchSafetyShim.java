package com.personalagentos.voiceinbox;

/**
 * The page side of the auto-return (operator decision 2026-12-01; see
 * ReturnPolicy). Two JavaScript snippets MainActivity injects into, or
 * evaluates in, the WebView — the PWA itself is not changed:
 *
 *  - {@link #SHIM_JS}: installed after every page load (idempotent). It keeps
 *    a per-document record of what a reload would destroy: microphone tracks
 *    still live (it wraps navigator.mediaDevices.getUserMedia), sends still in
 *    flight (it wraps window.fetch — the PWA sends with fetch only) and the
 *    time of the last user input.
 *  - {@link #PROBE_JS}: evaluated when a return is due. Read-only. It answers
 *    "busy|why|view|conversation|idleMs", every field URI-encoded: busy is 1
 *    when a visible text field holds text, a record button is recording or
 *    transcribing, a microphone track is live or a send is in flight; view and
 *    conversation are the PWA's own state (the conversation reopens on the
 *    direct origin); idleMs is the time since the last input.
 *
 * {@link #parse(String)} turns the evaluateJavascript result into a
 * {@link SwitchSafety}; anything unreadable answers null, which every caller
 * reads as "not safe" — a page we cannot look into is never reloaded. Pure —
 * no Android types. Behaviour of both snippets is executed by
 * test/probes/probe-switch-shim.mjs (node).
 */
public final class SwitchSafetyShim {

  private SwitchSafetyShim() {
  }

  /** Installed after each page load; idempotent (window.__viReturn). */
  public static final String SHIM_JS =
      "(function(){if(window.__viReturn)return;"
      + "var st={tracks:[],sending:0,lastInput:Date.now()};window.__viReturn=st;"
      + "var bump=function(){st.lastInput=Date.now()};"
      + "var evs=['pointerdown','keydown','input','touchstart','scroll','wheel','paste'];"
      + "for(var i=0;i<evs.length;i++){document.addEventListener(evs[i],bump,true)}"
      + "try{var md=navigator.mediaDevices;"
      + "if(md&&typeof md.getUserMedia==='function'){var g=md.getUserMedia;"
      + "md.getUserMedia=function(c){var p=g.apply(md,arguments);"
      + "return p.then(function(s){try{if(s&&s.getTracks){var ts=s.getTracks();"
      + "for(var j=0;j<ts.length;j++){st.tracks.push(ts[j])}}}catch(e){}return s},"
      + "function(e){throw e})}}}catch(e){}"
      + "try{var f=window.fetch;"
      + "if(typeof f==='function'&&!f.__viReturn){"
      + "var w=function(i,n){var m=String((n&&n.method)||(i&&typeof i==='object'&&i.method)||'GET').toUpperCase();"
      + "if(m!=='GET'&&m!=='HEAD'&&m!=='OPTIONS'){st.sending++;"
      + "var done=function(){st.sending=Math.max(0,st.sending-1)};"
      + "return f.apply(window,arguments).then(function(r){done();return r},function(e){done();throw e})}"
      + "return f.apply(window,arguments)};w.__viReturn=true;window.fetch=w}}catch(e){}"
      + "})()";

  /** Evaluated when a return is due; read-only; answers busy|why|view|conversation|idleMs. */
  public static final String PROBE_JS =
      "(function(){try{var busy='',view='',conv='',idle=0;var st=window.__viReturn;"
      + "var els=document.querySelectorAll('textarea,input:not([type]),input[type=text],input[type=search],"
      + "input[type=email],input[type=tel],input[type=password],[contenteditable]');"
      + "for(var i=0;i<els.length&&!busy;i++){var el=els[i];"
      + "if(!el||el.disabled||!el.getClientRects().length)continue;"
      + "var v=el.isContentEditable?String(el.textContent||''):(typeof el.value==='string'?el.value:'');"
      + "if(v.replace(/\\s/g,'').length){busy='text'}}"
      + "if(!busy&&document.querySelector('.mic-btn-rec')){busy='recording'}"
      + "if(!busy&&document.querySelector('.mic-btn-inline[disabled]')){busy='transcribing'}"
      + "if(!busy&&st){for(var j=st.tracks.length-1;j>=0;j--){"
      + "if(!st.tracks[j]||st.tracks[j].readyState!=='live'){st.tracks.splice(j,1)}}"
      + "if(st.tracks.length){busy='microphone'}else if(st.sending>0){busy='sending'}}"
      + "if(st){idle=Date.now()-st.lastInput}"
      + "try{if(typeof state==='object'&&state){view=String(state.view||'');"
      + "conv=String(state.conversationId||'')}}catch(e){}"
      + "return (busy?'1':'0')+'|'+encodeURIComponent(busy)+'|'+encodeURIComponent(view)+'|'"
      + "+encodeURIComponent(conv)+'|'+idle"
      + "}catch(e){return '1|error|||0'}})()";

  /**
   * The evaluateJavascript result of {@link #PROBE_JS} — a JSON string
   * literal — as a SwitchSafety, or null when it is anything else (null,
   * "null", a non-string, a malformed row). Null means "not safe".
   */
  public static SwitchSafety parse(String evaluateResult) {
    if (evaluateResult == null) return null;
    String v = evaluateResult.trim();
    if (v.length() < 2 || v.charAt(0) != '"' || v.charAt(v.length() - 1) != '"') return null;
    String text = unescape(v.substring(1, v.length() - 1));
    if (text == null) return null;
    String[] parts = text.split("\\|", -1);
    if (parts.length != 5) return null;
    boolean busy = "1".equals(parts[0]);
    if (!busy && !"0".equals(parts[0])) return null;
    String why = decodePercent(parts[1]);
    String view = decodePercent(parts[2]);
    String conversationId = safeConversationId(decodePercent(parts[3]));
    long idle;
    try {
      idle = Long.parseLong(parts[4]);
    } catch (NumberFormatException e) {
      return null;
    }
    return new SwitchSafety(busy || "error".equals(why), why, view, conversationId, idle);
  }

  /**
   * The page's conversation id as a deep-link target: only the shape the PWA
   * uses (letters, digits, underscore, hyphen), at most 80 characters. Anything
   * else — or nothing — is "", which reopens the list.
   */
  static String safeConversationId(String id) {
    if (id == null || id.isEmpty() || id.length() > 80) return "";
    for (int i = 0; i < id.length(); i++) {
      char c = id.charAt(i);
      boolean ok = (c >= 'a' && c <= 'z') || (c >= 'A' && c <= 'Z')
          || (c >= '0' && c <= '9') || c == '_' || c == '-';
      if (!ok) return "";
    }
    return id;
  }

  /** A JSON string body with its escapes resolved; null on a truncated or malformed escape. */
  private static String unescape(String body) {
    StringBuilder sb = new StringBuilder(body.length());
    for (int i = 0; i < body.length(); i++) {
      char c = body.charAt(i);
      if (c != '\\' || i + 1 >= body.length()) {
        sb.append(c);
        continue;
      }
      char n = body.charAt(++i);
      if (n == 'n') {
        sb.append('\n');
      } else if (n == 'r') {
        sb.append('\r');
      } else if (n == 't') {
        sb.append('\t');
      } else if (n == 'u') {
        if (i + 4 >= body.length()) return null;
        try {
          sb.append((char) Integer.parseInt(body.substring(i + 1, i + 5), 16));
        } catch (NumberFormatException e) {
          return null;
        }
        i += 4;
      } else {
        sb.append(n); // \"  \\  \/  \'  anything else: the character itself
      }
    }
    return sb.toString();
  }

  /** encodeURIComponent reversed (UTF-8). A stray or truncated escape is kept as written. */
  private static String decodePercent(String s) {
    if (s.indexOf('%') < 0) return s;
    StringBuilder sb = new StringBuilder(s.length());
    int i = 0;
    while (i < s.length()) {
      char c = s.charAt(i);
      int hi = c == '%' ? hex(s, i + 1) : -1;
      int lo = hi < 0 ? -1 : hex(s, i + 2);
      if (lo < 0) {
        sb.append(c);
        i++;
        continue;
      }
      // One run of percent-encoded bytes = one UTF-8 sequence.
      java.io.ByteArrayOutputStream bytes = new java.io.ByteArrayOutputStream();
      while (hi >= 0 && lo >= 0) {
        bytes.write((hi << 4) | lo);
        i += 3;
        hi = i < s.length() && s.charAt(i) == '%' ? hex(s, i + 1) : -1;
        lo = hi < 0 ? -1 : hex(s, i + 2);
      }
      sb.append(new String(bytes.toByteArray(), java.nio.charset.StandardCharsets.UTF_8));
    }
    return sb.toString();
  }

  private static int hex(String s, int idx) {
    return idx < s.length() ? Character.digit(s.charAt(idx), 16) : -1;
  }

  /** What the page answered when asked whether a reload is safe. */
  public static final class SwitchSafety {
    public final boolean busy;
    /** Why the page is busy: text, recording, transcribing, microphone, sending, error; "" when idle. */
    public final String why;
    /** The PWA's view: list, conversation, login, settings, ...; "" when unknown. */
    public final String view;
    /** The open conversation's id on the conversation view; "" otherwise. */
    public final String conversationId;
    /** Milliseconds since the page last saw user input. */
    public final long idleMs;

    SwitchSafety(boolean busy, String why, String view, String conversationId, long idleMs) {
      this.busy = busy;
      this.why = why;
      this.view = view;
      this.conversationId = conversationId;
      this.idleMs = idleMs;
    }
  }
}
