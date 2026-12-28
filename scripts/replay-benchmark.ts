import { execFile } from 'node:child_process';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { parseArgs, promisify } from 'node:util';

import { createLogg, LogLevel } from '@guiiai/logg';

import {
  loadConfig,
  parseReplayCandidateSpec,
  replayChatMoment,
} from '@cahciua/core';
import type {
  PrimaryTurnTrigger,
  ReplayModelSpec,
  ReplayMomentResult,
  ReplayOutboundAction,
} from '@cahciua/core';
import { openReadOnlyDatabase } from '@cahciua/db';

const execFileAsync = promisify(execFile);

export interface ReplayBenchmarkMoment {
  readonly id: string;
  readonly category: string;
  readonly chatId: string;
  readonly chatLabel?: string;
  readonly targetEventId: number;
  readonly promptSummary: string;
  readonly baseline?: {
    readonly modelName: string;
    readonly wallMs?: number;
    readonly firstStepMs?: number;
    readonly stepCount?: number;
    readonly inputTokens?: number;
    readonly outputTokens?: number;
    readonly actionsSummary: string;
  };
  readonly triggerOverride?: PrimaryTurnTrigger;
}

export interface ReplayBenchmarkSpec {
  readonly title?: string;
  readonly moments: readonly ReplayBenchmarkMoment[];
}

interface ReplayCandidateSpec {
  readonly label: string;
  readonly model: ReplayModelSpec;
  readonly modelName: string;
}

interface RuntimeOverrideEntry {
  readonly shell?: string[];
  readonly readFile?: string[];
  readonly writeFile?: string[];
  readonly writeFileSizeLimit?: number;
  readonly readFileSizeLimit?: number;
}

export interface ReplayBenchmarkRunOutput {
  readonly title: string;
  readonly generatedAt: string;
  readonly candidates: readonly { readonly label: string; readonly modelName: string }[];
  readonly moments: readonly ReplayBenchmarkMoment[];
  readonly results: Readonly<Record<string, Readonly<Record<string, ReplayMomentResult>>>>;
}

const runWithConcurrency = async <T>(
  items: readonly T[],
  concurrency: number,
  worker: (item: T, workerIndex: number) => Promise<void>,
): Promise<void> => {
  let cursor = 0;
  const runWorker = async (workerIndex: number): Promise<void> => {
    while (cursor < items.length) {
      const idx = cursor++;
      await worker(items[idx]!, workerIndex);
    }
  };
  const count = Math.min(concurrency, items.length);
  const workers = Array.from({ length: count }, (_, idx) => runWorker(idx));
  await Promise.all(workers);
};

const loadRuntimeOverrides = (
  filePath: string | undefined,
  base: ReturnType<typeof loadConfig>['runtime'],
): ReturnType<typeof loadConfig>['runtime'][] | null => {
  if (!filePath) return null;
  const parsed = JSON.parse(readFileSync(resolve(filePath), 'utf8')) as
    | RuntimeOverrideEntry
    | readonly RuntimeOverrideEntry[];
  const entries = Array.isArray(parsed) ? parsed : [parsed];
  if (entries.length === 0)
    throw new Error(`--runtime-file "${filePath}" must contain at least one runtime config object.`);
  return entries.map(entry => ({
    ...base,
    ...entry,
  }));
};

const percentile = (sorted: readonly number[], p: number): number => {
  if (sorted.length === 0) return 0;
  const idx = Math.min(sorted.length - 1, Math.max(0, Math.ceil((p / 100) * sorted.length) - 1));
  return sorted[idx]!;
};

const formatSec = (ms: number | undefined): string =>
  ms === undefined ? '-' : `${(ms / 1000).toFixed(1)}s`;

const formatOutboundAction = (a: ReplayOutboundAction): string => {
  switch (a.kind) {
  case 'send_message': {
    const reply = a.replyToMessageId ? ` (reply->${a.replyToMessageId})` : '';
    const atts = a.attachments && a.attachments.length > 0
      ? ` [+${a.attachments.length} att: ${a.attachments.map(x => x.type).join(',')}]`
      : '';
    return `[send${reply}${atts}] ${a.text}`;
  }
  case 'send_sticker': {
    const reply = a.replyToMessageId ? ` (reply->${a.replyToMessageId})` : '';
    const cap = a.caption ? ` caption="${a.caption}"` : '';
    return `[sticker:${a.sourceRef}${reply}${cap}]`;
  }
  case 'forward_messages':
    return `[forward${a.dropAuthor ? ' hide_sender' : ''}: ${a.sourceMessageIds.join(', ')}]`;
  case 'edit_own_message':
    return `[edit ${a.messageId}] ${a.text}`;
  case 'delete_own_message':
    return `[delete ${a.messageId}]`;
  case 'react':
    return `[react ${a.messageId}: ${a.emoji ?? 'clear'}]`;
  case 'ban_spammer':
    return `[ban_spammer ${a.messageId}]`;
  }
};

const formatToolTimeline = (res: ReplayMomentResult): string => {
  const names = res.steps.flatMap(s => s.toolCalls.map(tc => tc.name));
  if (names.length === 0) return '(none)';
  const counts = new Map<string, number>();
  for (const n of names) counts.set(n, (counts.get(n) ?? 0) + 1);
  return [...counts.entries()].map(([n, c]) => (c > 1 ? `${n}×${c}` : n)).join(', ');
};

const buildMarkdownReport = (output: ReplayBenchmarkRunOutput): string => {
  const lines: string[] = [];
  lines.push(`# ${output.title}`);
  lines.push('');
  lines.push(`Generated: ${output.generatedAt} | Moments: ${output.moments.length}`);
  lines.push('');
  lines.push('## Quantitative Summary');
  lines.push('');
  lines.push('| Candidate | Completed | Wall p50 / p90 / mean | First-Step p50 / p90 / mean | Avg Steps | Avg Out Tok | Send Guard Pass / Reject | Silent Turns | Spawned Subagents |');
  lines.push('|---|---:|---:|---:|---:|---:|---:|---:|---:|');

  for (const cand of output.candidates) {
    const runs = output.moments
      .map(m => output.results[m.id]?.[cand.label])
      .filter((r): r is ReplayMomentResult => r !== undefined);
    const completed = runs.filter(r => r.status === 'completed').length;
    const walls = runs.map(r => r.wallMs).sort((a, b) => a - b);
    const firsts = runs.map(r => r.firstStepMs).filter((x): x is number => x !== undefined).sort((a, b) => a - b);
    const avg = (arr: readonly number[]) => (arr.length > 0 ? arr.reduce((a, b) => a + b, 0) / arr.length : 0);
    const avgSteps = avg(runs.map(r => r.stepCount));
    const avgOut = avg(runs.map(r => r.totalUsage.outputTokens));
    const guardChecks = runs.flatMap(r => r.sendGuardRecords);
    const guardPass = guardChecks.filter(g => g.verdict.allow).length;
    const guardReject = guardChecks.length - guardPass;
    const silentTurns = runs.filter(r => r.outboundActions.length === 0 && r.spawnedAgents.length === 0).length;
    const totalSpawns = runs.reduce((acc, r) => acc + r.spawnedAgents.length, 0);

    lines.push(
      `| ${cand.label} (\`${cand.modelName}\`) | ${completed}/${runs.length} | `
      + `${formatSec(percentile(walls, 50))} / ${formatSec(percentile(walls, 90))} / ${formatSec(avg(walls))} | `
      + `${formatSec(percentile(firsts, 50))} / ${formatSec(percentile(firsts, 90))} / ${formatSec(avg(firsts))} | `
      + `${avgSteps.toFixed(2)} | ${Math.round(avgOut)} | ${guardPass} / ${guardReject} | ${silentTurns} | ${totalSpawns} |`,
    );
  }

  lines.push('');
  lines.push('## Side-by-Side Moment Comparison');
  lines.push('');

  for (const moment of output.moments) {
    lines.push(`### ${moment.id} — [${moment.category}] \`${moment.chatLabel ?? moment.chatId}\` (target \`ev=${moment.targetEventId}\`)`);
    lines.push('');
    lines.push(`**Context / Trigger**: ${moment.promptSummary}`);
    lines.push('');

    if (moment.baseline) {
      const b = moment.baseline;
      lines.push(`- **Historical Baseline (\`${b.modelName}\`)** | wall=${formatSec(b.wallMs)} first=${formatSec(b.firstStepMs)} steps=${b.stepCount ?? '-'} out=${b.outputTokens ?? '-'}`);
      lines.push(`  > ${b.actionsSummary.replace(/\n/g, '\n  > ')}`);
    }

    for (const cand of output.candidates) {
      const r = output.results[moment.id]?.[cand.label];
      if (!r) continue;
      const peakIn = r.steps.length > 0 ? Math.max(...r.steps.map(s => s.usage.inputTokens)) : 0;
      const guardSummary = r.sendGuardRecords.length > 0
        ? ` guard=${r.sendGuardRecords.map(g => (g.verdict.allow ? 'PASS' : 'REJECT')).join('->')}`
        : '';
      lines.push(
        `- **${cand.label} (\`${r.modelName}\`)** | status=\`${r.status}\` wall=${formatSec(r.wallMs)} first=${formatSec(r.firstStepMs)} steps=${r.stepCount} peakIn=${peakIn} out=${r.totalUsage.outputTokens} tools=\`${formatToolTimeline(r)}\`${guardSummary}`,
      );
      if (r.error) lines.push(`  - Error: \`${r.error}\``);
      for (const g of r.sendGuardRecords) {
        if (!g.verdict.allow) {
          lines.push(`  - SendGuard REJECT (${(g.durationMs / 1000).toFixed(1)}s): ${g.verdict.reason}`);
          lines.push(`    - Rejected draft: ${g.text.replace(/\n/g, ' ⏎ ')}`);
        }
      }
      if (r.outboundActions.length === 0) {
        lines.push('  > *(silent — no outbound action)*');
      } else {
        for (const a of r.outboundActions) {
          lines.push(`  > ${formatOutboundAction(a).replace(/\n/g, '\n  > ')}`);
        }
      }
      for (const sp of r.spawnedAgents) {
        lines.push(`  - Spawned \`${sp.agentPath}\`: ${sp.message.slice(0, 260).replace(/\n/g, ' ')}${sp.message.length > 260 ? '…' : ''}`);
      }
    }
    lines.push('');
  }

  return lines.join('\n');
};

const main = async (): Promise<void> => {
  const { values } = parseArgs({
    options: {
      spec: { type: 'string' },
      models: { type: 'string' },
      out: { type: 'string' },
      concurrency: { type: 'string', default: '3' },
      'max-steps': { type: 'string', default: '10' },
      'timeout-sec': { type: 'string', default: '240' },
      'runtime-file': { type: 'string' },
      'before-turn-cmd': { type: 'string' },
      'no-send-guard': { type: 'boolean', default: false },
    },
  });

  if (!values.spec || !values.models || !values.out) {
    console.error('Usage: tsx scripts/replay-benchmark.ts --spec <moments.json> --models <a=spec,b=spec> --out <dir> [--concurrency 3] [--max-steps 10] [--runtime-file <runtimes.json>] [--before-turn-cmd <cmd>] [--no-send-guard]');
    process.exit(1);
  }

  const logger = createLogg('replay-benchmark').withLogLevel(LogLevel.Warning);
  const config = loadConfig();
  const spec = JSON.parse(readFileSync(resolve(values.spec), 'utf8')) as ReplayBenchmarkSpec;
  const candidates: ReplayCandidateSpec[] = values.models
    .split(',')
    .map(s => s.trim())
    .filter(Boolean)
    .map(raw => parseReplayCandidateSpec(raw, config));
  const concurrency = Math.max(1, Number(values.concurrency));
  const maxSteps = Math.max(1, Number(values['max-steps']));
  const timeoutMs = Math.max(10_000, Number(values['timeout-sec']) * 1_000);
  const enableSendGuard = !values['no-send-guard'];
  const runtimeOverrides = loadRuntimeOverrides(values['runtime-file'], config.runtime);
  const beforeTurnCmd = values['before-turn-cmd'];

  const db = openReadOnlyDatabase(config.database.path, logger);

  const cleanup = (): void => {
    try {
      db.$client.close();
    } catch {
      // Ignore already-closed DB handle.
    }
  };

  const onSignal = (): void => {
    cleanup();
    process.exit(130);
  };
  process.once('SIGINT', onSignal);
  process.once('SIGTERM', onSignal);

  try {
    const tasks: { moment: ReplayBenchmarkMoment; candidate: ReplayCandidateSpec }[] = [];
    for (const moment of spec.moments) {
      for (const candidate of candidates) tasks.push({ moment, candidate });
    }

    const results: Record<string, Record<string, ReplayMomentResult>> = {};
    for (const m of spec.moments) results[m.id] = {};

    let completedCount = 0;
    const totalCount = tasks.length;

    await runWithConcurrency(tasks, concurrency, async ({ moment, candidate }, workerIndex) => {
      const started = Date.now();
      try {
        if (beforeTurnCmd) {
          await execFileAsync('/bin/bash', ['-c', beforeTurnCmd], {
            env: { ...process.env, REPLAY_SLOT: String(workerIndex) },
            timeout: 30_000,
          });
        }
        const runtimeOverride = runtimeOverrides
          ? runtimeOverrides[workerIndex % runtimeOverrides.length]
          : undefined;
        const res = await replayChatMoment({
          db,
          config,
          chatId: moment.chatId,
          targetEventId: moment.targetEventId,
          model: candidate.model,
          ...(moment.triggerOverride ? { triggerOverride: moment.triggerOverride } : {}),
          maxSteps,
          timeoutMs,
          enableSendGuard,
          ...(runtimeOverride ? { runtimeOverride } : {}),
          logger,
        });
        results[moment.id]![candidate.label] = res;
        completedCount++;
        const summary = res.outboundActions.length > 0
          ? formatOutboundAction(res.outboundActions[0]!).slice(0, 70).replace(/\n/g, ' ')
          : (res.spawnedAgents.length > 0 ? `spawn(${res.spawnedAgents.map(a => a.taskName).join(',')})` : '(silent)');
        console.log(
          `[${completedCount}/${totalCount}] ${moment.id} | ${candidate.label} | ${res.status} | `
          + `wall=${(res.wallMs / 1000).toFixed(1)}s first=${formatSec(res.firstStepMs)} steps=${res.stepCount} `
          + `out=${res.totalUsage.outputTokens} | ${summary}`,
        );
      } catch (error) {
        completedCount++;
        const msg = error instanceof Error ? error.message : String(error);
        console.error(`[${completedCount}/${totalCount}] ${moment.id} | ${candidate.label} | FAILED (${((Date.now() - started) / 1000).toFixed(1)}s): ${msg}`);
      }
    });

    const outDir = resolve(values.out);
    mkdirSync(outDir, { recursive: true });
    const output: ReplayBenchmarkRunOutput = {
      title: spec.title ?? 'Historical Replay Benchmark',
      generatedAt: new Date().toISOString(),
      candidates: candidates.map(c => ({ label: c.label, modelName: c.modelName })),
      moments: spec.moments,
      results,
    };
    const jsonPath = resolve(outDir, 'results.json');
    const mdPath = resolve(outDir, 'report.md');
    mkdirSync(dirname(jsonPath), { recursive: true });
    writeFileSync(jsonPath, JSON.stringify(output, null, 2), 'utf8');
    writeFileSync(mdPath, buildMarkdownReport(output), 'utf8');
    console.log(`\nWrote benchmark outputs:\n- ${jsonPath}\n- ${mdPath}`);
  } finally {
    cleanup();
  }
};

void main();
