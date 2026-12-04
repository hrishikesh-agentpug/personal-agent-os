/**
 * Mail intake forwarder. Every 5 minutes it posts new Gmail messages to the
 * receiver. Plain Apps Script: no libraries, no AI.
 *
 * Script properties: INTAKE_URL (https origin; a trailing slash is ignored), INTAKE_KEY,
 * CURSOR (epoch seconds), LAST_RUN (JSON), WINDOW_SPAN (seconds, only after a slow
 * collection), SENT_IDS_0..SENT_IDS_39 (ids of accepted messages inside the overlap,
 * as "<id>,<sec>;" entries).
 */

var OVERLAP_SECONDS = 600;
var PAGE_SIZE = 100;
// Counting pages up to this many threads per window.
var MAX_THREADS = 1000;
// A window is narrowed until it holds at most this many threads, so reading their
// messages stays well inside the run time.
var COLLECT_THREADS = 250;
var MAX_MESSAGES_PER_RUN = 200;
var MAX_BATCH_MESSAGES = 25;
// The receiver limits the request body to 20 MiB of bytes.
var MAX_BATCH_BYTES = 19 * 1024 * 1024;
var MAX_FIT_MEASURES = 4;
var HARD_CLIP_HTML = 1000000;
var MAX_RUN_MILLIS = 270000;
// Sent-id memory: shards of "<id>,<sec>;" entries in script properties.
var SHARD_PREFIX = 'SENT_IDS_';
var SHARD_CHARS = 8000;
var MAX_SHARDS = 40;
// A window with too many threads is halved (oldest half kept) while longer than this.
var MIN_WINDOW_SECONDS = 60;
var MAX_NARROW_ROUNDS = 20;

/** Run once by hand: checks the receiver, sets the cursor and the trigger. */
function setup() {
  var props = PropertiesService.getScriptProperties();
  var url = props.getProperty('INTAKE_URL');
  var key = props.getProperty('INTAKE_KEY');
  if (!url) throw new Error('Script property INTAKE_URL is missing');
  if (!key) throw new Error('Script property INTAKE_KEY is missing');
  if (!/^https:[/][/]/i.test(url)) throw new Error('INTAKE_URL must start with https://');
  url = intakeOrigin_(url);

  var code = UrlFetchApp.fetch(url + '/mail-intake/v1/health', {
    method: 'get',
    headers: { 'x-mail-intake-key': key },
    muteHttpExceptions: true
  }).getResponseCode();
  if (code !== 200) throw new Error('Receiver health check failed: http ' + code);

  if (!props.getProperty('CURSOR')) {
    props.setProperty('CURSOR', String(Math.floor(Date.now() / 1000) - 86400));
  }
  ScriptApp.getProjectTriggers().forEach(function (trigger) {
    if (trigger.getHandlerFunction() === 'forwardNewMail') ScriptApp.deleteTrigger(trigger);
  });
  ScriptApp.newTrigger('forwardNewMail').timeBased().everyMinutes(5).create();
  return 'setup complete: receiver reachable, trigger every 5 minutes';
}

/** Trigger handler. */
function forwardNewMail() {
  var started = Date.now();
  var lock = LockService.getScriptLock();
  if (!lock.tryLock(1000)) return;
  try {
    var run = {
      at: new Date(started).toISOString(), ok: true, found: 0, stored: 0, duplicate: 0, batches: 0,
      windowEnd: null, narrowed: 0, leftOver: false, remembered: 0
    };
    var props = PropertiesService.getScriptProperties();
    try {
      sendNewMail_(props, run, started);
    } catch (err) {
      run.ok = false;
      run.error = String((err && err.message) || err);
    }
    props.setProperty('LAST_RUN', JSON.stringify(run));
  } finally {
    lock.releaseLock();
  }
}

/** Shows the cursor, the last run, the trigger count and the sent-id shard count. */
function status() {
  var props = PropertiesService.getScriptProperties();
  var cursor = props.getProperty('CURSOR');
  var lastRun = props.getProperty('LAST_RUN');
  var result = {
    cursor: cursor ? Number(cursor) : null,
    lastRun: lastRun ? JSON.parse(lastRun) : null,
    triggers: ScriptApp.getProjectTriggers().length,
    shards: Object.keys(loadSent_(props).values).length
  };
  Logger.log(JSON.stringify(result));
  return result;
}

function sendNewMail_(props, run, started) {
  var raw = props.getProperty('CURSOR');
  var cursor = raw ? Number(raw) : NaN;
  if (!isFinite(cursor)) throw new Error('no cursor, run setup');

  // INTAKE_URL can change after setup(): never send the key or mail over plain http.
  var origin = props.getProperty('INTAKE_URL');
  if (!/^https:[/][/]/i.test(origin || '')) throw new Error('INTAKE_URL must start with https://');

  var lo = cursor - OVERLAP_SECONDS;
  var now = Math.floor(Date.now() / 1000);
  var hi = now;
  var span = Number(props.getProperty('WINDOW_SPAN'));
  // A window never ends at or before cursor + 1: the threads of mail already sent (the
  // overlap) also count, and a slice made only of them would make no progress. When
  // halving would cross that line the larger window is used as it is.
  var floorEnd = cursor + 1;
  var win = findWindow_(lo, spanEnd_(lo, span, hi, floorEnd), floorEnd);
  if (win.truncated && lo < cursor - 1) {
    // 1000+ threads even at the floor: the overlap (already-sent mail) crowds the count, and
    // the cut oldest threads may hold unsent mail. Drop the overlap for this run: from
    // cursor - 1 the window narrows freely, so nothing unsent is cut and the run moves on.
    lo = cursor - 1;
    win = findWindow_(lo, spanEnd_(lo, span, hi, floorEnd), floorEnd);
    run.overlapDropped = true;
  }
  run.windowEnd = win.windowEnd;
  run.narrowed = win.narrowed;

  var sent = loadSent_(props);
  var collected = collectMessages_(win, lo, sent, started);
  if (collected.timedOut) {
    // Collection alone was too slow: send nothing, keep the cursor, retry a smaller window.
    props.setProperty('WINDOW_SPAN', String(Math.floor((win.windowEnd - lo) / 2)));
    run.leftOver = true;
    run.remembered = countRemembered_(sent, cursor);
    return;
  }
  props.deleteProperty('WINDOW_SPAN');
  run.found = collected.items.length;
  run.leftOver = collected.leftOver;
  var batches = makeBatches_(collected.items);
  var url = intakeOrigin_(origin) + '/mail-intake/v1/messages';
  var key = props.getProperty('INTAKE_KEY');
  var allSent = true;

  for (var i = 0; i < batches.length; i++) {
    if (Date.now() - started >= MAX_RUN_MILLIS) { allSent = false; break; }
    var batch = batches[i];
    var response = UrlFetchApp.fetch(url, {
      method: 'post',
      contentType: 'application/json',
      headers: { 'x-mail-intake-key': key },
      payload: JSON.stringify({ v: 1, messages: batch.messages }),
      muteHttpExceptions: true
    });
    var code = response.getResponseCode();
    var body = code === 200 ? parseJson_(response.getContentText()) : null;
    if (!body || body.ok !== true) throw new Error('http ' + code);

    batch.entries.forEach(function (entry) { sent.ids[entry.id] = entry.sec; });
    cursor = Math.max(cursor, batch.newest);
    saveState_(props, sent, cursor);
    run.stored += body.stored.length;
    run.duplicate += body.duplicate.length;
    run.batches += 1;
  }

  // A narrowed window (windowEnd before now) that was fully delivered carries the cursor
  // over an empty or already-sent stretch. A window that reaches now keeps the cursor at
  // the newest delivered message, so late mail dated before now is still caught.
  if (allSent && !collected.leftOver && !win.truncated && win.windowEnd < now && win.windowEnd > cursor) {
    cursor = win.windowEnd;
    saveState_(props, sent, cursor);
  }
  if (!allSent) run.leftOver = true;
  run.remembered = countRemembered_(sent, cursor);
}

/** The window end for a stored WINDOW_SPAN (relative to lo), ignored when it would end at or before floorEnd. */
function spanEnd_(lo, span, hi, floorEnd) {
  return span > 0 && lo + span > floorEnd && lo + span < hi ? lo + span : hi;
}

function countRemembered_(sent, cursor) {
  return Object.keys(sent.ids).filter(function (id) {
    return sent.ids[id] > cursor - OVERLAP_SECONDS;
  }).length;
}

/**
 * Counts threads for after:lo before:hi without reading messages (paging up to
 * MAX_THREADS). While the count exceeds COLLECT_THREADS and the window is longer than
 * MIN_WINDOW_SECONDS, hi moves to the middle (the OLDEST half is kept) but never to floorEnd
 * or below (the window is then used as it is), at most MAX_NARROW_ROUNDS times. Returns {threads, truncated, windowEnd, narrowed};
 * `truncated` means the count reached MAX_THREADS even in the final window.
 * Gmail's bounds are exclusive: a message matches when after < time < before.
 */
function findWindow_(lo, hi, floorEnd) {
  var narrowed = 0;
  for (;;) {
    var query = 'after:' + lo + ' before:' + hi + ' -in:sent -in:drafts -in:chats';
    var threads = [];
    for (var start = 0; start < MAX_THREADS; start += PAGE_SIZE) {
      var page = GmailApp.search(query, start, PAGE_SIZE);
      for (var i = 0; i < page.length; i++) threads.push(page[i]);
      if (page.length < PAGE_SIZE) break;
    }
    if (threads.length <= COLLECT_THREADS || hi - lo <= MIN_WINDOW_SECONDS || narrowed >= MAX_NARROW_ROUNDS ||
        lo + Math.floor((hi - lo) / 2) <= floorEnd) {
      return { threads: threads, truncated: threads.length >= MAX_THREADS, windowEnd: hi, narrowed: narrowed };
    }
    hi = lo + Math.floor((hi - lo) / 2);
    narrowed++;
  }
}

/**
 * Messages of the window's threads with lo < second <= windowEnd, not drafts, not own
 * mail, not in the sent-id memory; oldest first by (millis, id), capped.
 * Returns {items, leftOver, timedOut}; timedOut means collection passed MAX_RUN_MILLIS / 2
 * and nothing may be sent (the threads read so far are the newest, not the oldest).
 */
function collectMessages_(win, lo, sent, started) {
  var self = String(Session.getEffectiveUser().getEmail()).toLowerCase();
  var items = [];
  for (var t = 0; t < win.threads.length; t++) {
    if (Date.now() - started > MAX_RUN_MILLIS / 2) return { items: [], leftOver: true, timedOut: true };
    var thread = win.threads[t];
    thread.getMessages().forEach(function (message) {
      var millis = message.getDate().getTime();
      var sec = Math.floor(millis / 1000);
      if (sec <= lo || sec > win.windowEnd || sent.ids[message.getId()] !== undefined) return;
      if (!message.isDraft() && addressOf_(message.getFrom()) !== self) {
        items.push({ thread: thread, message: message, millis: millis, id: message.getId() });
      }
    });
  }
  items.sort(function (a, b) {
    return a.millis - b.millis || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0);
  });
  return { items: items.slice(0, MAX_MESSAGES_PER_RUN), leftOver: items.length > MAX_MESSAGES_PER_RUN, timedOut: false };
}

/**
 * Reads every sent-id shard with one getProperties() call.
 * Returns {ids: {id: sec}, values: {shardKey: stringValue}}.
 */
function loadSent_(props) {
  var all = props.getProperties();
  var memory = { ids: {}, values: {} };
  Object.keys(all).forEach(function (name) {
    if (!/^SENT_IDS_[0-9]+$/.test(name)) return;
    memory.values[name] = String(all[name]);
    String(all[name]).split(';').forEach(function (entry) {
      var comma = entry.lastIndexOf(',');
      var sec = Number(entry.slice(comma + 1));
      if (comma > 0 && isFinite(sec)) memory.ids[entry.slice(0, comma)] = sec;
    });
  });
  return memory;
}

/**
 * Prunes entries with sec <= cursor - OVERLAP_SECONDS, packs the rest oldest first into
 * shards of at most SHARD_CHARS characters (at most MAX_SHARDS; beyond that the oldest
 * entries are dropped and may return as duplicates), writes the shards that changed,
 * deletes unused shard keys, then stores the cursor.
 */
function saveState_(props, memory, cursor) {
  var limit = cursor - OVERLAP_SECONDS;
  var list = [];
  Object.keys(memory.ids).forEach(function (id) {
    if (memory.ids[id] > limit) list.push({ id: id, sec: memory.ids[id], text: id + ',' + memory.ids[id] + ';' });
    else delete memory.ids[id];
  });
  list.sort(function (a, b) { return a.sec - b.sec || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0); });

  var shards = packShards_(list);
  if (shards.length > MAX_SHARDS) {
    // Over capacity: keep the newest entries that fit, drop the oldest.
    var kept = {};
    packShards_(list.slice().reverse(), MAX_SHARDS).forEach(function (shard) {
      shard.entries.forEach(function (entry) { kept[entry.id] = true; });
    });
    list.forEach(function (entry) { if (!kept[entry.id]) delete memory.ids[entry.id]; });
    list = list.filter(function (entry) { return kept[entry.id]; });
    shards = packShards_(list);
  }

  var values = {};
  shards.forEach(function (shard, index) { values[SHARD_PREFIX + index] = shard.text; });
  Object.keys(values).forEach(function (name) {
    if (memory.values[name] !== values[name]) props.setProperty(name, values[name]);
  });
  Object.keys(memory.values).forEach(function (name) {
    if (!(name in values)) props.deleteProperty(name);
  });
  memory.values = values;
  props.setProperty('CURSOR', String(cursor));
}

/** Greedy packing of {text} entries into shards; `max` caps the shard count. */
function packShards_(list, max) {
  var shards = [];
  var current = null;
  for (var i = 0; i < list.length; i++) {
    if (!current || current.text.length + list[i].text.length > SHARD_CHARS) {
      if (max && shards.length >= max) break;
      current = { text: '', entries: [] };
      shards.push(current);
    }
    current.text += list[i].text;
    current.entries.push(list[i]);
  }
  return shards;
}

/**
 * Greedy batches by count and UTF-8 bytes of the JSON body (the receiver's
 * limit is in bytes). Every message is first fitted to a batch of its own.
 * Each entry is {messages, entries ({id, sec}), newest (epoch seconds)}.
 */
function makeBatches_(items) {
  var envelope = byteLength_(JSON.stringify({ v: 1, messages: [] }));
  var batches = [];
  var current = null;
  var bytes = 0;
  items.forEach(function (item) {
    var fitted = fitPayload_(toPayload_(item.thread, item.message), MAX_BATCH_BYTES - envelope - 1);
    // The +1 is the comma between array items.
    if (!current || current.messages.length >= MAX_BATCH_MESSAGES || bytes + 1 + fitted.bytes > MAX_BATCH_BYTES) {
      current = { messages: [], entries: [], newest: 0 };
      batches.push(current);
      bytes = envelope + fitted.bytes;
    } else {
      bytes += 1 + fitted.bytes;
    }
    current.messages.push(fitted.payload);
    current.entries.push({ id: item.id, sec: Math.floor(item.millis / 1000) });
    current.newest = Math.max(current.newest, Math.floor(item.millis / 1000));
  });
  return batches;
}

/**
 * Makes one message fit `limit` bytes of JSON: htmlBody shrinks first, then
 * plainBody. Each round estimates the cut from the measured excess; at most
 * MAX_FIT_MEASURES measurements, then a hard clip whose size is bounded by
 * construction (at most 6 JSON bytes per UTF-16 unit). Returns {payload, bytes}
 * where bytes is a measured size or, after a hard clip, the limit.
 */
function fitPayload_(payload, limit) {
  for (var round = 0; round < MAX_FIT_MEASURES; round++) {
    var json = JSON.stringify(payload);
    var bytes = byteLength_(json);
    if (bytes <= limit) return { payload: payload, bytes: bytes };
    if (round === MAX_FIT_MEASURES - 1) break;
    var perUnit = bytes / json.length;
    var cut = Math.ceil(((bytes - limit) / perUnit) * 1.1) + 16;
    var fromHtml = Math.min(cut, payload.htmlBody.length);
    payload.htmlBody = cutTail_(payload.htmlBody, fromHtml);
    payload.plainBody = cutTail_(payload.plainBody, Math.min(cut - fromHtml, payload.plainBody.length));
  }
  payload.htmlBody = clip_(payload.htmlBody, HARD_CLIP_HTML);
  return { payload: payload, bytes: limit };
}

/** Removes `n` UTF-16 units from the end, never leaving half a surrogate pair. */
function cutTail_(text, n) {
  if (n <= 0) return text;
  var kept = text.slice(0, Math.max(0, text.length - n));
  var last = kept.charCodeAt(kept.length - 1);
  return last >= 0xD800 && last <= 0xDBFF ? kept.slice(0, -1) : kept;
}

/** UTF-8 byte length, as UrlFetchApp sends the payload. */
function byteLength_(text) {
  return Utilities.newBlob(text).getBytes().length;
}

/** INTAKE_URL without trailing slashes. */
function intakeOrigin_(url) {
  return String(url).replace(/[/]+$/, '');
}

/**
 * Every field is cut to the receiver's limit: one over-limit message would
 * otherwise be rejected on every run and block all mail behind it.
 */
function toPayload_(thread, message) {
  // INBOX and UNREAD keep their slots when user labels hit the 50-label limit.
  var labels = [];
  if (thread.isInInbox()) labels.push('INBOX');
  if (message.isUnread()) labels.push('UNREAD');
  var names = thread.getLabels().map(function (label) { return clip_(label.getName(), 200); });
  labels = names.slice(0, 50 - labels.length).concat(labels);

  return {
    id: message.getId(),
    threadId: thread.getId(),
    receivedAt: message.getDate().toISOString(),
    from: clip_(message.getFrom(), 4000),
    to: clip_(message.getTo(), 4000),
    cc: clip_(message.getCc(), 4000),
    replyTo: clip_(message.getReplyTo(), 4000),
    subject: clip_(message.getSubject(), 2000),
    labels: labels,
    plainBody: clip_(message.getPlainBody(), 2000000),
    htmlBody: clip_(message.getBody(), 5000000),
    attachments: message.getAttachments({ includeInlineImages: false }).slice(0, 100).map(function (file) {
      return {
        name: clip_(file.getName(), 500),
        contentType: clip_(file.getContentType(), 200),
        size: file.getSize()
      };
    }),
    rfc822MessageId: clip_(message.getHeader('Message-ID'), 1000)
  };
}

/** The lowercased address of a From value: the part in <...> if present. */
function addressOf_(from) {
  var text = String(from || '');
  var match = /<([^<>]*)>\s*$/.exec(text);
  return (match ? match[1] : text).trim().toLowerCase();
}

function clip_(value, max) {
  var text = value ? String(value) : '';
  if (text.length <= max) return text;
  var kept = text.slice(0, max);
  var last = kept.charCodeAt(max - 1);
  return last >= 0xD800 && last <= 0xDBFF ? kept.slice(0, -1) : kept;
}

function parseJson_(text) {
  try {
    return JSON.parse(text);
  } catch (err) {
    return null;
  }
}
