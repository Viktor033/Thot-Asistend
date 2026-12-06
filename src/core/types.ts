export type ChannelType = 'telegram' | 'whatsapp' | 'cli';

/**
 * Normalized inbound message emitted by any Channel Adapter.
 */
export interface IncomingMessage {
  id: string;
  channel: ChannelType;
  userId: string;
  userName?: string;
  chatId: string;
  text: string;
  timestamp: Date;
  metadata?: Record<string, unknown>;
}

export interface InlineButton {
  text: string;
  callbackData: string;
}

/**
 * Normalized outbound message sent through a Channel Adapter.
 */
export interface OutgoingMessage {
  channel: ChannelType;
  chatId: string;
  text: string;
  parseMode?: 'Markdown' | 'HTML' | 'Plain';
  replyToMessageId?: string;
  buttons?: InlineButton[][];
}

/**
 * JSON Schema subset used for provider-agnostic LLM function/tool declarations.
 */
export interface JsonSchemaProperty {
  type: 'string' | 'number' | 'integer' | 'boolean' | 'array' | 'object';
  description?: string;
  enum?: string[];
  items?: JsonSchemaProperty;
  properties?: Record<string, JsonSchemaProperty>;
  required?: string[];
}

export interface ToolParameterSchema {
  type: 'object';
  properties: Record<string, JsonSchemaProperty>;
  required?: string[];
}

/**
 * Execution context passed to every tool invocation.
 */
export interface AgentContext {
  sessionId: string;
  channel: ChannelType;
  userId: string;
  userName?: string;
  chatId: string;
  timezone: string;
  now: Date;
}

/**
 * Standardized result returned by a tool execution.
 */
export interface ToolExecutionResult {
  success: boolean;
  data?: unknown;
  error?: string;
}

/**
 * Contract for any modular tool registered in the ToolRegistry.
 */
export interface ToolDefinition<TArgs = Record<string, unknown>> {
  name: string;
  description: string;
  parameters: ToolParameterSchema;
  execute: (args: TArgs, context: AgentContext) => Promise<ToolExecutionResult> | ToolExecutionResult;
}

/**
 * Represents a tool call requested by the LLM.
 */
export interface ToolCall {
  id?: string;
  name: string;
  args: Record<string, unknown>;
}

/**
 * Represents a tool response returned to the LLM.
 */
export interface ToolResponsePart {
  id?: string;
  name: string;
  result: ToolExecutionResult;
}

/**
 * Conversation message stored in history or passed to the LLM provider.
 */
export type MessageRole = 'user' | 'assistant' | 'tool';

export interface ConversationMessage {
  role: MessageRole;
  content?: string;
  toolCalls?: ToolCall[];
  toolResponses?: ToolResponsePart[];
  createdAt?: string;
}

/**
 * Persistent Memory entity stored in SQLite.
 */
export interface MemoryRecord {
  id: number;
  userId: string;
  key: string;
  content: string;
  category: string;
  tags: string[];
  createdAt: string;
  updatedAt: string;
}

/**
 * Persistent Scheduled Job (one-off or recurring cron) stored in SQLite.
 */
export type ScheduleKind = 'once' | 'cron';
export type ScheduleStatus = 'active' | 'completed' | 'cancelled' | 'failed';

export interface ScheduledJobRecord {
  id: string;
  userId: string;
  channel: ChannelType;
  chatId: string;
  title: string;
  message: string;
  kind: ScheduleKind;
  cronExpression: string | null;
  runAt: string | null;
  timezone: string;
  status: ScheduleStatus;
  lastRunAt: string | null;
  createdAt: string;
}

/**
 * Per-user voice, language, and TTS/STT model preferences stored in SQLite.
 */
export type VoiceReplyMode = 'on_voice' | 'always' | 'never';
export type TTSProviderType = 'google' | 'groq' | 'openai' | 'elevenlabs';

export interface UserVoicePreferences {
  userId: string;
  language: string | null;
  ttsProvider: TTSProviderType | null;
  ttsModel: string | null;
  ttsVoice: string | null;
  sttModel: string | null;
  voiceReplyMode: VoiceReplyMode | null;
  updatedAt: string;
}

/**
 * Registered patient for automated Telegram appointment reminders.
 */
export interface PatientRecord {
  id: number;
  name: string;
  telegramChatId: string;
  telegramUsername: string | null;
  phone: string | null;
  active: boolean;
  createdAt: string;
  updatedAt: string;
}

export type AppointmentResponseStatus = 'pending' | 'confirmed' | 'cancelled';

/**
 * Audit record of appointment reminders already dispatched to patients.
 */
export interface SentAppointmentReminderRecord {
  eventId: string;
  token: string | null;
  patientId: number | null;
  telegramChatId: string;
  eventSummary: string;
  eventStartIso: string;
  responseStatus: AppointmentResponseStatus;
  respondedAt: string | null;
  sentAt: string;
}

/**
 * Clinical profile & session counter for a kinesiology patient stored in SQLite.
 */
export interface ClinicalRecord {
  id: number;
  patientKey: string;
  patientName: string;
  diagnosis: string | null;
  affectedArea: string | null;
  insurance: string | null;
  sessionsCompleted: number;
  sessionsTotal: number | null;
  generalNotes: string | null;
  createdAt: string;
  updatedAt: string;
}

/**
 * Individual kinesiology session evolution note linked to a ClinicalRecord.
 */
export interface ClinicalSessionRecord {
  id: number;
  recordId: number;
  sessionNumber: number | null;
  treatment: string | null;
  evolutionNotes: string;
  painLevel: number | null;
  sessionDate: string;
}
