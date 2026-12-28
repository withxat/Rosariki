---
name: replaying-chat-moments
description: >-
  Replay curated historical group-chat moments from `data/cahciua.db` inside
  isolated Copy-on-Write sandboxes to evaluate candidate models, verify new
  features, or test targeted prompt/tool/behavior fixes without touching live
  Telegram or mutating the database.
---

# Replaying Historical Chat Moments

Use `replayChatMoment` (`@cahciua/core`) or `scripts/replay-benchmark.ts` whenever you need realistic end-to-end verification against past group-chat states — whether benchmarking a new model/thinking tier, validating a new tool or prompt change, or checking a targeted regression fix.

## 1. Curate Moments Carefully

- **Read-only DB**: Always open the historical SQLite database read-only (`openReadOnlyDatabase`); never run replay against a writable handle.
- **Pick exact `targetEventId`**:
  - Must be strictly **before** the bot's reply you are comparing against.
  - Verify both the **replied-to human message** and any immediately paired **photo/media message** are `<= targetEventId` (watch out for mid-turn steering where the bot saw later events before replying).
- **Stratify by intent**:
  - For model evaluations, cover banter/wit, multimodal observation, tool/web/DB lookup, long-context discussion, sticker/echo cues, **marginal-Probe silent restraint** (moments where the baseline stayed silent), and heavy multi-step delegation.
  - For feature additions or targeted bug fixes, include the exact triggering failure cases alongside a small set of normal regression moments.
- **Offline media note**: Static thumbnails, avatars, custom emojis, and sticker pack sheets are served from SQLite (`media_blobs`, `avatars`, `custom_emojis`, `sticker_packs`). Raw Telegram video/audio binaries are not cached locally, so exclude audio/video-download moments unless supplying a fixture.

## 2. Isolate the Workspace Sandbox (Engine-Agnostic)

`scripts/replay-benchmark.ts` stays decoupled from any specific container engine via:
- `--runtime-file <path>`: JSON object (or per-concurrency-slot array) overriding `runtime.{shell,readFile,writeFile}`.
- `--before-turn-cmd <cmd>`: optional shell hook invoked with `REPLAY_SLOT=<workerIndex>` before each turn to reset that slot cleanly.

Choose the fastest CoW isolation mechanism available for the active workspace engine:
- **Docker (overlayfs)**: Stack the container's current `upperdir:lowerdir` as read-only `lowerdir` with a tmpfs `upperdir`/`workdir` and run an ephemeral `crun` container (~50ms per reset, zero mutation to the live container). Avoid `docker commit` on multi-GB workspaces.
- **Native CoW engines (Incus / LXC / Btrfs / ZFS)**: Snapshot once and clone ephemeral instances per slot.
- Always clean up temporary containers, mounts, and temp directories on exit (`trap ... EXIT`).

## 3. Run & Evaluate

```bash
pnpm exec tsx scripts/replay-benchmark.ts \
  --spec <moments.json> \
  --models "<label>=<configKey-or-gemini:model:level>,..." \
  --out <output-dir> \
  --concurrency 3 \
  --max-steps 10 \
  --runtime-file <runtimes.json> \
  --before-turn-cmd "<reset-slot-script> reset \$REPLAY_SLOT"
```

- Keep `sendGuard` enabled by default so drafts face the real production guard; pass `--no-send-guard` only when isolating raw model behavior.
- Inspect both quantitative metrics (wall & first-step `p25/p50/p75/p90/mean`, per-step latency, step counts, output/thinking tokens, `sendGuard` reject rate, silent-restraint rate) and actual outbound replies.
- For larger model or prompt comparisons, evaluate replies with an **independent blind A/B judge subagent** (randomized candidate order, full recent chat transcript before `targetEventId`, explicit silence-restraint check) rather than eyeballing summaries alone.
