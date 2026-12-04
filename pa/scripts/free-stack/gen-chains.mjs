#!/usr/bin/env node
/**
 * gen-chains — derives the free-stack VERIFIERS/BUILDERS chains from the model
 * catalog + operator prefs (no-defaults wave, 2026-10-29, SPEC WP3).
 *
 * Generation is PRIMARY: lane.sh / lane-v2.sh / doctor.sh eval this script's
 * stdout; the frozen `chains.sh` is only the fail-open floor when this exits
 * non-zero or prints nothing. This replaces the retired weekly
 * promo-catalog-refresh job — the chain is derived at READ time, never written.
 *
 * Inputs (read fresh under PA_HOME, default ~/.pa):
 *   model-catalog.json       — the SOT for live lineups. Unreadable/corrupt
 *                              => exit non-zero, NO stdout (the lane falls back
 *                              to the frozen floor; the catalog-absent arm IS
 *                              the fail-open design, SPEC R6).
 *   model-prefs.json         — operator toggles. Missing/corrupt => everything
 *                              enabled (the loadModelPrefs convention: only a
 *                              literal `false` disables; key = `${cli}/${model}`
 *                              in the raw `--model` spelling).
 *   model-capabilities.json  — the operator-authored overlay; per-model REPLACE
 *                              over the shipped seed, which supplies `ranking`.
 *                              Missing/corrupt => seed only.
 *   model-profiles.json      — the profile store's MEASURED layer
 *                              (.measured.byWorkerModel, keys `cli|id`):
 *                              demote proven-bad, promote proven-good unranked
 *                              (thresholds below). Missing/corrupt/absent
 *                              layer => no measured input at all (fail-open to
 *                              the seed/catalog order, output byte-identical).
 * Seed fallback: pa/dist/src/lib/model-router/profiles-shipped.js via require(),
 * wrapped in try/catch (missing dist => seed absent => unranked catalog order).
 *
 * Output on stdout (bash `eval`-safe, both lists identical, matching today's
 * near-identical lines):
 *   [# role-floor excluded <token> fit=<f> < floor 0.35  ...]  (comment lines,
 *     present only when the role capability floor excluded candidates)
 *   [# measured demoted <token> ok=<0.xx> n=<n>  ...]          (comment lines,
 *     present only when measured stats moved a token)
 *   VERIFIERS="<cli:model tokens>"
 *   BUILDERS="<cli:model tokens>"
 *   MANUAL_ONLY="<cli:model tokens>"   — the manual-only set, parsed verbatim from
 *     chains.sh (ONE source: the floor's line IS the set; the generator never
 *     re-declares it). lane.sh filters these tokens out of every automatic chain
 *     and lets a brief `Runner:` line / LANE_PICK pick them.
 *
 * Token charset is guarded to [A-Za-z0-9._/:-] (the assert_safe_tokens rule —
 * the output is eval'd): any id outside the charset REFUSES the whole run
 * (non-zero, no stdout), it is never silently dropped.
 *
 * ROLE_CLIS is a ROLE LIST (the free-stack CLI set), not a model default;
 * changing it is a deliberate, documented code edit.
 */

import { readFileSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createRequire } from 'node:module';

const SCRIPT_DIR = dirname(fileURLToPath(import.meta.url));
const PA_ROOT = join(SCRIPT_DIR, '..', '..');
const DIST_PROFILES = join(PA_ROOT, 'dist', 'src', 'lib', 'model-router', 'profiles-shipped.js');

export const ROLE_CLIS = ['opencode', 'kilo', 'kgzclaude', 'kgqclaude'];
/** Kaggle-quota CLIs: the lane passes no `-m`, the token is a tag/label only. */
const KG_CLIS = new Set(['kgzclaude', 'kgqclaude']);
const TOKEN_RE = /^[A-Za-z0-9._/:-]+$/;
/** MANUAL_ONLY is a space-separated token LIST; the value is eval'd too. */
const MANUAL_VALUE_RE = /^[A-Za-z0-9._/:-]*( [A-Za-z0-9._/:-]*)*$/;

/**
 * The manual-only set comes from the frozen floor, never a second declaration
 * here (ONE source, operator directive 2026-11-25). Parses the
 * `MANUAL_ONLY="..."` assignment out of a chains.sh source text; '' when the
 * file has no such line (fail-open — the lane's `${MANUAL_ONLY:-}` default).
 */
export function parseManualOnly(source) {
  const m = /^\s*MANUAL_ONLY="([^"]*)"/m.exec(source || '');
  return m ? m[1] : '';
}

/**
 * Measured-performance reordering thresholds (lane-learning wave, 2026-11-13):
 * a token with >= MEASURED_MIN_N measured runs is DEMOTED to the non-kg tail
 * below MEASURED_DEMOTE_OK and — when it sits in the UNRANKED block — PROMOTED
 * to just after the ranked block at >= MEASURED_PROMOTE_OK. Ranked tokens
 * never move UP (operator/seed ranking authority); kg tokens stay LAST
 * unconditionally (labels, no model attribution). Fail-open: any absent or
 * non-numeric cell counts as no data and today's derivation is unchanged.
 */
export const MEASURED_MIN_N = 15;
export const MEASURED_DEMOTE_OK = 0.4;
export const MEASURED_PROMOTE_OK = 0.9;

/** The measured cell for `cli|id`, or null when absent or non-numeric. */
export function measuredFor(measured, cli, id) {
  if (!measured || typeof measured !== 'object') return null;
  const cell = measured[`${cli}|${id}`];
  if (!cell || typeof cell !== 'object') return null;
  const n = cell.n;
  const successRate = cell.successRate;
  if (typeof n !== 'number' || !Number.isFinite(n)) return null;
  if (typeof successRate !== 'number' || !Number.isFinite(successRate)) return null;
  return { n, successRate };
}

function readJsonStrict(path) {
  // Strict read for the catalog: any failure => null => the caller refuses.
  try {
    return JSON.parse(readFileSync(path, 'utf8'));
  } catch {
    return null;
  }
}

function readJsonTolerant(path) {
  // Tolerant read for prefs/capabilities: absence degrades, never refuses.
  return readJsonStrict(path);
}

export function paHomeDir() {
  return process.env.PA_HOME || join(process.env.HOME || process.env.USERPROFILE || '', '.pa');
}

/** Shipped-seed ranking lookup (the compiled profiles module), or null. */
export function loadSeedModels() {
  try {
    const requireCjs = createRequire(import.meta.url);
    const mod = requireCjs(DIST_PROFILES);
    const models = mod && mod.SHIPPED_PROFILES && mod.SHIPPED_PROFILES.models;
    if (models && typeof models === 'object') return models;
  } catch {
    // missing/stale dist => seed absent => unranked catalog order (fail-open).
  }
  return null;
}

/**
 * Per-model REPLACE precedence (WP-17): the runtime overlay entry IS the
 * model's truth; the seed applies only where the overlay is silent.
 *
 * KEY SCHEME: capabilities keys are the id spellings of the spec's E-list,
 * which MIX forms — opencode ids are `cli/model` (`opencode/opencode/deepseek-
 * v4.1-flash-free`), kilo ids are the bare model (`kilo/poolside/laguna-
 * s-2.1:free`, which already carries the kilo vendor prefix), zclaude ids are
 * bare (`glm-5.3`). The lookup therefore tries BOTH the `cli/model` global
 * spelling and the raw catalog id, first hit wins.
 */
function rankingOf(cli, id, capabilities, seed) {
  const models = (cap) => (cap && cap.models) || null;
  const hasRanking = (p) => p && p.ranking && typeof p.ranking.position === 'number';
  for (const key of [`${cli}/${id}`, id]) {
    const overlay = models(capabilities) && models(capabilities)[key];
    if (hasRanking(overlay)) return overlay.ranking;
    const shipped = seed && seed[key];
    if (hasRanking(shipped)) return shipped.ranking;
  }
  return null;
}

function cliEnabled(cli, prefs) {
  return !(prefs && prefs.cli && prefs.cli[cli] === false);
}

function modelEnabled(cli, id, prefs) {
  return !(prefs && prefs.model && prefs.model[`${cli}/${id}`] === false);
}

/**
 * POOL SCOPE (team-lead decision B, 2026-10-29 — WP3-REPORT msg thread): the
 * pool is the FREE ids of `live` only. The spec's literal "all live minus
 * prefs-disabled" was empirically refuted: today's catalog leads with paid
 * ids (`google-vertex/claude-fable-5-1@default` — an `@` that also fails the
 * charset guard, so a literal pool refuses EVERY run) and would put ~490 paid
 * models into free lanes. The free filter is the refresh_promo_models.py
 * precedent (`opencode models | grep -i free; kilo models | grep ':free'`),
 * extended with the `/free` arm because kilo's pooled-discover listings
 * (`kilo-auto/free`, `openrouter/free`) end that way — that grep's blind spot
 * is exactly why the old KILO_DISCOVER tail was a curated manual list.
 * TODO(catalog-metadata): when the catalog grows explicit free/paid metadata
 * (per-id `details.free`), upgrade this filter to that flag and retire the
 * suffix heuristic (team-lead condition 2, 2026-10-29; mirrors WP4's brain
 * bullet).
 */
function isFreeId(id) {
  return /(:free|-free|\/free)$/i.test(id);
}

function poolFor(cli, liveIds, prefs) {
  if (!cliEnabled(cli, prefs)) return [];
  return liveIds.filter((id) => modelEnabled(cli, id, prefs) && isFreeId(id));
}

/**
 * Role capability floor (operator decision 2026-11-11): a model whose SHIPPED
 * profile exists and scores below the floor for the role is excluded from that
 * role's chain. Absent/empty strengths = unscored = eligible (never excluded).
 * fit = max(coding, 0.5*agentic + 0.5*tool_use) over present values; neutral
 * 0.5 when none present. FLOOR = 0.35 (matches the router's min_fit default).
 */
const ROLE_FLOOR = 0.35;
const FLOOR_ROLES = new Set(['builder', 'verifier']);

/** fit over the profile's present finite strengths; null when none present. */
function floorFit(strengths) {
  if (!strengths || typeof strengths !== 'object') return null;
  const num = (k) =>
    typeof strengths[k] === 'number' && Number.isFinite(strengths[k]) ? strengths[k] : null;
  const candidates = [];
  const coding = num('coding');
  if (coding !== null) candidates.push(coding);
  const agentic = num('agentic');
  const toolUse = num('tool_use');
  if (agentic !== null || toolUse !== null) {
    candidates.push(0.5 * (agentic ?? 0) + 0.5 * (toolUse ?? 0));
  }
  return candidates.length === 0 ? null : Math.max(...candidates);
}

export function roleFloorEligible(strengths, role) {
  if (!FLOOR_ROLES.has(role)) return true;
  const fit = floorFit(strengths);
  return fit === null || fit >= ROLE_FLOOR;
}

/** Shipped-seed strengths lookup, same dual-key scheme as rankingOf. */
function strengthsOf(cli, id, seed) {
  for (const key of [`${cli}/${id}`, id]) {
    const shipped = seed && seed[key];
    if (shipped && shipped.strengths && typeof shipped.strengths === 'object') {
      return shipped.strengths;
    }
  }
  return undefined;
}

/**
 * Pure derivation over already-parsed stores. Throws only on the charset
 * guard (refusal); callers treat any throw as "fall back to the floor".
 *
 * @returns {{verifiers: string, builders: string, header: string}} the two
 *   identical token lists plus the `#`-comment block (may be empty) naming
 *   each role-floor exclusion with its fit.
 */
export function generateChains({ catalog, prefs = {}, capabilities = null, seed = null, measured = null, manualOnly = '' }) {
  if (!catalog || catalog.version !== 1 || !catalog.workers || typeof catalog.workers !== 'object') {
    throw new Error('catalog unreadable or wrong shape');
  }
  const tokens = [];
  const seen = new Set();
  const push = (token) => {
    if (seen.has(token)) return; // dedupe, first wins
    if (!TOKEN_RE.test(token)) {
      throw new Error(`token failed charset guard: ${JSON.stringify(token)}`);
    }
    seen.add(token);
    tokens.push(token);
  };

  const ranked = []; // { token, position, order }
  const unranked = []; // tokens, catalog order
  const excluded = []; // { token, fit } — role-floor rejects, named in the header
  // The derived list serves BOTH lanes, so a candidate must clear the floor
  // for builder and verifier to serve either (fit arithmetic is role-identical).
  // Data-driven from the shipped seed only — no blacklists, no names in code.
  const floorEligible = (cli, id) => {
    const strengths = strengthsOf(cli, id, seed);
    if (roleFloorEligible(strengths, 'builder') && roleFloorEligible(strengths, 'verifier')) {
      return true;
    }
    excluded.push({ token: `${cli}:${id}`, fit: floorFit(strengths) });
    return false;
  };
  let order = 0;
  for (const cli of ROLE_CLIS) {
    if (KG_CLIS.has(cli)) continue; // kg tokens appended LAST, after the ordering
    const entry = catalog.workers[cli];
    const live = entry && Array.isArray(entry.live) ? entry.live : [];
    for (const id of poolFor(cli, live, prefs)) {
      if (!floorEligible(cli, id)) continue;
      const token = `${cli}:${id}`;
      const r = rankingOf(cli, id, capabilities, seed);
      if (r) ranked.push({ token, position: r.position, order: order++ });
      else unranked.push(token);
    }
  }
  ranked.sort((a, b) => a.position - b.position || a.order - b.order);
  for (const r of ranked) push(r.token);
  for (const t of unranked) push(t);

  // Measured-performance reordering (lane-learning wave, 2026-11-13): the
  // profile store's measured layer moves PROVEN-BAD tokens to the non-kg tail
  // and PROVEN-GOOD unranked tokens to just after the ranked block. Ranked
  // tokens never move up; a ranked token that measures bad still demotes.
  // Applied BEFORE the kg block, non-kg tokens only (at this point `tokens`
  // holds exactly the non-kg pool). Fail-open: absent/null/malformed cells
  // leave the order byte-identical to the pure ranked/unranked derivation.
  const measuredMoves = [];
  if (measured && typeof measured === 'object') {
    const splitToken = (token) => {
      const i = token.indexOf(':');
      return i === -1 ? null : [token.slice(0, i), token.slice(i + 1)];
    };
    const demoted = [];
    const promoted = [];
    const rankedStayed = [];
    const unrankedStayed = [];
    for (const r of ranked) {
      const p = splitToken(r.token);
      const s = p ? measuredFor(measured, p[0], p[1]) : null;
      if (s && s.n >= MEASURED_MIN_N && s.successRate < MEASURED_DEMOTE_OK) {
        demoted.push({ token: r.token, s });
      } else {
        rankedStayed.push(r.token);
      }
    }
    for (const t of unranked) {
      const p = splitToken(t);
      const s = p ? measuredFor(measured, p[0], p[1]) : null;
      if (s && s.n >= MEASURED_MIN_N && s.successRate < MEASURED_DEMOTE_OK) {
        demoted.push({ token: t, s });
      } else if (s && s.n >= MEASURED_MIN_N && s.successRate >= MEASURED_PROMOTE_OK) {
        promoted.push({ token: t, s });
      } else {
        unrankedStayed.push(t);
      }
    }
    if (demoted.length > 0 || promoted.length > 0) {
      const next = [
        ...rankedStayed,
        ...promoted.map((m) => m.token),
        ...unrankedStayed,
        ...demoted.map((m) => m.token),
      ];
      tokens.length = 0;
      for (const t of next) tokens.push(t);
      // Header tokens reach stdout as comments too, so the same charset guard
      // applies (the tokens themselves were already validated by `push`).
      for (const m of [...demoted, ...promoted]) {
        if (!TOKEN_RE.test(m.token)) {
          throw new Error(`token failed charset guard: ${JSON.stringify(m.token)}`);
        }
      }
      for (const m of demoted) {
        measuredMoves.push(`# measured demoted ${m.token} ok=${m.s.successRate.toFixed(2)} n=${m.s.n}`);
      }
      for (const m of promoted) {
        measuredMoves.push(`# measured promoted ${m.token} ok=${m.s.successRate.toFixed(2)} n=${m.s.n}`);
      }
    }
  }

  // kg tokens LAST (today's position): label = live[0] of the prefs-allowed
  // pool. The free-suffix heuristic does NOT apply — the lane passes no `-m`
  // for kg CLIs, the token is a tag/label only (SPEC WP3).
  for (const cli of ROLE_CLIS) {
    if (!KG_CLIS.has(cli)) continue;
    const entry = catalog.workers[cli];
    const live = entry && Array.isArray(entry.live) ? entry.live : [];
    if (!cliEnabled(cli, prefs)) continue;
    const pool = live
      .filter((id) => modelEnabled(cli, id, prefs))
      .filter((id) => floorEligible(cli, id));
    if (pool.length > 0) push(`${cli}:${pool[0]}`);
  }

  if (tokens.length === 0) {
    // A valid-but-empty derivation would make every brief escalate instantly;
    // refuse so the lane falls back to the frozen floor instead.
    throw new Error('derived chain is empty');
  }
  // MANUAL-ONLY passthrough (operator directive 2026-11-25, "model picks made
  // for a manual prompt that stay out of automatic selection"): the set is NOT
  // re-declared here — the caller passes
  // the value parsed from chains.sh's own MANUAL_ONLY line (see
  // parseManualOnly), so the floor stays the one place to add a model to the
  // manual-only set. This derivation contributes NO manual-only token of its
  // own (the pool filter, the floor screen and the measured walk only ever see
  // catalog workers; zclaude is not in ROLE_CLIS). The value is eval'd by the
  // lane, so it meets the same charset guard as `push` — a hostile value
  // REFUSES the whole run (non-zero, no stdout), it is never sanitized.
  if (!MANUAL_VALUE_RE.test(manualOnly)) {
    throw new Error(`MANUAL_ONLY value failed charset guard: ${JSON.stringify(manualOnly)}`);
  }
  // Header comment block: states why a model is missing from the derived
  // chain. Header tokens reach stdout too (as comments), so the same charset
  // guard applies — a hostile id refuses the whole run, it is never injected.
  const header = excluded
    .map((e) => {
      if (!TOKEN_RE.test(e.token)) {
        throw new Error(`token failed charset guard: ${JSON.stringify(e.token)}`);
      }
      return `# role-floor excluded ${e.token} fit=${Number(e.fit).toFixed(2)} < floor ${ROLE_FLOOR}`;
    })
    .concat(measuredMoves)
    .join('\n');
  const joined = tokens.join(' ');
  return {
    verifiers: `VERIFIERS="${joined}"`,
    builders: `BUILDERS="${joined}"`,
    header,
    manualOnly,
  };
}

function main() {
  const home = paHomeDir();
  const catalog = readJsonStrict(join(home, 'model-catalog.json'));
  if (!catalog) {
    // Unreadable/corrupt catalog => non-zero, NO stdout => the lane falls back.
    process.exitCode = 1;
    return;
  }
  const prefs = readJsonTolerant(join(home, 'model-prefs.json')) || {};
  const capabilities = readJsonTolerant(join(home, 'model-capabilities.json'));
  const profiles = readJsonTolerant(join(home, 'model-profiles.json'));
  const seed = loadSeedModels();
  // The manual-only set is read from the floor's OWN line (ONE source). The
  // floor file lives beside this script; an unreadable floor parses as ''
  // (fail-open, matching the lane's ${MANUAL_ONLY:-} default).
  let chainsSource = '';
  try {
    chainsSource = readFileSync(join(SCRIPT_DIR, 'chains.sh'), 'utf8');
  } catch {
    chainsSource = '';
  }
  let out;
  try {
    out = generateChains({
      catalog,
      prefs,
      capabilities,
      seed,
      measured: profiles?.measured?.byWorkerModel ?? null,
      manualOnly: parseManualOnly(chainsSource),
    });
  } catch {
    process.exitCode = 1;
    return;
  }
  const header = out.header ? `${out.header}\n` : '';
  process.stdout.write(`${header}${out.verifiers}\n${out.builders}\nMANUAL_ONLY="${out.manualOnly}"\n`);
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  main();
}
