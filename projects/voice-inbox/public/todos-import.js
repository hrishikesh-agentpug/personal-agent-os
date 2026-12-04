'use strict';

/*
 * To-do transfer import page script (WP-1, 2026-11-13).
 *
 * Runs on todos-import.html. The payload rides the URL hash as a URL-encoded
 * JSON array of strings; this script merges it into the app's local to-do
 * list (localStorage key 'vi.todos'), clears the hash so a reload cannot
 * re-trigger, and renders a plain confirmation. Everything is built inside
 * one IIFE (no globals leak), all dynamic content uses createElement +
 * textContent ONLY — payload strings are untrusted URL data — and there are
 * no network calls and no timers.
 */
(function () {
  var PAYLOAD_MAX = 50; // max entries accepted from one transfer link
  var TODO_MAX = 200; // same cap policy as app.js TODO_MAX (keep the LAST 200)
  var STORE_KEY = 'vi.todos';

  /**
   * Parse the raw location.hash (INCLUDING the leading '#', or '') into an
   * array of non-empty trimmed strings. Tolerates anything: a missing '#',
   * non-JSON, JSON that is not an array, non-string entries, empty or
   * whitespace-only strings (filtered), malformed percent-encoding. Never
   * throws; caps at PAYLOAD_MAX entries.
   */
  function parseTodoPayload(hashString) {
    try {
      if (typeof hashString !== 'string') return [];
      var raw = hashString.charAt(0) === '#' ? hashString.slice(1) : hashString;
      raw = raw.trim();
      if (!raw) return [];
      var decoded;
      try {
        decoded = decodeURIComponent(raw);
      } catch (err) {
        decoded = raw; // malformed percent-encoding: try the raw text as-is
      }
      var parsed = JSON.parse(decoded);
      if (!Array.isArray(parsed)) return [];
      var out = [];
      for (var i = 0; i < parsed.length && out.length < PAYLOAD_MAX; i++) {
        var item = parsed[i];
        if (typeof item !== 'string') continue;
        var trimmed = item.trim();
        if (!trimmed) continue;
        out.push(trimmed);
      }
      return out;
    } catch (err) {
      return [];
    }
  }

  /**
   * A fresh unique id per appended item: crypto.randomUUID() when the
   * platform provides it, else a time+random fallback.
   */
  function todoUniqueId() {
    try {
      if (typeof crypto !== 'undefined' && crypto && typeof crypto.randomUUID === 'function') {
        return crypto.randomUUID();
      }
    } catch (err) { /* fall through to the manual id */ }
    return 'ti-' + Date.now() + '-' + Math.random().toString(36).slice(2, 10);
  }

  /**
   * Merge vi.todos-shaped `existing` with the incoming string list. Returns a
   * NEW array: existing first, then each incoming string whose exact text is
   * not already present in existing (or earlier in incoming), appended as
   * { id, text, done: false, createdAt: Date.now() }. Final length is capped
   * at TODO_MAX keeping the LAST 200. Never throws, never mutates the inputs.
   */
  function mergeTodos(existing, incoming) {
    try {
      var base = Array.isArray(existing) ? existing : [];
      var add = Array.isArray(incoming) ? incoming : [];
      var seen = new Set();
      for (var i = 0; i < base.length; i++) {
        var t = base[i];
        if (t && typeof t.text === 'string') seen.add(t.text);
      }
      var merged = base.slice();
      for (var j = 0; j < add.length; j++) {
        var text = add[j];
        if (typeof text !== 'string' || !text || seen.has(text)) continue;
        seen.add(text);
        merged.push({ id: todoUniqueId(), text: text, done: false, createdAt: Date.now() });
      }
      return merged.length > TODO_MAX ? merged.slice(merged.length - TODO_MAX) : merged;
    } catch (err) {
      return Array.isArray(existing) ? existing.slice() : [];
    }
  }

  /**
   * Read and validate the stored to-do list from a localStorage-like object.
   * Anything that is not an Array, or entries that are not objects with a
   * string `text` and a boolean `done`, is dropped. Returns the validated
   * array (possibly []).
   */
  function readStoredTodos(storage) {
    try {
      var raw = storage.getItem(STORE_KEY);
      if (typeof raw !== 'string') return [];
      var parsed = JSON.parse(raw);
      if (!Array.isArray(parsed)) return [];
      var out = [];
      for (var i = 0; i < parsed.length; i++) {
        var item = parsed[i];
        if (
          item && typeof item === 'object' &&
          typeof item.text === 'string' &&
          typeof item.done === 'boolean'
        ) {
          out.push(item);
        }
      }
      return out;
    } catch (err) {
      return [];
    }
  }

  /**
   * Parse the payload, merge into the stored list, persist only when the
   * list grew, clear the hash so a reload cannot re-trigger, and render a
   * plain confirmation (createElement + textContent only) plus a back link.
   */
  function main() {
    var payload = parseTodoPayload(location.hash);
    var existing = readStoredTodos(localStorage);
    var merged = mergeTodos(existing, payload);
    // Count by TEXT, never by position or id: position lies once the 200 cap
    // trims existing entries off the front (all new items still land), and
    // stored entries may lack an id. mergeTodos skips every text already in
    // existing, so a merged entry absent from existingTexts is exactly one
    // added item.
    var existingTexts = new Set();
    for (var i = 0; i < existing.length; i++) {
      existingTexts.add(existing[i].text);
    }
    var addedItems = [];
    for (var j = 0; j < merged.length; j++) {
      if (!existingTexts.has(merged[j].text)) addedItems.push(merged[j]);
    }

    var storageFailed = false;
    if (merged.length !== existing.length) {
      try {
        localStorage.setItem(STORE_KEY, JSON.stringify(merged));
      } catch (err) {
        // quota full / storage denied: keep going — the failure renders
        // below instead of silently killing the page.
        storageFailed = true;
      }
    }
    var persisted = merged.length !== existing.length && !storageFailed;
    try {
      history.replaceState(null, '', location.pathname);
    } catch (err) { /* a stale hash is harmless */ }

    var app = document.getElementById('app');
    if (!app) return;
    while (app.firstChild) app.removeChild(app.firstChild);

    if (storageFailed) {
      // Nothing was saved — say ONLY that. No "Added" claim, no list, no
      // totals: the list on disk did not change.
      var failedLine = document.createElement('p');
      failedLine.textContent = 'Could not save — storage full or blocked.';
      app.appendChild(failedLine);
    } else if (persisted) {
      var addedLine = document.createElement('p');
      addedLine.textContent = 'Added ' + addedItems.length + ' to-do(s) to your list.';
      app.appendChild(addedLine);

      var list = document.createElement('ul');
      for (var k = 0; k < addedItems.length; k++) {
        var li = document.createElement('li');
        li.textContent = addedItems[k];
        list.appendChild(li);
      }
      app.appendChild(list);

      var active = 0;
      for (var m = 0; m < merged.length; m++) {
        if (!merged[m].done) active++;
      }
      var totals = document.createElement('p');
      totals.textContent = active + ' active of ' + merged.length + ' total';
      app.appendChild(totals);
    } else if (payload.length > 0) {
      var dupes = document.createElement('p');
      dupes.textContent = 'These to-dos are already on your list — nothing was added.';
      app.appendChild(dupes);
    } else {
      var empty = document.createElement('p');
      empty.textContent = 'Open this page from a to-do transfer link.';
      app.appendChild(empty);
    }

    var back = document.createElement('a');
    back.textContent = 'Back to inbox';
    back.href = '/';
    app.appendChild(back);
  }

  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', main);
  } else {
    main();
  }
})();
