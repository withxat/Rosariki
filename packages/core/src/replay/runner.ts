import { createAgent } from '@cahciua/agent';
import type { AgentDriver } from '@cahciua/contracts';
import { addTokenUsage, emptyTokenUsage } from '@cahciua/contracts';
import {
  loadHistoricalBotIdentity,
  loadHistoricalWindowSnapshot,
  loadMediaDescription,
} from '@cahciua/db';
import { createLinkPreviewer } from '@cahciua/link-preview';
import { callLlm, createLlmDriver, isDecisionEndpoint, isImageGenOnlyEndpoint } from '@cahciua/llm';
import type { LlmEndpoint, ModelEndpoint } from '@cahciua/llm';
import { createMediaDescriber } from '@cahciua/media';
import type { ChatMediaPolicy, VisionModelCaller } from '@cahciua/media';
import {
  renderPrimaryColdCompactionPrompt,
  renderPrimaryCompactionSystemPrompt,
  renderPrimarySystemPrompt,
  renderSendGuardSystemPrompt,
} from '@cahciua/prompts';
import type { PrimaryTurnTrigger } from '@cahciua/prompts';
import { createPrimaryToolset, DEFAULT_MAX_TOOL_TEXT_BYTES } from '@cahciua/tools';

import { buildPrimaryStepNudge } from '../chat/controller';
import { createPrimaryContextSource, createPrimaryHistory } from '../chat/primary-context';
import { createSendMessageGuard } from '../chat/send-guard';
import type { ResolvedChatConfig } from '../config/config';
import type { ChatEnv, RuntimeServices } from '../env';
import { createReplayStores } from './cow-stores';
import {
  createReplayCollabControl,
  createReplayImageGenControl,
  createReplayPlatform,
  createReplayStickerPackService,
} from './replay-platform';
import type {
  ReplayModelSpec,
  ReplayMomentParams,
  ReplayMomentResult,
  ReplaySendGuardRecord,
  ReplayStepTelemetry,
} from './types';

const DEFAULT_REPLAY_MAX_STEPS = 10;
const DEFAULT_REPLAY_TIMEOUT_MS = 240_000;

const GEMINI_THINKING_LEVELS = new Set(['minimal', 'low', 'medium', 'high', 'xhigh']);

/**
 * Resolves a CLI-friendly candidate spec into a `{ label, model, modelName }` tuple:
 * - `label=configKey` -> uses `config.models.get(configKey)`
 * - `label=gemini:<modelId>[:<thinkingLevel>]` -> clones an existing Gemini endpoint
 *   from `config.models` with the requested model ID and optional thinking level.
 */
export const parseReplayCandidateSpec = (
  raw: string,
  config: ReplayMomentParams['config'],
): { readonly label: string; readonly model: ReplayModelSpec; readonly modelName: string } => {
  const eq = raw.indexOf('=');
  const label = eq > 0 ? raw.slice(0, eq).trim() : raw.trim();
  const rhs = eq > 0 ? raw.slice(eq + 1).trim() : raw.trim();

  if (rhs.startsWith('gemini:')) {
    const parts = rhs.split(':');
    const modelId = parts[1];
    const thinkingLevel = parts[2];
    if (!modelId)
      throw new Error(`Invalid gemini candidate spec "${raw}". Expected "label=gemini:<modelId>[:<thinkingLevel>]".`);
    if (thinkingLevel && !GEMINI_THINKING_LEVELS.has(thinkingLevel))
      throw new Error(`Invalid Gemini thinkingLevel "${thinkingLevel}" in "${raw}".`);

    const template = (config.models.get('carbon')
      ?? [...config.models.values()].find(m => m.apiFormat === 'gemini-generate-content')) as LlmEndpoint | undefined;
    if (template?.apiFormat !== 'gemini-generate-content')
      throw new Error('No gemini-generate-content template model found in config.yaml.');

    const endpoint: LlmEndpoint = {
      ...template,
      model: modelId,
      thinking: {
        includeThoughts: true,
        ...(thinkingLevel ? { thinkingLevel: thinkingLevel as 'minimal' | 'low' | 'medium' | 'high' | 'xhigh' } : {}),
      },
    };
    return { label, model: { kind: 'endpoint', endpoint }, modelName: modelId };
  }

  const resolved = resolveModelEndpoint({ kind: 'config', key: rhs }, config.models);
  return { label, model: { kind: 'config', key: rhs }, modelName: resolved.model };
};

const resolveModelEndpoint = (
  spec: ReplayModelSpec,
  models: ReadonlyMap<string, ModelEndpoint>,
): LlmEndpoint => {
  if (spec.kind === 'endpoint') return spec.endpoint;
  const endpoint = models.get(spec.key);
  if (!endpoint) throw new Error(`Unknown replay model key "${spec.key}".`);
  if (isDecisionEndpoint(endpoint) || isImageGenOnlyEndpoint(endpoint))
    throw new Error(`Model "${spec.key}" (${endpoint.apiFormat}) cannot be used as a primary replay model.`);
  return endpoint;
};

const createReplayMediaDescriber = (
  params: Pick<ReplayMomentParams, 'db' | 'chatId' | 'logger'>,
  chatConfig: ResolvedChatConfig,
  persistMediaBlob: (dataWebp: Buffer) => string,
) => {
  if (!chatConfig.imageToText) return undefined;
  const descriptionOverlay = new Map<string, string>();
  const visionEndpoint = chatConfig.imageToText.model;
  const caller: VisionModelCaller = {
    model: visionEndpoint.model,
    call: async ({ system, prompt, signal, label }) => {
      const res = await callLlm({
        endpoint: visionEndpoint,
        system,
        prompt,
        signal,
        logger: params.logger,
        label,
      });
      return res.text;
    },
  };
  const policies = new Map<string, ChatMediaPolicy>([[
    params.chatId,
    {
      maxAnimationFrames: chatConfig.maxAnimationFrames,
      imageToText: { caller, maxConcurrency: chatConfig.imageToText.maxConcurrency },
    },
  ]]);
  const media = createMediaDescriber({
    policies,
    persistMediaBlob,
    lookupDescription: hash => {
      const local = descriptionOverlay.get(hash);
      if (local !== undefined) return { hash, altText: local, createdAt: Date.now() };
      return loadMediaDescription(params.db, hash);
    },
    persistDescription: record => {
      descriptionOverlay.set(record.hash, record.altText);
    },
    lookupCustomEmoji: () => null,
    persistCustomEmoji: () => undefined,
    getCustomEmojiInfo: async () => [],
    logger: params.logger,
  });
  return ({ buffer, detail, meta, signal }: Parameters<NonNullable<ChatEnv['describeImage']>>[0]) =>
    media.describeImage({ chatId: params.chatId, buffer, detail, meta, signal });
};

/**
 * Replays one historical group-chat turn at `targetEventId` against an isolated
 * Copy-on-Write sandbox, reusing production prompt rendering, toolset, send guard,
 * and `Agent` runtime with zero Telegram side effects and zero DB mutations.
 */
export const replayChatMoment = async (params: ReplayMomentParams): Promise<ReplayMomentResult> => {
  const { db, config, chatId, targetEventId, logger } = params;
  const chatConfig = config.chats.get(chatId);
  if (!chatConfig)
    throw new Error(`Chat "${chatId}" is not configured in AppConfig.`);

  const snapshot = loadHistoricalWindowSnapshot(db, chatId, targetEventId);
  const botIdentity = params.botIdentityOverride
    ?? loadHistoricalBotIdentity(db, chatId, targetEventId)
    ?? { botUserId: '0', botUsername: 'CahciuaBot' };

  const replayStartedAtMs = Date.now();
  const baseHistoricalNowMs = snapshot.targetEvent.event.receivedAtMs + 2_000;
  const historicalUtcOffsetMin = snapshot.targetEvent.event.utcOffsetMin;
  const clock = () => ({
    nowMs: baseHistoricalNowMs + (Date.now() - replayStartedAtMs),
    utcOffsetMin: historicalUtcOffsetMin,
  });

  const cow = createReplayStores(db, chatId, snapshot);
  const replayPlatform = createReplayPlatform({
    db,
    chatId,
    maxEventId: targetEventId,
    botUserId: botIdentity.botUserId,
    ...(botIdentity.botUsername ? { botUsername: botIdentity.botUsername } : {}),
    eventStore: cow.stores.events,
    lookupMediaBlob: cow.stores.lookupMediaBlob,
    clock,
    appendEvent: cow.appendEvent,
  });

  const stickerPacks = createReplayStickerPackService({
    db,
    ...(replayPlatform.groupStickerPackId ? { groupStickerPackId: replayPlatform.groupStickerPackId } : {}),
    windowLimit: config.stickerPacks.windowLimit,
  });

  const driver: AgentDriver = params.driverOverride ?? createLlmDriver({
    endpoint: resolveModelEndpoint(params.model, config.models),
    chatId,
    role: 'primary',
    logger,
  });
  const primaryModel = driver.model;

  const runtimeConfig = params.runtimeOverride ?? config.runtime;
  const linkPreviewer = chatConfig.linkPreview
    ? createLinkPreviewer({
        configs: new Map([[chatId, chatConfig.linkPreview]]),
        persistMediaBlob: cow.stores.persistMediaBlob,
        logger,
      })
    : undefined;

  const services: RuntimeServices = {
    platform: replayPlatform.platform,
    runtime: runtimeConfig,
    memoryLimits: config.memory,
    stickerPacks,
    createDriver: () => driver,
    ...(linkPreviewer ? { downloadPreviewImage: linkPreviewer.downloadPreviewImage } : {}),
    logger,
  };

  const describeImage = createReplayMediaDescriber(params, chatConfig, cow.stores.persistMediaBlob);
  const imageGenHandle = chatConfig.imageGen && chatConfig.imageGen.length > 0
    ? createReplayImageGenControl(chatConfig.imageGen.map(m => ({
        key: m.key,
        model: m.endpoint.model,
        protocol: m.endpoint.apiFormat,
        ...(m.description ? { description: m.description } : {}),
      })))
    : undefined;

  const env: ChatEnv = {
    chatId,
    config: chatConfig,
    services,
    stores: cow.stores,
    ...(describeImage ? { describeImage } : {}),
    ...(imageGenHandle ? { imageGen: imageGenHandle.control } : {}),
    logger,
  };

  const enableSendGuard = params.enableSendGuard ?? true;
  const hasSubagents = Boolean(chatConfig.subagents);
  const collabHandle = chatConfig.subagents
    ? createReplayCollabControl(
        chatConfig.subagents.maxDepth,
        chatConfig.subagents.backends.map(b => ({
          key: b.key,
          kind: b.kind,
          ...(b.endpoint.model ? { model: b.endpoint.model } : {}),
          ...(b.description ? { description: b.description } : {}),
        })),
      )
    : undefined;

  const [
    primarySystemPrompt,
    sendGuardSystemPrompt,
    compactionSystemPrompt,
    coldCompactionPrompt,
  ] = await Promise.all([
    renderPrimarySystemPrompt({
      platform: replayPlatform.platform.channelName,
      chatId,
      model: primaryModel,
      botUserId: replayPlatform.platform.botUserId,
      botUsername: replayPlatform.platform.botUsername,
      systemFiles: chatConfig.systemFiles,
      hasSubagents,
      hasModeration: chatConfig.tools.banSpammer,
    }),
    enableSendGuard && chatConfig.sendGuard
      ? renderSendGuardSystemPrompt({
          platform: replayPlatform.platform.channelName,
          chatId,
          model: primaryModel,
          guardModel: chatConfig.sendGuard.model.model,
          botUserId: replayPlatform.platform.botUserId,
          botUsername: replayPlatform.platform.botUsername,
          systemFiles: chatConfig.systemFiles,
          hasModeration: chatConfig.tools.banSpammer,
          mode: isDecisionEndpoint(chatConfig.sendGuard.model) ? 'decisions' : 'llm',
        })
      : Promise.resolve(undefined),
    renderPrimaryCompactionSystemPrompt({
      model: primaryModel,
      botUserId: replayPlatform.platform.botUserId,
      botUsername: replayPlatform.platform.botUsername,
    }),
    renderPrimaryColdCompactionPrompt({ model: primaryModel }),
  ]);

  const sendGuardRecords: ReplaySendGuardRecord[] = [];
  const rawSendGuard = enableSendGuard && chatConfig.sendGuard && sendGuardSystemPrompt !== undefined
    ? createSendMessageGuard({
        env,
        primaryModel,
        systemPrompt: sendGuardSystemPrompt,
        model: chatConfig.sendGuard.model,
        maxRejectionsPerTurn: chatConfig.sendGuard.maxRejectionsPerTurn,
        getActiveTasks: () => toolset.listActiveCells(),
        getActiveSubagents: () => [],
        now: clock,
      })
    : undefined;

  const wrappedSendGuard = rawSendGuard
    ? {
        review: async (draft: Parameters<typeof rawSendGuard.guard.review>[0], signal?: AbortSignal) => {
          const startedAt = Date.now();
          const verdict = await rawSendGuard.guard.review(draft, signal);
          sendGuardRecords.push({
            text: draft.text,
            ...(draft.replyToMessageId ? { replyToMessageId: draft.replyToMessageId } : {}),
            ...(draft.editingMessageId ? { editingMessageId: draft.editingMessageId } : {}),
            ...(draft.stillWorking !== undefined ? { stillWorking: draft.stillWorking } : {}),
            verdict,
            durationMs: Date.now() - startedAt,
          });
          return verdict;
        },
      }
    : undefined;

  let agent: ReturnType<typeof createAgent> | null = null;
  const toolset = createPrimaryToolset({
    chatId,
    platform: replayPlatform.platform,
    eventStore: cow.stores.events,
    toolOutputStore: cow.stores.toolOutputs,
    generatedImages: cow.stores.generatedImages,
    memories: cow.stores.memories,
    memoryLimits: config.memory,
    stickerPacks: stickerPacks.control,
    runtime: runtimeConfig,
    toolsConfig: chatConfig.tools,
    maxToolTextBytes: DEFAULT_MAX_TOOL_TEXT_BYTES,
    blockedUserIds: chatConfig.blockedUserIds,
    lookupCustomEmoji: cow.stores.lookupCustomEmoji,
    lookupMediaBlob: cow.stores.lookupMediaBlob,
    ...(linkPreviewer ? { downloadPreviewImage: linkPreviewer.downloadPreviewImage } : {}),
    ...(imageGenHandle ? { imageGen: imageGenHandle.control } : {}),
    logger,
    ...(collabHandle ? { collab: collabHandle.collab } : {}),
    ...(wrappedSendGuard ? { sendGuard: wrappedSendGuard } : {}),
    kvStore: cow.stores.codemodeStore('primary'),
    onNotify: ({ cellId, callId, text }) => {
      agent?.injectToolNotification({ callId, cellId, toolName: 'exec', text });
    },
  });

  const history = createPrimaryHistory({
    env,
    wakeupPolicy: {
      botUserId: replayPlatform.platform.botUserId,
      blockedUserIds: chatConfig.blockedUserIds,
    },
    isSlashCommandEvent: () => false,
    getPrimaryModel: () => primaryModel,
    getColdCompactionOverheadTokens: () => 0,
  });

  agent = createAgent(
    {
      role: 'primary',
      systemPrompt: primarySystemPrompt,
      tools: toolset.tools,
      compaction: {
        maxContextTokens: chatConfig.compaction.maxContextTokens,
        eager: false,
        fallbackSystemPrompt: compactionSystemPrompt,
        fallbackInstruction: coldCompactionPrompt,
      },
      ...(hasSubagents ? { buildStepNudge: buildPrimaryStepNudge } : {}),
    },
    {
      driver,
      sessionStore: cow.stores.session('primary'),
      toolOutputStore: cow.stores.toolOutputs,
      history,
      ...(describeImage ? { describeImage } : {}),
      logger,
    },
  );

  const trigger: PrimaryTurnTrigger = params.triggerOverride ?? (
    snapshot.probeTrigger
      ? {
          kind: 'probe',
          ...(snapshot.probeTrigger.encourageSticker ? { encourageSticker: true } : {}),
          ...(snapshot.probeTrigger.encourageEcho ? { encourageEcho: true } : {}),
        }
      : { kind: 'probe' }
  );

  const maxSteps = Math.max(1, params.maxSteps ?? DEFAULT_REPLAY_MAX_STEPS);
  const timeoutMs = Math.max(1_000, params.timeoutMs ?? DEFAULT_REPLAY_TIMEOUT_MS);
  const stepCapController = new AbortController();
  let hitMaxSteps = false;
  const signals: AbortSignal[] = [stepCapController.signal, AbortSignal.timeout(timeoutMs)];
  if (params.signal) signals.push(params.signal);
  const combinedSignal = AbortSignal.any(signals);

  let status: ReplayMomentResult['status'] = 'completed';
  let errorMessage: string | undefined;
  let finalText = '';

  const turnStartedAt = Date.now();
  try {
    const outcome = await agent.runTurn({
      context: createPrimaryContextSource({
        env,
        getPrimaryModel: () => primaryModel,
        getRunningTasks: () => toolset.listActiveCells(),
        getActiveSubagents: () => [],
        now: clock,
      }, trigger),
      triggerLabel: trigger.kind,
      signal: combinedSignal,
      onEvent: event => {
        if (event.type === 'step_completed' && event.willContinue && event.stepNumber >= maxSteps) {
          hitMaxSteps = true;
          stepCapController.abort(new Error(`Replay reached maxSteps (${maxSteps})`));
        }
      },
    });
    if (outcome.status === 'completed') {
      status = 'completed';
      finalText = outcome.finalText;
    } else {
      status = hitMaxSteps ? 'max_steps' : 'aborted';
    }
  } catch (error) {
    if (hitMaxSteps) {
      status = 'max_steps';
    } else if (combinedSignal.aborted) {
      status = 'aborted';
      errorMessage = error instanceof Error ? error.message : String(error);
    } else {
      status = 'error';
      errorMessage = error instanceof Error ? error.message : String(error);
    }
  } finally {
    await Promise.allSettled([
      toolset.dispose(),
      agent.dispose({ closeRemote: false }),
    ]);
  }

  const wallMs = Date.now() - turnStartedAt;
  const steps: ReplayStepTelemetry[] = cow.recordedSteps.map((s, idx) => ({
    stepNumber: idx + 1,
    modelName: s.modelName,
    requestedAtMs: s.requestedAtMs,
    durationMs: s.durationMs,
    fedUpToCursor: s.fedUpToCursor,
    text: s.text,
    ...(s.reasoning ? { reasoning: s.reasoning } : {}),
    toolCalls: s.toolCalls,
    usage: {
      inputTokens: s.inputTokens,
      outputTokens: s.outputTokens,
      cacheReadTokens: s.cacheReadTokens,
      cacheWriteTokens: s.cacheWriteTokens,
    },
  }));
  const totalUsage = steps.reduce((acc, s) => addTokenUsage(acc, s.usage), emptyTokenUsage());

  return {
    chatId,
    targetEventId,
    targetTimestampSec: snapshot.targetEvent.event.timestampSec,
    windowEpochId: snapshot.windowEpochId,
    cursorEventId: snapshot.cursorEventId,
    trigger,
    modelName: primaryModel,
    status,
    ...(errorMessage ? { error: errorMessage } : {}),
    wallMs,
    ...(steps[0] ? { firstStepMs: steps[0].durationMs } : {}),
    stepCount: steps.length,
    totalUsage,
    steps,
    outboundActions: replayPlatform.outboundActions,
    sendGuardRecords,
    spawnedAgents: collabHandle?.spawnedAgents ?? [],
    agentMessages: collabHandle?.agentMessages ?? [],
    generatedImages: imageGenHandle?.requests ?? [],
    memoryEdits: cow.recordedMemoryEdits,
    finalText,
  };
};
