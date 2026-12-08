# Release flow

What this file is: the one description of how this repository publishes — the two repositories and their branches, the records that carry a change, the `pa flow` command surface, the nightly release, the jobs and detectors around it, and the single-remote mode. Companions: [`repo-topology.md`](repo-topology.md) holds the older dual-repo history, and [`DEPLOYMENT.md`](DEPLOYMENT.md) holds the install patterns for your own deployment.

## Repositories and branches

The framework is published in the public repository `<owner>/personal-agent-os`. It carries `merge`, the integration branch every pull request targets, and `main`, the release branch only the nightly moves. Dependabot's `dependabot/*` branches live there too.

Every machine also keeps a private working repository, `<owner>/pa-framework-dev`. It holds the machine branch (`mac` or `windows`), the nightly fix branches, every approval, verdict and outcome tag, and the status refs.

A trunk checkout has two remotes. The `private` remote is the private working repository; the `public` remote names the public repository with its push URL disabled, so an ordinary `git push` cannot reach the public repo from a trunk.

Publishing runs from the publisher clone at `<PA_HOME>/flow/publisher.git`. Its `public` remote is the only write path to the public repository, and its `private` remote reads the records it needs before each write.

| Ref | Points at | Written by | Rule |
|---|---|---|---|
| `refs/heads/<machine>` | the trunk tip | that machine, on backup and handover | fast-forward only |
| `refs/tags/approval/<machine>/<stamp>` | the candidate commit | `pa flow handover` | immutable |
| `refs/tags/verdict/<scanner>/<machine>/<stamp>` | the candidate commit | `scan_verdict.py --record-tag` | immutable |
| `refs/tags/outcome/<machine>/<stamp>` | the published commit | the Mac publisher | one per approval, immutable |
| `refs/heads/fix/<YYYYMMDD>-<n>` | the fix commit | the Mac nightly runner | fast-forward only |
| `refs/heads/status/<machine>` | one parentless empty-tree commit | that machine | the only force-updated ref |

An approval tag message carries the machine, the candidate, the base merge tip, the task id, a `message-sha256` of the public message, and then `---` and the public commit message itself. A verdict tag records the scanner, the approval it answers, the content id of the candidate, the tool counts and the result `CLEAN`, `DIRTY` or `INCOMPLETE`. An outcome tag records what the publisher did with the approval: `published`, `refused` or `superseded`.

Three files on the Mac hold the state of the flow.

| File | Holds |
|---|---|
| `<PA_HOME>/flow/ledger.jsonl` | one row per public push: an `intent` row before it, a `done` or `void` row after it |
| `<PA_HOME>/flow/public-write.lock` | the writer holding the public repo, with its pid and age |
| `<PA_HOME>/flow/nights.jsonl` | one `dispatched` row when a night starts and one `terminal` row when it ends |

`pa flow recover` closes any `intent` row that never got a `done` or `void` row. It reads the live tip of the ref and appends `done` when the push landed, `void` when it did not, and reports anything else as an unexplained public ref.

## The `pa flow` command

`pa flow <verb>` is the whole command surface. Every verb prints its result line last, and a usage error exits 2.

| Verb | Does | Result line |
|---|---|---|
| `config --json` | prints the resolved refs, flow block, `degenerate` flag, `paHome` and trunk | JSON, exit 0 |
| `handover --message-file <f> [--task <id>]` | pushes the machine branch to `private` and creates the approval tag | `FLOW HANDOVER OK approval=<tag> candidate=<sha40> base=<sha40> uncommitted=<n>` |
| `handover --fix --commit <F> --branch fix/<d>-<n> --message-file <f>` | pushes a nightly fix commit and creates its approval | the same lines |
| `publish --approval <tag> [--wait-min <n>]` | checks the approval, runs missing verdicts, takes the lock, pushes `merge` and records the outcome | `FLOW PUBLISH PUBLISHED approval=<tag> merge=<old12>..<new12> commit=<sha40>` |
| `publish --pending [--wait-min <n>]` | publishes every approval that has no outcome, oldest first | one line per approval, then `FLOW PUBLISH PENDING done=<n> queued=<n> refused=<n>` |
| `promote --to <M> --expect <R>` | pushes the release tip to `main` through the publisher clone | `FLOW PROMOTE PROMOTED release=<R12>..<M12>` |
| `lock acquire\|release\|status` | takes, drops or reads the public-write lock | `FLOW LOCK ACQUIRED holder=<h>` |
| `recover` | closes dangling ledger rows | `FLOW RECOVER done=<n> void=<n> unexplained=<n>` |
| `status set --phase <p>` / `status get <machine>` | writes or reads the machine's status ref | `FLOW STATUS SET machine=<m> phase=<p>` |
| `privacy-check --commit <M> --since <R>` | scans the new public commits | `FLOW PRIVACY CLEAN commits=<n>` |
| `ruleset-check` | compares the live rulesets with the expected set | `FLOW RULESETS EQUAL` |
| `probe write-path` | proves a hand write to `main` and `merge` is refused | `FLOW PROBE write-path REFUSED main=refused merge=refused create=refused` |
| `detect <name> [--as-of <ISO>] [--input <json>]` | evaluates one detector once, without recovering or paging | `FLOW DETECT <name> OK`, or `FLOW DETECT <name> ALARM <reason>` |
| `watch` | one Mac watch cycle | one `FLOW WATCH <check> <OK\|ALARM\|SKIP\|DONE> <detail>` line per check |
| `peer` | one Windows peer cycle | one `FLOW PEER <check> …` line per check |

`publish` refuses with a reason key when anything about the approval is wrong. The keys cover a malformed tag, a stale base, a candidate off its machine branch, an overlap with another machine's commits, a dirty verdict, a content id that differs, and a rejected push.

Verdicts that do not exist yet are polled every 60 seconds up to `--wait-min`. The approval then comes back `QUEUED`, naming the machines still missing.

## Sync-in and `pa update --from`

`pa update --from <merge|release>` brings new public commits into a trunk. It fetches the public branch and the outcome and approval tags, then walks the public commits that the trunk does not have.

A commit the records show as already merged by this machine is recorded with a merge commit that changes no files. A run of other commits is merged in a scratch worktree, never in the live trunk. The trunk then moves only when its tip has not changed and the merge touches no path the trunk has open.

A conflict leaves the scratch worktree in place and prints `SYNC-IN CONFLICT worktree=<path> files=<n>`. `--continue` accepts the listed files once no conflict marker remains, and `--abort` undoes the merge. `SYNC-IN REFUSED-OVERLAP` means the trunk has uncommitted work on the same paths, and `SYNC-IN NO-RECORDS` means the outcome records could not be fetched.

On a merge that lands commits, `pa update --from` rebuilds `pa` and runs `verify-install`, exactly as the plain `pa update` path does. Without `--from`, `pa update` behaves as it always has.

## The nightly release

The nightly release moves `main` to the current tip of `merge`. It runs between `flow.nightly.start` and `flow.nightly.deadline`, one dispatch per night, and every job checks the disk floor first.

| Step | What it does |
|---|---|
| precheck | single flight; pins `merge` and `main` from the public repo; probes node, git, npm, the flow Python, `gh` and the publisher key |
| env | rebuilds the child environment from the env pin file |
| power | on macOS, requires AC power and starts a detached `caffeinate` |
| disk | requires the configured free-space floor on the volume holding `paHome` |
| lock | takes the public-write lock for the run |
| status | writes `release-running:<step>` to the status ref at every step change |
| worktree | makes a clean detached worktree of `merge` under `<PA_HOME>/flow/wt/release` |
| install | runs `npm ci` in `pa` and `projects/voice-inbox` of that worktree |
| gate | runs the full push gate on the pinned sha; a red gate is re-run once on the same sha |
| privacy | runs the privacy check over the commits since `main` |
| ci | requires every workflow run for the sha to end `success` or `skipped` |
| promote | pushes `merge`'s tip to `main` through the publisher clone |
| pullback | runs `pa update --from release` on the trunk and records `pullback=<done\|overlap\|conflict>` |
| report | writes the `terminal` night row, sends any page and releases the lock |

A red gate or red CI starts the fix loop, at most two attempts. Each attempt runs only while its own caps fit before the deadline minus ten minutes, and an attempt edits inside its own worktree under the `release-fix` skill. A fix never touches a protected path and never weakens a test.

The run ends with one terminal line: `RELEASE QUIET`, `RELEASE PROMOTED`, `RELEASE FIXED-PROMOTED`, `RELEASE STOPPED reason=<key>` or `RELEASE DEFERRED reason=<key>`. The backup flow, which pushes a machine branch to the private repository with no build and no tests, ends with `BACKUP LANDED repo=<id> ref=<b> tip=<sha40>`.

## Maintenance jobs

| Job | Runs | Does |
|---|---|---|
| `end-of-day-commit` | both machines, 22:30, idle-gated | the nightly commit, and the push arm that starts the backup or release flow |
| `release-nightly` | Mac, every 5 minutes in the nightly window | dispatches the release once per night and records `dispatched` |
| `flow-watch` | Mac, every 5 minutes | one watch cycle: disk, recover, pending publications, pull requests, public state, rulesets, queue age, detectors, morning note |
| `flow-pullback` | Mac, hourly when idle | pulls `main` back into the trunk when promotion has left it behind |
| `push-flow-resume` | both machines, every 15 minutes | resumes a journal whose runner is gone |

The Windows peer job scans the oldest approval that still needs a verdict, feeds the off-host detector and reports its own liveness.

## Supervision

Eight detectors cover the unattended runs. Each one prints `FLOW DETECT <name> OK` when it has nothing to report.

| Detector | Asserts | Alarm |
|---|---|---|
| on-host | the night was dispatched, its heartbeat is fresh, its step is inside its cap, and a terminal row exists by the deadline | `not-dispatched`, `heartbeat-stale`, `step-overrun:<step>`, `no-terminal` |
| off-host | the Mac's status ref shows the run starting, staying alive and finishing | `not-started`, `heartbeat-stale`, `no-terminal`, `cannot-check` |
| freshness | the other machine's status ref is under 26 hours old | `stale:<machine>` |
| public-state | public tips match the ledger, `main` is an ancestor of `merge`, and no extra branch exists | `unexplained:<ref>`, `main-not-ancestor`, `extra-branch:<name>` |
| rulesets | the live rulesets and deploy keys match the expected set | `differ:<keys>`, `probe-accepted:<names>` |
| morning | last night has a terminal row and both backups ran | `no-terminal`, `backup-missing:<machine>` |
| scans | every running scan still has a live pid and fresh progress | `scan-stalled:<label>` |
| queue | no approval waits longer than 24 hours for an outcome | `FLOW DETECT queue ALARM approval=<tag> ageH=<n>` |

Every alarm gets one safe recovery first. If the alarm still stands at the next evaluation, the detecting machine pages in that same pass; a disk floor, an unexplained public ref, a ruleset change and a stopped night page at once.

| Page subject | Fires on |
|---|---|
| `Nightly release stopped: <reason key>` | any stopped night |
| `Nightly release skipped two nights: <reason key>` | a minor terminal class on two nights running |
| `Publication waiting over 24 hours: <approval>` | the queue detector |
| `Release flow alarm: <check>` | a detector alarm still standing, and the disk floor |
| `Public branch moved outside the flow: <ref>` | `recover` or the public-state check |
| `Public repo rules changed: <what>` | `ruleset-check` or the write-path probe |
| `Release flow morning note: <n> item(s)` | the morning check, when last night had minor items |

Each page body names the check, the night, the reason key, the locations only and the log path. No matched private text is ever quoted.

## Single-remote installs

A single-remote install keeps one remote and one branch. It is **degenerate** when `public_remote` equals `private_remote`, `merge_branch` equals `machine_branch`, and `release_branch` equals `merge_branch`; a config with no `git_workflow.refs` block is degenerate by default.

In that mode `pa flow config --json` prints `"degenerate": true`, and both `pa update --from merge` and `pa update --from release` mean `origin/main`, merged by the plain update engine. The nightly push arm runs the release flow directly: the existing gated push of `origin/main` without the publication judge, and the night is classified from the landing check.

No flow job acts until `git_workflow.flow.role` is set, so a single-remote install runs no watch, peer, pull-back or dispatch jobs. The public-write lock, the publisher clone and the records still exist for the day an install grows a second repository.
