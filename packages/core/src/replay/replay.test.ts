import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import type {
  AgentDriver,
  HostStepResult,
  HostStepSession,
  PromptEnvelope,
  ToolCall,
} from '@cahciua/contracts';
import { DEFAULT_MEMORY_LIMITS, emptyTokenUsage } from '@cahciua/contracts';
import {
  createChatStores,
  createDatabase,
  loadHistoricalWindowSnapshot,
  openReadOnlyDatabase,
  runMigrations,
} from '@cahciua/db';
import type { LlmEndpoint } from '@cahciua/llm';
import { createLogg } from '@guiiai/logg';
import { describe, expect, it } from 'vitest';

import { replayChatMoment } from './runner';
import type { AppConfig } from '../config/config';

const logger = createLogg('replay-test');

const dummyLlmEndpoint: LlmEndpoint = {
  apiFormat: 'gemini-generate-content',
  apiBaseUrl: 'http://127.0.0.1:0',
  apiKey: 'test',
  model: 'stub-model',
};

const makeTestAppConfig = (chatId: string, dbPath: string): AppConfig => ({
  models: new Map([['stub', dummyLlmEndpoint]]),
  acp: new Map(),
  telegram: { botToken: 'test', apiId: 1, apiHash: 'test' },
  database: { path: dbPath },
  memory: DEFAULT_MEMORY_LIMITS,
  stickerPacks: { windowLimit: 8, syncIntervalMs: 60_000, maxAnimationFrames: 5 },
  runtime: {
    shell: ['/bin/sh', '-c'],
    writeFile: ['/bin/sh', '-c', 'cat > "$0"'],
    readFile: ['/bin/cat'],
    writeFileSizeLimit: 1024 * 1024,
    readFileSizeLimit: 1024 * 1024,
  },
  chats: new Map([[chatId, {
    primary: { kind: 'llm', key: 'stub', endpoint: dummyLlmEndpoint },
    probe: { model: dummyLlmEndpoint },
    systemFiles: [],
    sendTypingAction: false,
    blockedUserIds: new Set(),
    operatorUserIds: new Set(),
    debounce: { initialDelayMs: 1_000, typingExtendMs: 5_000, maxDelayMs: 30_000 },
    compaction: { maxContextTokens: 200_000, keepMinMessages: 15, keepMaxMessages: 45, keepMaxTokens: 24_000 },
    maxAnimationFrames: 5,
    tools: { banSpammer: false },
    subagents: {
      backends: [{ kind: 'llm', key: 'stub', endpoint: dummyLlmEndpoint }],
      maxConcurrent: 5,
      maxDepth: 3,
      idleTtlMs: 60_000,
      tools: ['bash', 'read_tool_output'],
    },
  }]]),
});

const createStubDriver = (
  steps: readonly {
    readonly text?: string;
    readonly toolCalls?: readonly ToolCall[];
    readonly inputTokens?: number;
    readonly outputTokens?: number;
  }[],
  capturedPrompts: PromptEnvelope[],
  capturedToolResults: string[],
  options?: { readonly repeatLast?: boolean },
): AgentDriver => {
  let stepIdx = 0;
  return {
    mode: 'host_step',
    kind: 'llm:stub',
    model: 'stub-model',
    openSession: (): HostStepSession => ({
      getState: () => null,
      drainPendingChunks: () => [],
      step: async ({ userPrompt }): Promise<HostStepResult> => {
        if (userPrompt) capturedPrompts.push(userPrompt);
        const plan = stepIdx < steps.length
          ? steps[stepIdx]!
          : (options?.repeatLast ? steps.at(-1)! : { text: '', toolCalls: [] });
        stepIdx++;
        return {
          text: plan.text ?? '',
          toolCalls: plan.toolCalls ? [...plan.toolCalls] : [],
          usage: {
            inputTokens: plan.inputTokens ?? 1000,
            outputTokens: plan.outputTokens ?? 50,
            cacheReadTokens: 0,
            cacheWriteTokens: 0,
          },
        };
      },
      recordToolResults: async results => {
        for (const r of results) {
          capturedToolResults.push(r.content.map(c => (c.kind === 'text' ? c.text : `[${c.kind}]`)).join('\n'));
        }
      },
      recordToolNotifications: async () => undefined,
    }),
    compactLive: async () => ({ ok: false, reason: 'not used' }),
    compactCold: async () => ({ text: '', usage: emptyTokenUsage() }),
    dispose: async () => undefined,
  };
};

describe('historical replay engine', () => {
  it('reconstructs historical window without leaking future compactions, isolates COW writes, and enforces time-travel cutoffs', async () => {
    const tmpDir = mkdtempSync(join(tmpdir(), 'cahciua-replay-'));
    const dbPath = join(tmpDir, 'history.db');
    const chatId = '-100555';
    try {
      const rwDb = createDatabase(dbPath, logger);
      runMigrations(rwDb, logger);
      const stores = createChatStores(rwDb, chatId);

      // Historical timeline:
      // ev1: bot self-sent message (provides bot identity)
      // ev2: Alice message before target
      // ev3: Bob message (TARGET) with a Probe act + echo trigger
      // ev4: Future message AFTER target (must never appear in context or query_chat_db!)
      const targetTsMs = Date.UTC(2026, 11, 25, 4, 30, 0); // 2026-12-25T04:30:00Z
      const ev1 = stores.events.persistEvent({
        receivedAtMs: targetTsMs - 20_000,
        timestampSec: Math.floor((targetTsMs - 20_000) / 1000),
        utcOffsetMin: 480,
        payload: {
          type: 'message',
          messageId: '100',
          sender: { id: '999', displayName: 'Cahciua', username: 'CahciuaBot', isBot: true },
          plainText: '早安',
          content: [{ type: 'text', text: '早安' }],
          attachments: [],
          isSelfSent: true,
        },
      });
      const ev2 = stores.events.persistEvent({
        receivedAtMs: targetTsMs - 10_000,
        timestampSec: Math.floor((targetTsMs - 10_000) / 1000),
        utcOffsetMin: 480,
        payload: {
          type: 'message',
          messageId: '101',
          sender: { id: 'u1', displayName: 'Alice', username: 'alice', isBot: false },
          plainText: '谁吹了',
          content: [{ type: 'text', text: '谁吹了' }],
          attachments: [],
        },
      });
      stores.probe.persistLog({
        windowEpochId: 1,
        requestedAtMs: targetTsMs - 9_000,
        fedUpToEventId: ev2.id,
        decision: 'no_action',
        reason: 'No action trigger [eng=0.01, exp=0.02, other=0.01, silent=0.01, scue=0.02, echo=0.01]',
        modelName: 'gpt-6-luna-decisions',
        inputTokens: 100,
        outputTokens: 10,
        cacheReadTokens: 0,
        cacheWriteTokens: 0,
        createdAt: targetTsMs - 9_000,
      });

      const ev3 = stores.events.persistEvent({
        receivedAtMs: targetTsMs,
        timestampSec: Math.floor(targetTsMs / 1000),
        utcOffsetMin: 480,
        payload: {
          type: 'message',
          messageId: '102',
          sender: { id: 'u2', displayName: 'Bob', username: 'bob', isBot: false },
          plainText: '谁吹了',
          content: [{ type: 'text', text: '谁吹了' }],
          attachments: [],
        },
      });
      stores.probe.persistLog({
        windowEpochId: 1,
        requestedAtMs: targetTsMs + 1_500,
        fedUpToEventId: ev3.id,
        decision: 'act',
        reason: 'group echo moment [eng=0.01, exp=0.05, other=0.02, silent=0.01, scue=0.62, echo=0.71]',
        modelName: 'gpt-6-luna-decisions',
        inputTokens: 120,
        outputTokens: 10,
        cacheReadTokens: 0,
        cacheWriteTokens: 0,
        createdAt: targetTsMs + 1_500,
      });

      // Future event + future compaction whose kept tail overlaps ev2..ev3!
      stores.events.persistEvent({
        receivedAtMs: targetTsMs + 600_000,
        timestampSec: Math.floor((targetTsMs + 600_000) / 1000),
        utcOffsetMin: 480,
        payload: {
          type: 'message',
          messageId: '103',
          sender: { id: 'u1', displayName: 'Alice', isBot: false },
          plainText: '来自未来的绝密剧透',
          content: [{ type: 'text', text: '来自未来的绝密剧透' }],
          attachments: [],
        },
      });
      stores.window.advanceWindow({
        cursorEventId: ev2.id,
        summary: '未来生成的压缩摘要（不应出现在历史快照里）',
        usage: emptyTokenUsage(),
        modelName: 'gemini-4-carbon',
      });
      const baselineEventCount = stores.events.loadEventsFromId(0).length;
      rwDb.$client.close();

      // Open strictly read-only for replay.
      const roDb = openReadOnlyDatabase(dbPath, logger);
      const snap = loadHistoricalWindowSnapshot(roDb, chatId, ev3.id);
      expect(snap.windowEpochId).toBe(1);
      expect(snap.cursorEventId).toBe(0);
      expect(snap.summary).toBeNull();
      expect(snap.probeCheckpoints).toEqual([ev2.id]);
      expect(snap.probeTrigger?.encourageEcho).toBe(true);
      expect(snap.probeTrigger?.encourageSticker).toBe(true);

      const capturedPrompts: PromptEnvelope[] = [];
      const capturedToolResults: string[] = [];
      const stubDriver = createStubDriver(
        [
          {
            toolCalls: [
              {
                callId: 'c1',
                name: 'exec',
                kind: 'freeform',
                args: `
                  const q = await tools.query_chat_db({ sql: "SELECT message_id, text FROM messages ORDER BY event_id ASC" });
                  const mem = await tools.edit_memory({ target: "chat", action: "overwrite", text: "临时回放记忆" });
                  text(JSON.stringify({ rows: q.rows, memChanged: mem.changed }));
                `,
              },
              {
                callId: 'c2',
                name: 'spawn_agent',
                args: JSON.stringify({ task_name: 'deep_check', message: 'Investigate test detail' }),
              },
              {
                callId: 'c3',
                name: 'send_message',
                args: JSON.stringify({ text: '初稿回复', reply_to: '102', still_working: true }),
              },
            ],
            inputTokens: 5_000,
            outputTokens: 120,
          },
          {
            toolCalls: [
              {
                callId: 'c4',
                name: 'exec',
                kind: 'freeform',
                args: `
                  const edited = await tools.edit_own_message({ message_id: "103", text: "修改后的回复" });
                  text(JSON.stringify(edited));
                `,
              },
            ],
            inputTokens: 5_400,
            outputTokens: 80,
          },
          {
            toolCalls: [
              {
                callId: 'c5',
                name: 'forward_messages',
                args: JSON.stringify({ message_ids: ['102'] }),
              },
            ],
            inputTokens: 5_600,
            outputTokens: 40,
          },
        ],
        capturedPrompts,
        capturedToolResults,
      );

      const res = await replayChatMoment({
        db: roDb,
        config: makeTestAppConfig(chatId, dbPath),
        chatId,
        targetEventId: ev3.id,
        model: { kind: 'config', key: 'stub' },
        driverOverride: stubDriver,
        enableSendGuard: false,
        logger,
      });

      expect(res.status).toBe('completed');
      expect(res.stepCount).toBe(3);
      expect(res.trigger).toEqual({ kind: 'probe', encourageEcho: true, encourageSticker: true });
      expect(res.totalUsage.inputTokens).toBe(16_000);
      expect(res.totalUsage.outputTokens).toBe(240);

      // Historical clock rendered 2026-12-25 (NOT current wall date) and never leaked future message 103.
      const promptText = [
        ...capturedPrompts[0]!.stableGroups.flatMap(g => g),
        ...(capturedPrompts[0]!.volatileTail ?? []),
      ]
        .filter(p => p.kind === 'text')
        .map(p => p.text)
        .join('\n');
      expect(promptText).toContain('2026-12-25');
      expect(promptText).not.toContain('来自未来的绝密剧透');

      // query_chat_db saw ONLY messages <= ev3 (100, 101, 102) and NOT future message 103.
      const exec1Out = capturedToolResults[0]!;
      expect(exec1Out).toContain('102');
      expect(exec1Out).not.toContain('来自未来的绝密剧透');

      // Stateful outbound actions, edits, forwards, memory edits, and subagent spawns were all captured cleanly.
      expect(res.outboundActions.map(a => a.kind)).toEqual([
        'send_message',
        'edit_own_message',
        'forward_messages',
      ]);
      expect(res.spawnedAgents).toHaveLength(1);
      expect(res.spawnedAgents[0]!.agentPath).toBe('/root/deep_check');
      expect(res.spawnedAgents[0]!.model).toBe('stub');
      expect(res.memoryEdits).toHaveLength(1);
      expect(res.memoryEdits[0]!.content).toBe('临时回放记忆');

      // Read-only base database remained 100% untouched.
      const verifyStores = createChatStores(roDb, chatId);
      expect(verifyStores.events.loadEventsFromId(0)).toHaveLength(baselineEventCount);
      expect(verifyStores.memories.readChat()).toBe('');
      expect(ev1.id).toBeGreaterThan(0);

      roDb.$client.close();
    } finally {
      rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it('caps runaway turns cleanly via maxSteps', async () => {
    const tmpDir = mkdtempSync(join(tmpdir(), 'cahciua-replay-cap-'));
    const dbPath = join(tmpDir, 'cap.db');
    const chatId = '-100556';
    try {
      const rwDb = createDatabase(dbPath, logger);
      runMigrations(rwDb, logger);
      const stores = createChatStores(rwDb, chatId);
      const ev = stores.events.persistEvent({
        receivedAtMs: Date.UTC(2026, 11, 25, 5, 0, 0),
        timestampSec: Math.floor(Date.UTC(2026, 11, 25, 5, 0, 0) / 1000),
        utcOffsetMin: 480,
        payload: {
          type: 'message',
          messageId: '1',
          sender: { id: 'u1', displayName: 'Alice', isBot: false },
          plainText: 'hello',
          content: [{ type: 'text', text: 'hello' }],
          attachments: [],
        },
      });
      rwDb.$client.close();

      const roDb = openReadOnlyDatabase(dbPath, logger);
      const loopingDriver = createStubDriver(
        [{
          toolCalls: [{
            callId: 'loop',
            name: 'list_agents',
            args: '{}',
          }],
        }],
        [],
        [],
        { repeatLast: true },
      );

      const res = await replayChatMoment({
        db: roDb,
        config: makeTestAppConfig(chatId, dbPath),
        chatId,
        targetEventId: ev.id,
        model: { kind: 'config', key: 'stub' },
        driverOverride: loopingDriver,
        enableSendGuard: false,
        maxSteps: 2,
        logger,
      });

      expect(res.status).toBe('max_steps');
      expect(res.stepCount).toBe(2);
      roDb.$client.close();
    } finally {
      rmSync(tmpDir, { recursive: true, force: true });
    }
  });
});
