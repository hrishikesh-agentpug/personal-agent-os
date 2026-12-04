/**
 * Scheduled arms FS reader (scheduled-visibility wave S2, 2026-11-04).
 *
 * Reads ~/.pa/reminders.json for voice_inbox_resume arms. The writer is
 * condition_resume.py (markers) and the two-step add_reminder recipe (bare
 * reminders). This reader is the fallback surface for pre-wave arms and the
 * primary surface for bare reminders — ledger markers are the source of truth
 * for post-wave arms (newest-wins, §0 marker contract).
 *
 * Glance-sessions.ts pattern: synchronous readFileSync + whole-file TTL cache
 * (5000 ms), fail-open ([] on missing/corrupt/locked), __resetScheduledArmsForTests
 * seam. Server reads pa-owned state fail-open.
 */

import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { paHome } from './config.js';

export interface ScheduledArmRow {
  conversation_id: string;
  label: string;
  condition: string | null;
  nextCheckMs: number;
  crId: string | null;
  source: 'condition-resume' | 'reminder';
}

const CONVERSATION_ID_RE = /^vi-[A-Za-z0-9_-]+$/;

let cachedArms: Map<string, ScheduledArmRow[]> | null = null;
let cacheExpiresAt = 0;
const TTL_MS = 5000;

function parseISOToMs(iso: string): number {
  const ms = Date.parse(iso);
  return Number.isNaN(ms) ? 0 : ms;
}

function clampLabel(label: string, max: number): string {
  const trimmed = label.trim();
  return trimmed.length > max ? trimmed.slice(0, max) : trimmed;
}

function clampCondition(condition: string, max: number): string {
  const trimmed = condition.trim();
  return trimmed.length > max ? trimmed.slice(0, max) : trimmed;
}

function extractCrId(message: string): string | null {
  const match = message.match(/\[cr-([0-9a-f]{8})\]/i);
  return match ? `cr-${match[1].toLowerCase()}` : null;
}

function extractLabelFromBracket(message: string): string | null {
  const match = message.match(/\[([^\]]+)\]:\s*attempt/i);
  return match ? match[1].trim() : null;
}

export function readScheduledArms(conversationId: string): ScheduledArmRow[] {
  if (!CONVERSATION_ID_RE.test(conversationId)) return [];

  const now = Date.now();
  if (cachedArms !== null && now < cacheExpiresAt) {
    return cachedArms.get(conversationId) ?? [];
  }

  const remindersPath = join(paHome(), 'reminders.json');
  let raw: string;
  try {
    raw = readFileSync(remindersPath, 'utf8');
  } catch {
    cachedArms = new Map();
    cacheExpiresAt = now + TTL_MS;
    return [];
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    cachedArms = new Map();
    cacheExpiresAt = now + TTL_MS;
    return [];
  }

  if (!Array.isArray(parsed)) {
    cachedArms = new Map();
    cacheExpiresAt = now + TTL_MS;
    return [];
  }

  const byConversation = new Map<string, ScheduledArmRow[]>();

  for (const entry of parsed) {
    if (!entry || typeof entry !== 'object') continue;

    const resumeAction = (entry as Record<string, unknown>)['resume_action'];
    if (!resumeAction || typeof resumeAction !== 'object') continue;
    if ((resumeAction as Record<string, unknown>)['type'] !== 'voice_inbox_resume') continue;

    const conversationIdFromEntry = (resumeAction as Record<string, unknown>)['conversation_id'];
    if (typeof conversationIdFromEntry !== 'string' || !CONVERSATION_ID_RE.test(conversationIdFromEntry)) continue;

    const dueAt = (entry as Record<string, unknown>)['due_at'];
    const nextCheckMs = typeof dueAt === 'string' ? parseISOToMs(dueAt) : NaN;
    if (Number.isNaN(nextCheckMs)) continue;

    const message = (entry as Record<string, unknown>)['message'];
    const messageStr = typeof message === 'string' ? message : '';
    const prompt = (resumeAction as Record<string, unknown>)['prompt'];
    const promptStr = typeof prompt === 'string' ? prompt : '';

    // cr- arms carry the callback id in the resume instruction
    // (`Condition-gated resume [cr-<8hex>]: …`); condition_resume's mint shape
    // puts the human label in the message bracket (`Condition-gated resume
    // [<label>]: attempt n/m`). crId resolves from either, label from the
    // bracket (falling back to the cr id for bracket-less shapes).
    const crId = extractCrId(messageStr) ?? extractCrId(promptStr);
    let label: string;
    let condition: string | null;
    let source: 'condition-resume' | 'reminder';

    if (crId !== null) {
      const bracketLabel = extractLabelFromBracket(messageStr);
      label = bracketLabel ? clampLabel(bracketLabel, 120) : 'Scheduled follow-up';
      condition = null;
      source = 'condition-resume';
    } else {
      label = clampLabel(messageStr, 120);
      condition = typeof prompt === 'string' ? clampCondition(prompt, 160) : null;
      source = 'reminder';
    }

    const row: ScheduledArmRow = {
      conversation_id: conversationIdFromEntry,
      label,
      condition,
      nextCheckMs,
      crId,
      source,
    };

    const existing = byConversation.get(conversationIdFromEntry) ?? [];
    existing.push(row);
    byConversation.set(conversationIdFromEntry, existing);
  }

  cachedArms = byConversation;
  cacheExpiresAt = now + TTL_MS;

  return byConversation.get(conversationId) ?? [];
}

export function __resetScheduledArmsForTests(): void {
  cachedArms = null;
  cacheExpiresAt = 0;
}