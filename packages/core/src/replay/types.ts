import type {
  AgentDriver,
  ImageGenAspectRatio,
  ImageGenBackground,
  OpenAiImageQuality,
  GeminiImageSize,
  RuntimeConfig,
  SendMessageGuardVerdict,
  TokenUsage,
  ToolCall,
} from '@cahciua/contracts';
import type { DB } from '@cahciua/db';
import type { LlmEndpoint } from '@cahciua/llm';
import type { PrimaryTurnTrigger } from '@cahciua/prompts';
import type { Logger } from '@guiiai/logg';

import type { AppConfig } from '../config/config';

export type { PrimaryTurnTrigger };

export type ReplayModelSpec =
  | { readonly kind: 'config'; readonly key: string }
  | { readonly kind: 'endpoint'; readonly endpoint: LlmEndpoint };

export interface ReplayStepTelemetry {
  readonly stepNumber: number;
  readonly modelName: string;
  readonly requestedAtMs: number;
  readonly durationMs: number;
  readonly fedUpToCursor: number;
  readonly text: string;
  readonly reasoning?: string;
  readonly toolCalls: readonly ToolCall[];
  readonly usage: TokenUsage;
}

export type ReplayOutboundAction =
  | {
    readonly kind: 'send_message';
    readonly messageId: string;
    readonly text: string;
    readonly replyToMessageId?: string;
    readonly attachments?: readonly {
      readonly type: string;
      readonly fileName?: string;
      readonly path?: string;
      readonly byteLength?: number;
    }[];
    readonly timestampMs: number;
  }
  | {
    readonly kind: 'send_sticker';
    readonly messageId: string;
    readonly stickerKind: 'message' | 'pack' | 'upload';
    readonly sourceRef: string;
    readonly replyToMessageId?: string;
    readonly caption?: string;
    readonly timestampMs: number;
  }
  | {
    readonly kind: 'forward_messages';
    readonly sourceMessageIds: readonly string[];
    readonly forwardedMessageIds: readonly string[];
    readonly dropAuthor: boolean;
    readonly timestampMs: number;
  }
  | {
    readonly kind: 'edit_own_message';
    readonly messageId: string;
    readonly text: string;
    readonly timestampMs: number;
  }
  | {
    readonly kind: 'delete_own_message';
    readonly messageId: string;
    readonly timestampMs: number;
  }
  | {
    readonly kind: 'react';
    readonly messageId: string;
    readonly emoji: string | null;
    readonly timestampMs: number;
  }
  | {
    readonly kind: 'ban_spammer';
    readonly messageId: string;
    readonly userId?: string;
    readonly timestampMs: number;
  };

export interface ReplaySendGuardRecord {
  readonly text: string;
  readonly replyToMessageId?: string;
  readonly editingMessageId?: string;
  readonly stillWorking?: boolean;
  readonly verdict: SendMessageGuardVerdict;
  readonly durationMs: number;
}

export interface ReplaySpawnedAgentRecord {
  readonly agentPath: string;
  readonly taskName: string;
  readonly model?: string;
  readonly message: string;
  readonly timestampMs: number;
}

export interface ReplayAgentMessageRecord {
  readonly target: string;
  readonly message: string;
  readonly timestampMs: number;
}

export interface ReplayGeneratedImageRecord {
  readonly modelKey: string;
  readonly model: string;
  readonly prompt: string;
  readonly inputImageCount: number;
  readonly aspectRatio?: ImageGenAspectRatio;
  readonly background?: ImageGenBackground;
  readonly size?: string;
  readonly quality?: OpenAiImageQuality;
  readonly imageSize?: GeminiImageSize;
  readonly timestampMs: number;
}

export interface ReplayMemoryEditRecord {
  readonly scope: 'chat' | 'user';
  readonly userId?: string;
  readonly content: string;
  readonly changed: boolean;
  readonly timestampMs: number;
}

export interface ReplayMomentParams {
  /** Strictly read-only handle to the historical SQLite database. */
  readonly db: DB;
  readonly config: AppConfig;
  readonly chatId: string;
  readonly targetEventId: number;
  /** Target model configuration (ignored when `driverOverride` is supplied). */
  readonly model: ReplayModelSpec;
  /** Optional driver injection for deterministic unit tests. */
  readonly driverOverride?: AgentDriver;
  /** Optional explicit turn trigger; defaults to reconstructing from historical `probe_logs`. */
  readonly triggerOverride?: PrimaryTurnTrigger;
  /** Safety cap on model steps per turn (defaults to 10). */
  readonly maxSteps?: number;
  /** Overall turn wall-clock timeout in milliseconds (defaults to 240_000). */
  readonly timeoutMs?: number;
  /** Whether to run `sendGuard` when configured on the chat (defaults to true). */
  readonly enableSendGuard?: boolean;
  /** Optional isolated runtime override (e.g. ephemeral Docker snapshot container). */
  readonly runtimeOverride?: RuntimeConfig;
  /** Optional bot identity override when the database has no prior self-sent messages. */
  readonly botIdentityOverride?: { readonly botUserId: string; readonly botUsername?: string };
  readonly signal?: AbortSignal;
  readonly logger: Logger;
}

export interface ReplayMomentResult {
  readonly chatId: string;
  readonly targetEventId: number;
  readonly targetTimestampSec: number;
  readonly windowEpochId: number;
  readonly cursorEventId: number;
  readonly trigger: PrimaryTurnTrigger;
  readonly modelName: string;
  readonly status: 'completed' | 'max_steps' | 'aborted' | 'error';
  readonly error?: string;
  readonly wallMs: number;
  readonly firstStepMs?: number;
  readonly stepCount: number;
  readonly totalUsage: TokenUsage;
  readonly steps: readonly ReplayStepTelemetry[];
  readonly outboundActions: readonly ReplayOutboundAction[];
  readonly sendGuardRecords: readonly ReplaySendGuardRecord[];
  readonly spawnedAgents: readonly ReplaySpawnedAgentRecord[];
  readonly agentMessages: readonly ReplayAgentMessageRecord[];
  readonly generatedImages: readonly ReplayGeneratedImageRecord[];
  readonly memoryEdits: readonly ReplayMemoryEditRecord[];
  readonly finalText: string;
}
