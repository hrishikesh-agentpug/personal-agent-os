# pa self-improver systemic stage (extracted from pa/CLAUDE.md 2026-11-27)

Full wording of the systemic-findings bullets whose rule headlines stay in
`pa/CLAUDE.md`. Topic pipeline detail: `docs/self-improver-pipeline.md`. Read the named
section before touching the systemic stage or the drift self-heal.

## § systemic-seam — systemic orchestration seam + environmental-CI gate (2026-09-28)

- **`lib/systemic-findings.ts` is the self-improver's systemic orchestration seam (2026-09-28)**: `prepareSystemicStage`/`completeSystemicStage`/`commitSystemicWindow` run detector-census → RCA → filing; the watermark (`systemic-findings.json`'s `lastWindowUntil`) advances only after send, and a failed stage surfaces as a "Detector issues" line. Environmental-CI gate (2026-10-17; producer RETIRED 2026-10-28 — nothing writes `ci-verification-deferred`; its readers stay intact): a billing-blocked Actions run is the one environmental class — fully silent, never reverts/pages. Detail in docs/self-improver-pipeline.md.

## § ai-413 — quota-contract-drift self-heal (2026-10-11)

- **AI-413 quota-contract-drift self-heal wired into `prepareSystemicStage` (2026-10-11)**: a D11 RCA `fix_class: 'code'` row re-derives drift over the census window and lands PENDING parser-fix drafts. Report-only — auto-apply needs `autoApplyFamilies` + code-fixer floors. **Worker stdout is UNREDACTED at the exec seam; worker-output text persisted into a draft must pass `redactSecrets` at the wiring.** Draft mechanics: `docs/self-improver-pipeline.md`.
