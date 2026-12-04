import type {
  ChannelType,
  IncomingMessage,
  OutgoingMessage,
} from '../core/types.js';

export type IncomingMessageHandler = (
  message: IncomingMessage
) => Promise<string | void>;

/**
 * Contract for any messaging channel adapter (Telegram, WhatsApp, Discord, CLI).
 * Each adapter normalizes platform-specific webhooks/events into `IncomingMessage`
 * and formats `OutgoingMessage` for delivery.
 */
export interface ChannelAdapter {
  readonly channelType: ChannelType;

  /**
   * Registers the orchestrator callback that processes incoming messages.
   */
  onMessage(handler: IncomingMessageHandler): void;

  /**
   * Starts listening for incoming messages (long polling, webhook, or socket).
   */
  start(): Promise<void>;

  /**
   * Gracefully stops the channel connection.
   */
  stop(): Promise<void>;

  /**
   * Proactively sends an outbound message to a chat (e.g., for scheduled reminders).
   */
  sendMessage(message: OutgoingMessage): Promise<void>;
}
