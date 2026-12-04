> **Post-WP-12 note (2026-11-15): the Telegram bot tree (`projects/telegram-bot/`) was removed. Sections describing bot setup, the bot process, the Task Scheduler task, `pa bot` verbs, TELEGRAM_* envs and the bot log describe FROZEN HISTORY only — the live operator surface is the voice-inbox pwa card + the `pa notify` outbox floor.

# Topic taxonomy (fixed)

> Audience: anyone touching the topic seed, the `topics:` config block, or `pa/scripts/topic_consolidation.py`. The taxonomy is FIXED by default: standing areas come from a universal seed, and runtime callers never mint new ones.

Topics are broad areas of life, never incidents; the broadest-fit area wins. Cross-cutting records (to-dos, contacts, messages) are not areas and file into the bucket. The seed template's standing rows are the runtime source for member topic areas (`pa/src/lib/member-area-templates.ts`); `pa conversation mint` and `setup-topics` remain the operator mint paths.

## The seed

16 standing areas ship in rank order, plus one bucket and the ops rows. Every standing row carries `seed_id`, `rank`, and lowercase alias tokens written to the registry entry's `tokens`.

| rank | name | seed_id | sample aliases |
|---|---|---|---|
| 1 | Health | health | medical, doctor, symptoms, medication, sleep, therapy |
| 2 | Fitness & Sport | fitness-sport | fitness, workout, training, race, running, sport, gym |
| 3 | Family & Relationships | family-relationships | family, partner, children, parents, relatives, friends |
| 4 | Pets | pets | dog, cat, vet, veterinary |
| 5 | Home & Property | home-property | house, rent, mortgage, utilities, repairs, garden, farm |
| 6 | Money | money | bank, bills, budget, card, investment, insurance, refund |
| 7 | Work & Business | work-business | work, business, client, invoice, career, coding, project |
| 8 | Legal & Admin | legal-admin | compliance, tax filing, registration, contract, passport |
| 9 | Travel & Local | travel-local | travel, trip, booking, itinerary, commute, weather |
| 10 | Shopping | shopping | buy, purchase, order, delivery, return, subscription |
| 11 | Food & Cooking | food-cooking | food, recipe, cooking, meal, groceries, restaurant |
| 12 | Learning & Research | learning-research | learning, research, course, reading, study, reference |
| 13 | Technology & Accounts | technology-accounts | device, software, accounts, password, wifi, backup |
| 14 | Leisure & Hobbies | leisure-hobbies | hobby, games, movies, music, entertainment, creative |
| 15 | Community & Culture | community-culture | festival, tradition, faith, reading, volunteering, civic |
| 16 | Assistant | assistant | pa support, skills, scheduler, worker, voice-inbox, backlog |

The `Miscellaneous` row (`kind: bucket`, rank 0) is the chat's default conversation: anything that fits nowhere yet, which the nightly pass sorts. The `Reports` row (`kind: ops`) receives git-workflow and maintenance skill reports; it is output-only and never routed to. The legacy `general-knowledge` catch-all is gone — the one bucket replaces it.

Routing candidates come from `isRouteCandidateEntry` (`pa/src/lib/topic-registry.ts`): `kind: ops` and `hidden` entries are excluded, `kind`-absent entries stay candidates, and the bucket stays. Hidden areas remain EXPLICITLY routable — `resolve_topic`, `resolveConversationChannel`, and pinned destinations still resolve them; hidden only filters candidate surfaces.

## Mint policy

`topics.mint_policy` defaults to `fixed`: runtime callers never mint standing areas. The router's `new` placement files into the bucket (the registry's `kind: bucket` entry) and records a proposal; the demoted announce reads `→ Filed under Miscellaneous (proposed area: <name>)`. `route_task.py --create-topic` on a genuinely new name refuses before any Telegram call with the reason `mint policy fixed: filed to bucket (proposed area: <name>)`, then emits a best-effort proposal event. A name matching an existing topic still reuses it — reuse is not a mint.

Proposals land as `area_proposed` events on the bucket's topic-events log:

    pa topic-events add <topicKey> --kind area_proposed --ref <id> --detail "<text>"

The event is advisory; a failed emission never fails routing. User mints (`pa conversation mint`, `/branch`), system mints (`setup-topics`), and consolidation mints pass under `fixed`. Setting `mint_policy: open` restores free minting. No new environment variable exists for any of this — the `topics:` config block is the only surface (`docs/CONFIGURATION.md`).

## The nightly pass

The taxonomy pass runs inside the idle-gated memory-consolidation (Step 4C), after the fragment merges, and reports a `taxonomy` block in its result JSON. `topic_consolidation.py taxonomy` runs the pass alone for drills (`--dry-run` default, `--yes` applies). Evidence is deterministic: ledger conversation counts, operator turns in the bucket archive, `area_proposed` events, and brain byte sizes. An unreadable ledger reads as zero traffic everywhere.

| Decision | Evidence (summary) | Cadence |
|---|---|---|
| fold | bucket-conversation tokens contain an area's tokens at `merge_overlap` | every run |
| add | bucket cluster with a valid name, no standing-area fold match | N in window, 2 runs |
| split | brain bytes or ledger traffic; 2+ separable sub-clusters | 2 runs |
| merge (areas) | 30-day sets inseparable, smaller side under 3 turns/24 h | 2 runs |
| rename | validator failure, collision, or seed canonical-case upgrade | immediate |
| retire | non-seed area dormant for `retire_days` | 2 runs |
| hide / unhide | seed area zero-flow for `hide_days`; a fold match un-hides | every run |

Folds write knowledge only: one audit row and a one-line pointer in the area's brain; no archive row ever moves. A seed area never retires — it hides. Defaults live in `TopicsConsolidationConfig` (`pa/src/types.ts`) and the python `TOPICS_DEFAULTS` twin; every value is a `topics.consolidation` knob.

## Renames and the successor-less-key merge (2026-11-18, lane librarian)

Renames are registry-only for `0_` lanes, re-enabled 2026-11-18 (operator decision O6): the pass edits the registry `name` field in-lock; nothing mirrors it outward. Telegram-keyed rows keep the refusal — their names are frozen history. Scope stays mechanical-only: a stored name failing `validate_topic_name` gets the `derive_topic_name_twin` fix, plus seed canonical-case upgrades. Semantic renames remain operator-invoked (`merge --target-name`). Renames never count toward the 3-decision cap (immediate, never counted).

Each rename appends an `area-renamed` audit row carrying a 7-day `undoableUntil` and `names: {from, to}`. That row's `undoableUntil` is documentary: no command consumes it, and `taxonomy --undo` refuses rename rows. Reversal is `merge --target-name` — the registry rename is its own inverse.

A successor-less dead key merges into a live lane through the merge-mapping pass: `rehome_telegram_topics.py --map <manifest>` stamps `merged_into` on the dead row inside one registry-lock section, and `--undo-map` removes exactly those stamps (value-matched), backed by the applied record `~/.pa/lane-merge-manifest-applied.json`. The manifest is version-1 with typed rows (`from_key`/`into`/`name`, optional `create_row` for a key with no registry row — the marker row is hidden, so it never routes or folds). Every manifest name is verified against the live registry; a mismatch refuses the row. Re-runs are idempotent.

The successor lookup every dead-key consumer runs is ordered: (0) the dead row's own `merged_into` naming a live chat-`0` row, then (a) `area_id`, (b) `lineage.parent`, (c) case-insensitive `name` — no match keeps today's behavior. The three twin implementations (`voice-inbox-fallback.ts`, `route_task.py`, `topic_consolidation.py`) pin the order and are edited only together.

## Guards

Checked in order before any write; a refusal lands in the run's `refused` list with a machine reason.

1. Cap: at most `max_decisions_per_run` (3) structural decisions; folds, hides and renames never count. Deferred candidates lead the next run.
2. Cooldown: at most one structural decision per area per `cooldown_days` (14), in either role.
3. Immunity: an area inside its `immuneUntil` window (30 days after add/split) refuses add, split, merge and retire.
4. Reversal guard: a decision reversing a `taxonomy` audit record younger than `reversal_guard_days` (90) is refused. The key is the lineage pair or token-set overlap — never names, so a rename cannot evade it.
5. Migration rows are invisible to the reversal guard.

The guard expires by design: a day-91 re-merge is allowed, and its own fresh record then protects the new state for another 90 days. Raise the window with the `reversal_guard_days` knob, not code.

## Audit, migration, undo

Every decision appends to `~/.pa/consolidation-audit.jsonl` with `kind: taxonomy` or `migration`, an action, lineage, tokens, numeric evidence, a ref-ID, and undo windows. This deployment's 52 existing topics migrate through `~/.pa/migration-manifest.json` (private, operator-editable between nights). Night 0 seeds and stamps in one lock section; fold nights then apply at most 5 merges each, every fold audited and undoable for 7 days.

`migrate --undo <key>` restores routing within the window; brain text stays absorbed. `taxonomy --undo <refId>` inverts a taxonomy decision and grants both sides fresh immunity. `topics.hidden_areas` overrides hide state both ways (`"<seed_id>"` forces hidden, `"!<seed_id>"` forces visible).

## Topic-brain keys

Topic brains live in `~/.pa/topic-brains/<key>/`, one dir per conversation, in two key families. Live conversations key by their lane key `0_<seq>` — the same workdir the conversation's worker runs in. The `chatId_threadId` dirs left by the retired Telegram bot are FROZEN: read-only history, never written or stamped again.

The writer rule: only the memory-consolidation pass and the per-thread `thread-brain-turns` hidden turns write topic brains, always under the conversation's own key. `thread-brain-turns` derives its candidates for `0_<digits>` keys from the unified lane records (`~/.pa/voice-inbox/lane-threads/<key>.json`) and never newly covers a frozen key. INDEX.md keeps every frozen row visible, marked `frozen → readable-at <path>`; `merged → <target>` lineage rows keep their semantics.

Both reader surfaces are key-agnostic: the voice-inbox KB reader and `pa recall` enumerate every dir regardless of key shape.

## Frozen stores (2026-11-14, telegram elimination)

The telegram-era raw-history stores are FROZEN read-only: `~/.pa/conversation-history.jsonl` plus its permanent `~/.pa/archive/` shards, `~/.pa/telegram-bot-topic-*.json`, the `chatId_threadId` dirs under `~/.pa/topic-brains/`, the telegram-keyed `~/.pa/topic-threads/` records, the 79 telegram rows of `~/.pa/telegram-topic-names.json`, and `~/.pa/telegram-dlq.jsonl` / `~/.pa/telegram-delivered.jsonl`. Nothing under the freeze is deleted or rewritten; the stores stay readable in place, and the `0_<seq>` lane dirs, the registry's pwa rows, and `decisions.sqlite` (old thread-referencing rows untouched) stay live. The bot was the writers' owner; its removal is wave package WP-12 (telegram-elimination). The one-time inventory of what froze, with snapshot counts and provenance, lives at `~/.pa/archive/telegram-freeze-MANIFEST.md`.

## Person-aware consolidation

A `0_<seq>` lane brain is a per-conversation shared store: more than one person can speak into the lane. The person model resolves at execution time inside the hidden brain turn (dispatched by the `thread-brain-turns` job through `lib/thread-brain-dispatch.ts` — the topic-task carrier is retired), via `pa/scripts/lane_persons.py` — lane-record ids through the ledger's `conversation_meta`/`tasks` into `tenants` — never when the turn is dispatched. Member-class turns (role `member`, plus `unknown` by default) write per lane class: in a member lane (a `.t-<id>` store) durable facts go to the lane BRAIN.md and that account's own notes folder (`PA_MEMBER_SPACE_DIR`), while in any other lane they go to the lane BRAIN.md only, attributed by name and date. The Ecosystem KB is operator-only and never receives a member-class fact. Operator-only stores — the operator memory dir, `profile.json`, repository brains — never receive member turns.

INDEX.md's `Owner` column names the lane's resolved persons (`—` when unresolvable). `pa/docs/thread-brain-turn-contract.md` § Person-aware consolidation binds the write-set rules.

## Member topic areas

Member areas are ordinary chat-`0` registry rows stamped `tenant` + `template_id`, with `kind:"ops"` and `hidden:true`, named `<Template> (t-<id>)`. That suffix cannot occur in any validated name — `validate_topic_name` rejects any word starting with `(` — so no name matcher crosses accounts. The 16 standing rows of `examples/topics-template.json` are the runtime templates (`pa/src/lib/member-area-templates.ts`); `ensureMemberAreas` (`pa/src/lib/conversation-mint.ts`) instantiates them under the registry lock on the account's first routed request, idempotently.

Consolidation drops `tenant` rows at every registry snapshot and refuses any write that changes one (`is_member_row`; `update_registry_locked`'s fingerprint invariant). Every `routed_to` writer enforces row owner == task owner (`topicOwnershipAllows` in `pa/src/lib/topic-registry.ts`, `topic_ownership.py` for the python writers), and a member's placement offers only her rows.

## Pointers

- `pa/CLAUDE.md` — read before touching the seed, the `topics:` config, or `topic_consolidation.py`.
- `docs/connections.md` § Topic Names — the registry lock and mint contract.
- `docs/CONFIGURATION.md` — the `topics:` block field table.
- `inventory/placement-registry.md` — the phase-4 taxonomy placement row.
