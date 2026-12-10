#!/usr/bin/env python3
"""Machine-noise card rules — ONE classifier shared by the card writer and the
backlog purge (operator directive 2026-12-06, voice task vi-1e1c4f1dfce2:
technical machine-made conversations must never reach the inbox — the
existing ones are deleted and new ones are blocked).

Why one module: the 2026-11-17 card-noise wave silenced the families that
existed that day, one emitter at a time, and every job added since minted its
own technical card again (run receipts, push reports, follow-up queues,
backup notices). The single point every machine-made card passes through is
the card writer (task_complete.py --create): the block lives there and reads
THIS table, and purge_mechanical_cards.py deletes the backlog by the same
table. A new family is added HERE — never in a second list elsewhere.

classify(skill, title) returns the rule that names a card as machine noise, or
None for a card the operator should see:

  'run-receipt'    the title starts with 'pa run: ' — the automatic receipt of
                   a skill run — unless the skill's run IS the operator's
                   deliverable (RECEIPT_KEEP_SKILLS).
  'machine-skill'  the card's skill is a machine channel wholesale
                   (NOISE_SKILLS), or the title starts with one of the
                   channel's machine families (NOISE_TITLE_FAMILIES).
  None             OPERATOR_KEEP (a named operator-facing card that rides a
                   machine channel) and every other card.

classify_purge(skill, title) adds 'legacy-skill' — retired internal skills
whose old cards the purge removes. Nothing mints them any more, and the
writer gate deliberately does NOT use it (an operator decision card from a
review skill must never be refused).

Never blocked: 'attention-card' (taps, approvals and pages the operator must
act on) and every skill not named here — mail briefs, Ekadashi, fitness,
invoices, travel, doctor, decision cards, the operator's own answers.

Related, not a duplicate: ledger.ts HOUSEKEEPING_CARD_SKILLS is the app's
READ-side hide of stored housekeeping rows ('pa-delivery', 'lane-progress-watch',
'pa-lane-adoption'); this module decides whether a card is created at all.
"""

from __future__ import annotations

RULE_RECEIPT = "run-receipt"
RULE_SKILL = "machine-skill"
RULE_LEGACY = "legacy-skill"

# A card the operator must act on. Never noise, whatever its title.
NEVER_NOISE_SKILLS = ("attention-card",)

# The automatic receipt of a skill run (run.ts: subject `pa run: <skill>`).
NOISE_TITLE_PREFIX = "pa run: "

# Skills whose run IS the operator's deliverable: their `pa run:` card stays.
# A new skill that reports to the operator goes HERE (one table, never a second list).
# `fitness-sync` was listed here until 2026-12-06: its daily receipt ("coros — 1 new") is
# noise now (the operator called it useless). The sync itself still runs — the weekly Form
# check reads the workouts it pulls — only its card is no longer made.
RECEIPT_KEEP_SKILLS = (
    "credit-card-autopay-watchdog",  # the operator's card-bill-vs-balance check
    "credit-card-bills",             # the monthly credit card bill breakdown
    "portfolio-reports",             # the monthly portfolio report
    "hemir-invoice",                 # the monthly invoice approval
    "monthly-account-transfers",     # the monthly account-transfer report
    "itr-foreign-assets-check",      # the yearly tax-docs check
    "brain-recheck",                 # on demand only: the operator asks for the audit by name
    "worker-dispatch-disk-cascade-diagnostic",  # on demand only
    "add-dir-worker-scope-migration",           # on demand only
    "pii-audit",                     # on demand only
    "daily-digest",                  # on demand only (its cron is retired)
    "weekly-ops-digest",             # on demand only (its cron is retired)
)

# `pa-delivery` alert titles a user can never act on. Everything else on
# pa-delivery — "Paired device signed in", "Daily mail brief · morning", an
# armed watch's result — still reaches the operator. Moved here from
# purge_mechanical_cards.py so ONE table decides what is machinery.
DELIVERY_SKILL = "pa-delivery"
DELIVERY_ALERT_PREFIXES = (
    "Lane silent",
    "bg-orphan:",
    "Skill still running past its catchup budget",
    "Worker exited with code 1:",
    "Skill report unreliable",
    "Skill skipped (lock busy)",
    "Maintenance job failed:",
    "clobber-sentinel",
    "Quota source drift:",
    "Quota state stale",
    "Nonpaged kernel pool",
    "Maintenance ledger stale",
    "reminders-liveness",
    "bus-deliver:",
    "Skill failed:",
    "Skill skipped",
)

# Machine channels: every card they mint is internal machinery.
NOISE_SKILLS = (
    "pa-notify",           # `pa notify` — system alerts, push/backup/worker reports
    "lane-progress-watch", # background check-in machinery
    "pa-lane-adoption",    # silent bookkeeper cards
    "pa-bus",              # inter-session bus messages ("Message from …")
    "coordination",        # condition-gated resume notices
    "cloud-gateway",       # condition-gated resume notices (cloud gateway)
    "self-improver-digest",  # the monthly self-fix digest
)

# A channel that is machinery only for ONE card family: the rest of its cards
# are follow-ups somebody queued, and the card's conversation receives the
# turn's answer (operator-follow-up.ts mode `run` needs the minted card).
NOISE_TITLE_FAMILIES = (
    ("pa-follow-up", "Land or discard"),   # the daily recon's file-backlog nag
    *[(DELIVERY_SKILL, prefix) for prefix in DELIVERY_ALERT_PREFIXES],
)

# (skill, title prefix) pairs the operator DOES want, on a machine channel.
OPERATOR_KEEP = (
    ("pa-notify", "Reminder"),                      # reminders the operator set (Ekadashi …)
    ("pa-notify", "Human-gated blocker alerts"),    # a background job is waiting on the operator
    ("pa-notify", "daily-mail-brief:"),             # the operator's own mail brief failed
    ("pa-notify", "Answer from the app conversation"),
    ("pa-notify", "BeepKart Follow-up:"),         # a business follow-up e-mail arrived
    ("pa-notify", "The inbox app may lose answers"),  # the inbox database split guard (error)
    # The release flow's pages (pa/src/lib/flow/detectors.ts FLOW_SUBJECTS, page.ts):
    # a nightly run that died or stalled is unsupervised unless these reach the
    # operator (operator go 2026-12-10: release-flow alarms must reach the phone).
    ("pa-notify", "Release flow "),                         # alarm: <check>, morning note, test page
    ("pa-notify", "Nightly release stopped"),
    ("pa-notify", "Nightly release skipped"),
    ("pa-notify", "Publication waiting over 24 hours"),
    ("pa-notify", "Public branch moved outside the flow"),
    ("pa-notify", "Public repo rules changed"),
)

# Keep rules matched ANYWHERE in the title, not only at its start. Used where
# the operator's own words cannot be written into this repo (the privacy guard
# refuses a personal name in the family instance's alert) or where the marker
# sits mid-title. `None` as the skill means "any channel".
OPERATOR_KEEP_CONTAINS = (
    ("pa-notify", "assistant is down"),        # the family instance is down
    (None, "Your background check finished"),  # the result of a watch the operator armed
)

# Retired internal skills — purge only (see classify_purge).
LEGACY_SKILLS = (
    "infra", "orchestration", "pa", "routing", "routing-brain", "ai-409",
    "request-status-wave", "test-skill", "security-probe", "git-workflow",
    "pa-maintenance", "pa-auth", "self-improver",
)


def classify(skill: str | None, title: str | None) -> str | None:
    """The writer gate's verdict for a card with this skill and title."""
    skill = (skill or "").strip()
    title = (title or "").strip()
    if not skill or not title:
        return None
    if skill in NEVER_NOISE_SKILLS:
        return None
    for keep_skill, prefix in OPERATOR_KEEP:
        if skill == keep_skill and title.startswith(prefix):
            return None
    for keep_skill, needle in OPERATOR_KEEP_CONTAINS:
        if (keep_skill is None or skill == keep_skill) and needle in title:
            return None
    if title.startswith(NOISE_TITLE_PREFIX):
        return None if skill in RECEIPT_KEEP_SKILLS else RULE_RECEIPT
    if skill in NOISE_SKILLS:
        return RULE_SKILL
    for noise_skill, prefix in NOISE_TITLE_FAMILIES:
        if skill == noise_skill and title.startswith(prefix):
            return RULE_SKILL
    return None


def classify_purge(skill: str | None, title: str | None) -> str | None:
    """The purge's verdict: the gate's rules plus the retired skills."""
    rule = classify(skill, title)
    if rule is not None:
        return rule
    return RULE_LEGACY if (skill or "").strip() in LEGACY_SKILLS else None
