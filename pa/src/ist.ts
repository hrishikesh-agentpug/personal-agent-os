// Timezone utilities shared across pa and telegram-bot.
//
// Default = UTC (offset 0). Override via PA_TZ_OFFSET_MINUTES env var
// (minutes east of UTC — e.g., 330 = five and a half hours east,
// PA_TZ_OFFSET_MINUTES=-480 for PST). All helpers call getTzOffsetMs()
// at invocation time so changing the env var takes effect on the next call.
//
// The exported names (toIST/formatIST/todayIST/nowIST/IST_OFFSET_MS and this
// file's name) are historical: they mean "the configured local time", not
// India specifically. Kept unrenamed for import stability.

/** @deprecated Historical constant (never env-aware). The default offset is
 * now 0 (UTC) and the live offset comes from getTzOffsetMs(); kept only for
 * any external callers that imported the constant directly. */
export const IST_OFFSET_MS = 5.5 * 60 * 60 * 1000;

/** Minutes east of UTC of the configured local timezone (default 0 = UTC).
 * The single source of the offset for ist.ts's helpers and the env-ized
 * consumers (routing windows, month windows) alike. */
export function tzOffsetMinutes(): number {
  const raw = process.env.PA_TZ_OFFSET_MINUTES;
  if (raw === undefined || raw === '') return 0;
  const minutes = Number(raw);
  if (!Number.isFinite(minutes)) return 0;
  return minutes;
}

function getTzOffsetMs(): number {
  return tzOffsetMinutes() * 60 * 1000;
}

export function toIST(date: Date): Date {
  return new Date(date.getTime() + getTzOffsetMs());
}

export function todayIST(): string {
  // Returns YYYY-MM-DD in the configured timezone (default UTC)
  const ist = toIST(new Date());
  const y = ist.getUTCFullYear();
  const m = String(ist.getUTCMonth() + 1).padStart(2, '0');
  const d = String(ist.getUTCDate()).padStart(2, '0');
  return `${y}-${m}-${d}`;
}

function tzSuffix(): string {
  const offsetMin = getTzOffsetMs() / 60000;
  const sign = offsetMin >= 0 ? '+' : '-';
  const abs = Math.abs(offsetMin);
  const h = String(Math.floor(abs / 60)).padStart(2, '0');
  const m = String(abs % 60).padStart(2, '0');
  return `${sign}${h}:${m}`;
}

export function nowIST(): string {
  // Returns ISO-8601 timestamp in the configured timezone (default UTC → +00:00)
  const ist = toIST(new Date());
  const y = ist.getUTCFullYear();
  const m = String(ist.getUTCMonth() + 1).padStart(2, '0');
  const d = String(ist.getUTCDate()).padStart(2, '0');
  const h = String(ist.getUTCHours()).padStart(2, '0');
  const min = String(ist.getUTCMinutes()).padStart(2, '0');
  const s = String(ist.getUTCSeconds()).padStart(2, '0');
  return `${y}-${m}-${d}T${h}:${min}:${s}${tzSuffix()}`;
}

export function formatIST(date: Date): string {
  // Returns human-readable "YYYY-MM-DD HH:MM +HH:MM" — the numeric offset of
  // the configured timezone (default +00:00), so log lines never carry a
  // locale-revealing label.
  const ist = toIST(date);
  const y = ist.getUTCFullYear();
  const m = String(ist.getUTCMonth() + 1).padStart(2, '0');
  const d = String(ist.getUTCDate()).padStart(2, '0');
  const h = String(ist.getUTCHours()).padStart(2, '0');
  const min = String(ist.getUTCMinutes()).padStart(2, '0');
  return `${y}-${m}-${d} ${h}:${min} ${tzSuffix()}`;
}
