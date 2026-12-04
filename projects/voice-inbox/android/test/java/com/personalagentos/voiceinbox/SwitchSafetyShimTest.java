package com.personalagentos.voiceinbox;

import java.nio.charset.StandardCharsets;
import java.nio.file.Files;
import java.nio.file.Path;
import java.nio.file.Paths;

/**
 * JVM tests for the page side of the auto-return (operator decision
 * 2026-12-01): the parser that turns the WebView's answer into a
 * SwitchSafety, and the SOURCE of both JavaScript snippets (a plain-JVM
 * harness cannot run them — test/probes/probe-switch-shim.mjs executes the
 * snippets in node; this suite pins the lines that carry the contract).
 */
public final class SwitchSafetyShimTest {

  private static int failures = 0;
  private static int checks = 0;

  public static void main(String[] args) throws Exception {
    testParse();
    testSafeConversationId();
    testShimSource();
    testProbeSource();
    testProbeExecutesInNodeHarnessShape();

    System.out.println((failures == 0 ? "PASS" : "FAIL") + " - " + checks + " checks, " + failures + " failed");
    if (failures > 0) System.exit(1);
  }

  private static void testParse() {
    SwitchSafetyShim.SwitchSafety idle = SwitchSafetyShim.parse("\"0||list|vi-0c17e0c7576a|42000\"");
    check("an idle list page parses", idle != null && !idle.busy && "".equals(idle.why)
        && "list".equals(idle.view) && "vi-0c17e0c7576a".equals(idle.conversationId) && idle.idleMs == 42000L);

    SwitchSafetyShim.SwitchSafety text = SwitchSafetyShim.parse("\"1|text|conversation|vi-1|120\"");
    check("a busy conversation page parses", text != null && text.busy && "text".equals(text.why)
        && "conversation".equals(text.view) && "vi-1".equals(text.conversationId) && text.idleMs == 120L);

    SwitchSafetyShim.SwitchSafety utf8 = SwitchSafetyShim.parse("\"0|caf%C3%A9|list||5\"");
    check("percent-encoded UTF-8 decodes", utf8 != null && "café".equals(utf8.why));

    SwitchSafetyShim.SwitchSafety slash = SwitchSafetyShim.parse("\"0||list|a%2Fb%3Fc|5\"");
    check("a conversation id with other characters is dropped", slash != null && "".equals(slash.conversationId));

    SwitchSafetyShim.SwitchSafety pipe = SwitchSafetyShim.parse("\"1|sending|list|vi-1%7C2|5\"");
    check("an encoded pipe stays inside its field", pipe != null && "sending".equals(pipe.why)
        && "".equals(pipe.conversationId));

    SwitchSafetyShim.SwitchSafety escaped = SwitchSafetyShim.parse("\"0|a\\nb|list||5\"");
    check("JSON escapes resolve", escaped != null && "a\nb".equals(escaped.why));

    SwitchSafetyShim.SwitchSafety err = SwitchSafetyShim.parse("\"1|error|||0\"");
    check("the snippet's own error answer is busy", err != null && err.busy && "error".equals(err.why));

    SwitchSafetyShim.SwitchSafety settings = SwitchSafetyShim.parse("\"0||settings||0\"");
    check("a non-switchable view still parses", settings != null && !settings.busy && "settings".equals(settings.view)
        && !ReturnPolicy.safeToSwitch(settings.busy, 60_000, settings.view));

    check("a null answer is not safe", SwitchSafetyShim.parse(null) == null);
    check("the JSON null is not safe", SwitchSafetyShim.parse("null") == null);
    check("an empty answer is not safe", SwitchSafetyShim.parse("") == null);
    check("a blank answer is not safe", SwitchSafetyShim.parse("   ") == null);
    check("a non-string answer is not safe", SwitchSafetyShim.parse("42") == null);
    check("a wrong field count is not safe", SwitchSafetyShim.parse("\"0|text|list\"") == null);
    check("a wrong busy flag is not safe", SwitchSafetyShim.parse("\"2|text|list||5\"") == null);
    check("a non-numeric idle time is not safe", SwitchSafetyShim.parse("\"0|text|list||x\"") == null);
    check("a truncated unicode escape is not safe", SwitchSafetyShim.parse("\"0|\\u12|list||5\"") == null);
    check("an unterminated literal is not safe", SwitchSafetyShim.parse("\"0|text|list||5") == null);
    check("surrounding whitespace is tolerated",
        SwitchSafetyShim.parse("  \"0||list||5\"  ") != null && !SwitchSafetyShim.parse("  \"0||list||5\"  ").busy);
  }

  private static void testSafeConversationId() {
    check("a normal id passes", "vi-0c17e0c7576a".equals(SwitchSafetyShim.safeConversationId("vi-0c17e0c7576a")));
    check("underscore and hyphen pass", "a_B-9".equals(SwitchSafetyShim.safeConversationId("a_B-9")));
    check("null is empty", "".equals(SwitchSafetyShim.safeConversationId(null)));
    check("empty is empty", "".equals(SwitchSafetyShim.safeConversationId("")));
    check("a dot is refused", "".equals(SwitchSafetyShim.safeConversationId("vi.1")));
    check("a slash is refused", "".equals(SwitchSafetyShim.safeConversationId("a/b")));
    check("a hash is refused", "".equals(SwitchSafetyShim.safeConversationId("a#b")));
    check("a space is refused", "".equals(SwitchSafetyShim.safeConversationId("a b")));
    check("more than 80 characters are refused",
        "".equals(SwitchSafetyShim.safeConversationId("aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa")));
    check("80 characters pass",
        "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa".equals(
            SwitchSafetyShim.safeConversationId("aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa")));
  }

  private static void testShimSource() {
    String js = SwitchSafetyShim.SHIM_JS;
    check("the shim guards against a second install", js.startsWith("(function(){if(window.__viReturn)return;"));
    check("the record holds tracks, sends and the last input",
        js.contains("var st={tracks:[],sending:0,lastInput:Date.now()};window.__viReturn=st;"));
    check("input, key, touch, pointer, scroll, wheel and paste all count as input",
        js.contains("['pointerdown','keydown','input','touchstart','scroll','wheel','paste']"));
    check("the input listeners sit in the capture phase",
        js.contains("for(var i=0;i<evs.length;i++){document.addEventListener(evs[i],bump,true)}"));
    check("getUserMedia is wrapped, not replaced",
        js.contains("if(md&&typeof md.getUserMedia==='function'){var g=md.getUserMedia;")
            && js.contains("md.getUserMedia=function(c){var p=g.apply(md,arguments);"));
    check("every granted track is remembered", js.contains("st.tracks.push(ts[j])"));
    check("a rejected microphone request still rejects", js.contains("function(e){throw e})"));
    check("only mutating requests are counted",
        js.contains("if(m!=='GET'&&m!=='HEAD'&&m!=='OPTIONS'){st.sending++;"));
    check("the method is read upper-cased", js.contains("||'GET').toUpperCase()"));
    check("a settled send is forgotten, success or failure",
        js.contains("var done=function(){st.sending=Math.max(0,st.sending-1)};")
            && js.contains("return f.apply(window,arguments).then(function(r){done();return r},function(e){done();throw e})}"));
    check("a send's own reply is passed through, the old shape cannot return",
        !js.contains(".then(done,"));
    check("fetch is wrapped once only",
        js.contains("if(typeof f==='function'&&!f.__viReturn){") && js.contains("w.__viReturn=true;window.fetch=w"));
    check("the shim runs as one expression", js.endsWith("})()"));
  }

  private static void testProbeSource() {
    String js = SwitchSafetyShim.PROBE_JS;
    check("the probe reads busy on its own error", js.endsWith("}catch(e){return '1|error|||0'}})()"));
    check("text-like fields are the ones looked at",
        js.contains("document.querySelectorAll('textarea,input:not([type]),input[type=text],input[type=search],")
            && js.contains("input[type=email],input[type=tel],input[type=password],[contenteditable]');"));
    check("disabled and unrendered fields are skipped",
        js.contains("if(!el||el.disabled||!el.getClientRects().length)continue;"));
    check("an editable's text and a field's value are both read",
        js.contains("var v=el.isContentEditable?String(el.textContent||''):(typeof el.value==='string'?el.value:'');"));
    check("whitespace alone is not text", js.contains("if(v.replace(/\\s/g,'').length){busy='text'}"));
    check("a live record button is busy", js.contains("document.querySelector('.mic-btn-rec')){busy='recording'}"));
    check("a transcribing record button is busy",
        js.contains("document.querySelector('.mic-btn-inline[disabled]')){busy='transcribing'}"));
    check("ended tracks are pruned before they count",
        js.contains("if(!st.tracks[j]||st.tracks[j].readyState!=='live'){st.tracks.splice(j,1)}}"));
    check("a live microphone is busy", js.contains("if(st.tracks.length){busy='microphone'}"));
    check("a send in flight is busy", js.contains("else if(st.sending>0){busy='sending'}"));
    check("idle time is measured from the last input", js.contains("if(st){idle=Date.now()-st.lastInput}"));
    check("view and conversation come from the PWA state",
        js.contains("try{if(typeof state==='object'&&state){view=String(state.view||'');")
            && js.contains("conv=String(state.conversationId||'')}}catch(e){}"));
    check("every text field is URI-encoded",
        js.contains("'+encodeURIComponent(busy)+'|'+encodeURIComponent(view)+'|'")
            && js.contains("+encodeURIComponent(conv)+'|'+idle"));
    check("the row has five fields in a fixed order", js.contains("(busy?'1':'0')+'|'"));
  }

  /** The node probe (test/probes/probe-switch-shim.mjs) reads both constants
   *  out of this source file; a Java escape the probe cannot read as
   *  JavaScript would make that probe test something other than the shipped
   *  snippet. */
  private static void testProbeExecutesInNodeHarnessShape() throws Exception {
    Path src = Paths.get("app", "src", "main", "java", "com", "personalagentos", "voiceinbox",
        "SwitchSafetyShim.java");  // android namespace com/personalagentos/voiceinbox
    String source = new String(Files.readAllBytes(src), StandardCharsets.UTF_8);
    check("SHIM_JS is declared once as a public static final String",
        occurrences(source, "public static final String SHIM_JS =") == 1);
    check("PROBE_JS is declared once as a public static final String",
        occurrences(source, "public static final String PROBE_JS =") == 1);
    check("neither constant uses a unicode escape (the node probe could not read it)",
        !source.contains("\\u"));
    check("neither constant uses a Java-only escape", !source.contains("\\0"));
    Path probe = Paths.get("test", "probes", "probe-switch-shim.mjs");
    check("the node probe exists", Files.isRegularFile(probe));
    if (Files.isRegularFile(probe)) {
      String p = new String(Files.readAllBytes(probe), StandardCharsets.UTF_8);
      check("the node probe reads this source file", p.contains("SwitchSafetyShim.java"));
      check("the node probe evaluates both constants", p.contains("SHIM_JS") && p.contains("PROBE_JS"));
    }
  }

  private static int occurrences(String haystack, String needle) {
    int count = 0;
    int idx = 0;
    while ((idx = haystack.indexOf(needle, idx)) >= 0) {
      count++;
      idx += needle.length();
    }
    return count;
  }

  private static void check(String label, boolean ok) {
    checks++;
    if (!ok) {
      failures++;
      System.out.println("FAIL: " + label);
    }
  }
}
