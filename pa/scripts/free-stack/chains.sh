# FROZEN FAIL-OPEN FLOOR (no-defaults wave, 2026-10-29). Generation is PRIMARY:
# lane.sh/lane-v2.sh/doctor.sh first run `pa/scripts/free-stack/gen-chains.mjs`
# (model catalog + operator prefs, ranked by the capabilities overlay) and only
# fall back to sourcing this file when the generator fails or outputs nothing
# (unreadable/stale catalog). The weekly promo-catalog-refresh job is RETIRED —
# nothing rewrites this file any more; it is a static snapshot of the ranked
# head as of 2026-10-29.
# Sourced by pa/scripts/free-stack/lane.sh before EVERY brief. Edit here to change model order; no lane restart needed.
# Ranking: Space Bunny first on both CLIs (2026-09-30 benchmarks + local runs; reaffirmed 2026-10-08).
# 2026-10-08 catalog refresh: promo/free inventories churn weekly — new candidates APPENDED as
# failover depth, never replacing the ranked head. Re-derive the full list with:
#   opencode models | grep -i free ; kilo models | grep ':free'
# (recurring refresh job: backlog item filed 2026-10-08, same day).
OPENCODE_FREE="opencode:opencode/deepseek-v4.1-flash-free opencode:opencode/glm-5.3-flash-free opencode:opencode/mimo-v2.6-flash-free opencode:opencode/nemotron-3-ultra-free opencode:opencode/beam-free opencode:opencode/nemotron-3.5-lightning-free opencode:opencode/nemotron-3.5-super-vl-free opencode:opencode/flint-40b-free"
KILO="kilo:kilo/poolside/laguna-s-2.1:free kilo:kilo/poolside/laguna-xs-2.1:free kilo:kilo/cohere/north-mini-code:free kilo:kilo/dots-studio/dots-3-note-preview:free kilo:kilo/liquid/lfm-2.5-2.6b:free kilo:kilo/xingchen-agi/xing4.0-29b-a4b:free kilo:kilo/nvidia/nemotron-3-nano-omni-30b-a3b-reasoning:free kilo:kilo/nvidia/nemotron-3-ultra-550b-a55b:free kilo:kilo/nvidia/nemotron-3.5-lightning:free kilo:kilo/nvidia/nemotron-3.5-super-vl:free"
# Pooled discover models last — behavior unproven (2026-10-08):
KILO_DISCOVER="kilo:kilo/kilo-auto/free kilo:kilo/openrouter/free"
# 2026-11-25 operator directive ("support model picks made for a single manual
# prompt that stay out of automatic selection as well, and treat zclaude that
# way"): the z.ai GLM wrapper zclaude
# (~/.local/bin/zclaude, headless `zclaude -p "<msg>" --model sonnet --dangerously-skip-permissions`)
# is MANUAL-ONLY — it stays OUT of the automatic chains below (supersedes the same-day
# earlier "zclaude first" directive and the 2026-09-30 note "operator avoid zai
# glm") and runs only via an explicit pick: a brief `Runner:` line or the LANE_PICK env,
# chosen from the MANUAL_ONLY set defined at the bottom of this file. gen-chains.mjs
# parses that same line and emits it in its own output — ONE source, never two lists.
# 2026-10-22 operator: "OpenCode is better" - all OpenCode free models run first (refreshed via `opencode models`: longcat/space-bunny gone, flint-40b-free new); rate-limited/failed candidates fail over to the next, Kilo after.
# 2026-10-23 operator: "keep checking both opencode and kilo" - chains INTERLEAVE OpenCode and Kilo (OpenCode first at each step) so a free Kilo model is used while OpenCode is rate-limited; refreshed via `kilo models` (minimax/space-bunny/inkling gone, flint-v1.0 new).
# 2026-10-23 operator: "order those models by their skills" - chains ordered by agentic-coding skill across BOTH CLIs. Evidence: vendor/aggregator DeepSWE v1.1 + Terminal-Bench 2.1 (MiniMax M3.1 Flash DeepSWE 73.7; MiMo V2.6 Flash 67.9/TB 87.6; GLM 5.3 Flash 63.4/TB 84.3; DeepSeek V4.1 Flash TB 90.6 unconfirmed; Laguna S 2.1 40.4/TB 70.2; Nemotron 3 Ultra SWE-V 71.9/TB 56.4) plus local lane completion (DeepSeek 12/21, MiniMax 7/17, Nemotron Ultra 27/37, Lightning 6/9, Beam 4/6, Laguna-S 14/31, Flint 0/3). Same model on both CLIs sits adjacent (OpenCode first). Unscored small models last. Re-derive: plans/2026-10-23-free-model-ranking.md.
# 2026-10-26 refresh propagation (operator free-stack escalation directive): the weekly refresh
# (refresh_promo_models.py) rewrites ONLY the OPENCODE_FREE / KILO / KILO_DISCOVER tail vars —
# those now FLOW into VERIFIERS/BUILDERS automatically as a deduped failover tail (first
# occurrence wins), so refreshed catalog entries reach the chains actually run. The ranked HEAD
# below stays hand-ranked (2026-10-23 skill ordering; re-derive: plans/2026-10-23-free-model-ranking.md).
# Stale opencode:opencode/minimax-m3.1-flash-free removed from the head (absent from the live
# opencode catalog 2026-10-26). ESCALATE semantics: when a brief exhausts every candidate,
# lane.sh/lane-v2.sh write an ESCALATE line to lane.status and the orchestrating session falls
# back to the regular global waterfall.
# NOTE: VERIFIERS/BUILDERS must stay single-line `VAR="..."` assignments — refresh_promo_models.py
# parses exactly that shape (ASSIGN_RE) and refuses to run otherwise; hence the whole chain is
# deduped INSIDE the quotes rather than via an unquoted RHS command substitution.
# Dedupe keeping first occurrence: the hand-ranked head wins, the refreshed catalog tail fills in as failover depth.
_chain_dedupe() { printf '%s\n' "$@" | awk '!seen[$0]++' | tr '\n' ' '; }
VERIFIERS="$(_chain_dedupe opencode:opencode/deepseek-v4.1-flash-free opencode:opencode/mimo-v2.6-flash-free opencode:opencode/glm-5.3-flash-free kilo:kilo/poolside/laguna-s-2.1:free opencode:opencode/nemotron-3-ultra-free kilo:kilo/nvidia/nemotron-3-ultra-550b-a55b:free opencode:opencode/nemotron-3.5-lightning-free kilo:kilo/nvidia/nemotron-3.5-lightning:free opencode:opencode/beam-free kilo:kilo/cohere/north-mini-code:free opencode:opencode/nemotron-3.5-super-vl-free kilo:kilo/nvidia/nemotron-3.5-super-vl:free kilo:kilo/poolside/laguna-xs-2.1:free opencode:opencode/flint-40b-free kilo:kilo/recursive/flint-v1.0:free kilo:kilo/dots-studio/dots-3-note-preview:free kilo:kilo/xingchen-agi/xing4.0-29b-a4b:free kilo:kilo/nvidia/nemotron-3-nano-omni-30b-a3b-reasoning:free kgzclaude:glm kgqclaude:qwen $OPENCODE_FREE $KILO $KILO_DISCOVER)"
BUILDERS="$(_chain_dedupe opencode:opencode/deepseek-v4.1-flash-free opencode:opencode/mimo-v2.6-flash-free opencode:opencode/glm-5.3-flash-free kilo:kilo/poolside/laguna-s-2.1:free opencode:opencode/nemotron-3-ultra-free kilo:kilo/nvidia/nemotron-3-ultra-550b-a55b:free opencode:opencode/nemotron-3.5-lightning-free kilo:kilo/nvidia/nemotron-3.5-lightning:free opencode:opencode/beam-free kilo:kilo/cohere/north-mini-code:free opencode:opencode/nemotron-3.5-super-vl-free kilo:kilo/nvidia/nemotron-3.5-super-vl:free kilo:kilo/poolside/laguna-xs-2.1:free opencode:opencode/flint-40b-free kilo:kilo/recursive/flint-v1.0:free kilo:kilo/dots-studio/dots-3-note-preview:free kilo:kilo/xingchen-agi/xing4.0-29b-a4b:free kilo:kilo/nvidia/nemotron-3-nano-omni-30b-a3b-reasoning:free kgzclaude:glm kgqclaude:qwen $OPENCODE_FREE $KILO $KILO_DISCOVER)"
# MANUAL-ONLY set (operator directive 2026-11-25, see the note above):
# space-separated cli:model tokens a brief `Runner:` line or the LANE_PICK env may pick
# but automatic selection NEVER runs. A bare cli name here matches ANY model of that cli.
# This line is the ONE source: gen-chains.mjs parses it and emits the identical
# MANUAL_ONLY=... in its own output; lane.sh filters these tokens out of every automatic
# chain whatever its source (generated, this floor, or a LANE_CHAINS file).
MANUAL_ONLY="zclaude:glm-5.3-flash"
