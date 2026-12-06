import fs from 'node:fs';
import path from 'node:path';
import makeWASocket, {
  DisconnectReason,
  downloadMediaMessage,
  fetchLatestBaileysVersion,
  isJidBroadcast,
  isJidGroup,
  makeCacheableSignalKeyStore,
  useMultiFileAuthState,
  type proto,
  type WASocket,
} from '@whiskeysockets/baileys';
import pino, { type Logger } from 'pino';
import qrcode from 'qrcode-terminal';
import {
  formatClinicFullInfoMessage,
  formatClinicServicesList,
  type ClinicInfoConfig,
} from '../config/clinic.services.js';
import { AgentOrchestrator } from '../core/orchestrator.js';
import type {
  IncomingMessage,
  OutgoingMessage,
} from '../core/types.js';
import type { VoiceService } from '../core/voice.service.js';
import type {
  ChannelAdapter,
  IncomingMessageHandler,
} from './channel.interface.js';

export type WhatsAppTriggerMode = 'selected' | 'all';

export interface WhatsAppChannelOptions {
  authDir: string;
  allowedJids: string[];
  logger: Logger;
  voiceService?: VoiceService;
  clinicInfo?: ClinicInfoConfig;
  triggerMode?: WhatsAppTriggerMode;
  triggerPrefixes?: string[];
  triggerEmoji?: string;
  onClearSession?: (chatId: string) => number;
}

const WHATSAPP_MAX_MESSAGE_LENGTH = 4000;
const OUTBOUND_CACHE_TTL_MS = 2 * 60 * 1000; // 2 minutes
const MAX_MESSAGE_AGE_SECONDS = 120; // Ignore historical messages older than 2 minutes
const MAX_RECENT_MESSAGES_CACHE = 500;
const BOT_REPLY_PREFIX = '🤖 *Thoth:*\n';

export class WhatsAppChannel implements ChannelAdapter {
  public readonly channelType = 'whatsapp' as const;
  private readonly authDir: string;
  private readonly allowedJids: Set<string>;
  private readonly allowedPhones: Set<string>;
  private readonly logger: Logger;
  private readonly voiceService?: VoiceService;
  private readonly clinicInfo?: ClinicInfoConfig;
  private readonly onClearSession?: (chatId: string) => number;
  private triggerMode: WhatsAppTriggerMode;
  private readonly triggerPrefixes: string[];
  private readonly triggerEmoji: string;
  private messageHandler: IncomingMessageHandler | null = null;
  private socket: WASocket | null = null;
  private isStopping = false;
  private reconnectTimer: NodeJS.Timeout | null = null;

  // Anti-loop, deduplication & recent messages cache (for emoji reaction selection)
  private readonly sentMessageIds = new Map<string, number>();
  private readonly recentOutboundTexts = new Map<string, number>();
  private readonly recentOutboundAudioBytes = new Map<number, number>();
  private readonly processedMessageIds = new Map<string, number>();
  private readonly sentMessagePayloads = new Map<string, proto.IMessage>();
  private readonly recentMessagesById = new Map<string, proto.IWebMessageInfo>();
  private consoleFilterInstalled = false;

  constructor(options: WhatsAppChannelOptions) {
    this.authDir = path.resolve(process.cwd(), options.authDir);
    this.logger = options.logger;
    this.voiceService = options.voiceService;
    this.clinicInfo = options.clinicInfo;
    this.onClearSession = options.onClearSession;
    this.triggerMode = options.triggerMode ?? 'selected';
    this.triggerPrefixes = (
      options.triggerPrefixes ?? ['thoth', '!thoth', '/t']
    )
      .map((p) => p.trim().toLowerCase())
      .filter(Boolean);
    this.triggerEmoji = (options.triggerEmoji ?? '🤖').trim();

    // Normalize whitelist entries to support both full JIDs (e.g. 5491122334455@s.whatsapp.net)
    // and raw phone numbers (e.g. +5491122334455 or 5491122334455)
    this.allowedJids = new Set();
    this.allowedPhones = new Set();

    for (const raw of options.allowedJids) {
      const trimmed = raw.trim();
      if (!trimmed) continue;
      this.allowedJids.add(trimmed.toLowerCase());
      const digitsOnly = trimmed.split('@')[0]?.replace(/\D/g, '');
      if (digitsOnly) {
        this.allowedPhones.add(digitsOnly);
      }
    }
  }

  public onMessage(handler: IncomingMessageHandler): void {
    this.messageHandler = handler;
  }

  public async start(): Promise<void> {
    this.isStopping = false;
    await this.connectSocket();
  }

  public async stop(): Promise<void> {
    this.isStopping = true;
    if (this.reconnectTimer) {
      clearTimeout(this.reconnectTimer);
      this.reconnectTimer = null;
    }
    if (this.socket) {
      try {
        this.socket.end(undefined);
      } catch {
        // Ignore socket close errors during shutdown
      }
      this.socket = null;
    }
    this.logger.info('WhatsApp channel stopped');
  }

  public async sendMessage(
    message: OutgoingMessage,
    quotedMsg?: proto.IWebMessageInfo
  ): Promise<void> {
    if (!this.socket) {
      throw new Error('WhatsApp socket is not connected.');
    }

    this.pruneCaches();

    // Prefix agent replies so any self-chat echo is visually clear and deterministic
    const payloadText = message.text.startsWith('🤖 *Thoth:*')
      ? message.text
      : `${BOT_REPLY_PREFIX}${message.text}`;

    const chunks = this.chunkText(payloadText, WHATSAPP_MAX_MESSAGE_LENGTH);
    for (let i = 0; i < chunks.length; i++) {
      const chunk = chunks[i]!;
      const normalizedChunk = chunk.trim();
      this.recentOutboundTexts.set(normalizedChunk, Date.now());

      this.logger.info(
        {
          chatId: message.chatId,
          quoted: Boolean(i === 0 && quotedMsg),
          preview: normalizedChunk.slice(0, 100),
        },
        '[WA-DEBUG] Sending outbound WhatsApp reply...'
      );

      const sendOpts = i === 0 && quotedMsg ? { quoted: quotedMsg } : undefined;
      const sent = await this.socket.sendMessage(
        message.chatId,
        { text: chunk },
        sendOpts
      );
      const sentId = sent?.key?.id;
      if (sentId) {
        this.sentMessageIds.set(sentId, Date.now());
        this.processedMessageIds.set(sentId, Date.now());
        if (sent?.message) {
          this.sentMessagePayloads.set(sentId, sent.message);
        }
        this.logger.info(
          { sentId, chatId: message.chatId },
          '[WA-DEBUG] Outbound WhatsApp reply sent and ID cached in anti-loop guard'
        );
      }
    }
  }

  private async sendVoiceReply(
    chatId: string,
    text: string,
    scopedUserId: string,
    quotedMsg?: proto.IWebMessageInfo
  ): Promise<void> {
    if (!this.socket || !this.voiceService) return;

    try {
      await this.socket.sendPresenceUpdate('recording', chatId).catch(() => {});
      const audio = await this.voiceService.synthesizeSpeech(text, scopedUserId);

      // Pre-register byte size so self-chat echoes arriving mid-flight never trigger a loop
      this.recentOutboundAudioBytes.set(audio.buffer.length, Date.now());

      const sent = await this.socket.sendMessage(
        chatId,
        {
          audio: audio.buffer,
          mimetype: audio.mimeType,
          ptt: true,
        },
        quotedMsg ? { quoted: quotedMsg } : undefined
      );

      const sentId = sent?.key?.id;
      if (sentId) {
        this.sentMessageIds.set(sentId, Date.now());
        this.processedMessageIds.set(sentId, Date.now());
        if (sent?.message) {
          this.sentMessagePayloads.set(sentId, sent.message);
        }
      }

      this.logger.info(
        {
          chatId,
          sentId: sentId ?? null,
          bytes: audio.buffer.length,
          mimeType: audio.mimeType,
        },
        '[WA-VOICE] Sent voice note reply on WhatsApp'
      );
    } catch (err) {
      this.logger.warn(
        {
          chatId,
          err: err instanceof Error ? err.message : String(err),
        },
        '[WA-VOICE] Failed to generate/send voice reply (text reply already delivered)'
      );
    } finally {
      void this.socket?.sendPresenceUpdate('paused', chatId).catch(() => {});
    }
  }

  private pruneCaches(): void {
    const now = Date.now();
    for (const [id, ts] of this.sentMessageIds.entries()) {
      if (now - ts > OUTBOUND_CACHE_TTL_MS) {
        this.sentMessageIds.delete(id);
      }
    }
    for (const [txt, ts] of this.recentOutboundTexts.entries()) {
      if (now - ts > OUTBOUND_CACHE_TTL_MS) {
        this.recentOutboundTexts.delete(txt);
      }
    }
    for (const [size, ts] of this.recentOutboundAudioBytes.entries()) {
      if (now - ts > OUTBOUND_CACHE_TTL_MS) {
        this.recentOutboundAudioBytes.delete(size);
      }
    }
    for (const [id, ts] of this.processedMessageIds.entries()) {
      if (now - ts > OUTBOUND_CACHE_TTL_MS) {
        this.processedMessageIds.delete(id);
        this.sentMessagePayloads.delete(id);
      }
    }
  }

  /**
   * Suppresses noisy hardcoded `console.error` / `console.warn` / `console.log` calls emitted
   * directly by Baileys' `libsignal` CJS dependency (`session_cipher.js` / `queue_job.js`),
   * which bypass Pino completely.
   */
  private installLibsignalConsoleFilter(): void {
    if (this.consoleFilterInstalled) return;
    this.consoleFilterInstalled = true;

    const isLibsignalNoise = (args: unknown[]): boolean => {
      const combined = args
        .map((arg) => {
          if (typeof arg === 'string') return arg;
          if (arg instanceof Error) return `${arg.name}: ${arg.message}`;
          return '';
        })
        .join(' ');

      return (
        combined.includes('Failed to decrypt message with any known session') ||
        combined.includes('Session error:') ||
        combined.includes('MessageCounterError') ||
        combined.includes('Key used already or never filled') ||
        combined.includes('Bad MAC') ||
        combined.includes('Closing open session in favor of incoming prekey bundle') ||
        combined.includes('Closing session:') ||
        combined.includes('Removing old closed session:')
      );
    };

    const origError = console.error.bind(console);
    const origWarn = console.warn.bind(console);
    const origLog = console.log.bind(console);

    console.error = (...args: unknown[]) => {
      if (isLibsignalNoise(args)) {
        return;
      }
      origError(...args);
    };

    console.warn = (...args: unknown[]) => {
      if (isLibsignalNoise(args)) {
        return;
      }
      origWarn(...args);
    };

    console.log = (...args: unknown[]) => {
      if (isLibsignalNoise(args)) {
        return;
      }
      origLog(...args);
    };
  }

  private async connectSocket(): Promise<void> {
    this.installLibsignalConsoleFilter();

    if (!fs.existsSync(this.authDir)) {
      fs.mkdirSync(this.authDir, { recursive: true });
    }

    const { state, saveCreds } = await useMultiFileAuthState(this.authDir);

    let version: [number, number, number] | undefined;
    try {
      const latest = await fetchLatestBaileysVersion();
      version = latest.version;
    } catch {
      // Fallback to Baileys bundled default version if offline/unreachable
    }

    // Silence Baileys internal logger ('silent') so background group_cipher / SenderKey
    // decryption failures ("failed to decrypt message" on @g.us) don't flood the console.
    const baileysLogger = pino({ level: 'silent' });

    const sock = makeWASocket({
      auth: {
        creds: state.creds,
        // Wrap key store in memory cache to prevent Windows file I/O race conditions
        // that cause MessageCounterError & Bad MAC during Signal ratchet updates
        keys: makeCacheableSignalKeyStore(state.keys, baileysLogger as any),
      },
      ...(version ? { version } : {}),
      logger: baileysLogger as any,
      printQRInTerminal: false,
      markOnlineOnConnect: false,
      syncFullHistory: false,
      // Provide getMessage callback so Baileys can fulfill retry receipts on Bad MAC
      getMessage: async (key) => {
        if (key.id && this.sentMessagePayloads.has(key.id)) {
          return this.sentMessagePayloads.get(key.id);
        }
        return proto.Message.fromObject({});
      },
      // Skip fetching/caching group metadata since Thoth only processes 1:1 & self chats
      shouldIgnoreJid: (jid) =>
        isJidGroup(jid) || isJidBroadcast(jid) || jid.endsWith('@newsletter'),
    });

    this.socket = sock;

    sock.ev.on('creds.update', saveCreds);

    sock.ev.on('connection.update', (update) => {
      const { connection, lastDisconnect, qr } = update;

      if (qr) {
        this.logger.info(
          'WhatsApp QR code received — scan it with WhatsApp (Linked Devices):'
        );
        console.log('\n============================================================');
        console.log('📱 SCAN THIS QR CODE WITH WHATSAPP (Linked Devices -> Link a Device)');
        console.log('============================================================\n');
        qrcode.generate(qr, { small: true });
        console.log('============================================================\n');
      }

      if (connection === 'open') {
        const botLid = (sock.user as { lid?: string } | undefined)?.lid ?? null;
        this.logger.info(
          {
            userJid: sock.user?.id,
            userLid: botLid,
            userName: sock.user?.name,
            whitelistActive: this.allowedJids.size > 0,
            triggerMode: this.triggerMode,
            triggerPrefixes: this.triggerPrefixes,
            triggerEmoji: this.triggerEmoji,
          },
          'WhatsApp channel connected and ready'
        );
      }

      if (connection === 'close') {
        const statusCode = (
          lastDisconnect?.error as { output?: { statusCode?: number } } | undefined
        )?.output?.statusCode;

        const isLoggedOut = statusCode === DisconnectReason.loggedOut;

        this.logger.warn(
          { statusCode, isLoggedOut },
          'WhatsApp connection closed'
        );

        if (!this.isStopping && !isLoggedOut) {
          this.logger.info('Reconnecting to WhatsApp in 4 seconds...');
          this.reconnectTimer = setTimeout(() => {
            void this.connectSocket();
          }, 4000);
        } else if (isLoggedOut) {
          this.logger.error(
            { authDir: this.authDir },
            'WhatsApp session logged out. Delete the auth_whatsapp directory and restart to scan a new QR code.'
          );
        }
      }
    });

    sock.ev.on('messages.upsert', async ({ messages, type }) => {
      // Accept both 'notify' (standard incoming) and 'append' (often used by WhatsApp for self-messages)
      if (type !== 'notify' && type !== 'append') {
        return;
      }

      for (const msg of messages) {
        try {
          await this.handleRawMessage(msg, type);
        } catch (err) {
          this.logger.error(
            {
              err: err instanceof Error ? err.message : String(err),
              remoteJid: msg.key?.remoteJid ?? null,
              id: msg.key?.id ?? null,
            },
            '[WA-ERROR] Unhandled exception in handleRawMessage'
          );
        }
      }
    });
  }

  private async handleRawMessage(
    msg: proto.IWebMessageInfo,
    upsertType: string
  ): Promise<void> {
    const key = msg.key as (proto.IMessageKey & { remoteJidAlt?: string }) | undefined;
    const remoteJid = key?.remoteJid;

    if (!remoteJid) {
      return;
    }

    // 1. Quietly ignore group chats (@g.us), status broadcasts, and WhatsApp Channels (@newsletter)
    // before logging so background group traffic never clutters the terminal
    if (
      remoteJid === 'status@broadcast' ||
      isJidBroadcast(remoteJid) ||
      remoteJid.endsWith('@g.us') ||
      isJidGroup(remoteJid) ||
      remoteJid.endsWith('@newsletter')
    ) {
      this.logger.debug(
        { remoteJid, id: key?.id },
        '[WA-DEBUG] Ignored group/broadcast/newsletter message'
      );
      return;
    }

    // 2. Safely ignore undecryptable stub messages (e.g. CIPHERTEXT stub with no msg.message payload)
    if (!msg.message) {
      if (!remoteJid.endsWith('@g.us') && remoteJid !== 'status@broadcast') {
        this.logger.warn(
          {
            remoteJid,
            remoteJidAlt: key?.remoteJidAlt ?? null,
            id: key?.id,
            fromMe: Boolean(key?.fromMe),
            stubType: msg.messageStubType ?? null,
            stubParameters: msg.messageStubParameters ?? null,
          },
          '⚠️ [WA-1:1] Incoming 1:1 message arrived as undecryptable stub (msg.message is empty — Baileys requested Signal retry)'
        );
      }
      return;
    }

    this.pruneCaches();

    // 3. For 'append' events, ensure the message is fresh (not old history sync)
    if (upsertType === 'append' && msg.messageTimestamp) {
      const msgEpochSeconds = Number(msg.messageTimestamp);
      const ageSeconds = Math.floor(Date.now() / 1000) - msgEpochSeconds;
      if (ageSeconds > MAX_MESSAGE_AGE_SECONDS) {
        this.logger.debug(
          { id: key?.id, remoteJid, ageSeconds },
          '[WA-1:1] Skipped old historical message from append sync'
        );
        return;
      }
    }

    // 4. Anti-loop & duplicate check
    if (key.id && this.sentMessageIds.has(key.id)) {
      this.logger.debug(
        { id: key.id, remoteJid },
        '[WA-DEBUG] Skipped bot outbound message echo (ID match)'
      );
      return;
    }

    if (key.id && this.processedMessageIds.has(key.id)) {
      return;
    }

    // 4a. Check if this is an emoji reaction selecting an earlier message (e.g. reacting with 🤖)
    const reaction = this.extractReactionMessage(msg.message);
    if (reaction) {
      await this.handleReactionTrigger(reaction, remoteJid, key.remoteJidAlt);
      return;
    }

    // Cache recent 1:1 messages by ID so reacting with 🤖 later can retrieve & answer them
    if (key.id) {
      this.cacheRecentMessage(key.id, msg);
    }

    // Log raw 1:1 / self candidate message now that background group noise is filtered out
    this.logger.info(
      {
        upsertType,
        id: key.id,
        remoteJid,
        remoteJidAlt: key.remoteJidAlt ?? null,
        fromMe: Boolean(key.fromMe),
        triggerMode: this.triggerMode,
        pushName: msg.pushName ?? null,
        messageObjectKeys: Object.keys(msg.message),
      },
      '[WA-1:1] Incoming private/self WhatsApp message detected'
    );

    const rawTextForTriggerCheck = this.extractMessageText(msg.message)?.trim() ?? '';
    const startsWithCommand =
      rawTextForTriggerCheck === '/modo' ||
      rawTextForTriggerCheck.startsWith('/modo ') ||
      rawTextForTriggerCheck === '/voice' ||
      rawTextForTriggerCheck.startsWith('/voice ') ||
      rawTextForTriggerCheck === '/servicios' ||
      rawTextForTriggerCheck === '/turnos' ||
      rawTextForTriggerCheck === '/info' ||
      rawTextForTriggerCheck === '/id' ||
      rawTextForTriggerCheck === '/clear';
    const prefixMatchOnRaw = this.matchTriggerPrefix(rawTextForTriggerCheck);

    if (key.fromMe) {
      const isSelf = this.isSelfChat(remoteJid, key.remoteJidAlt);
      // Allow fromMe in third-party chats ONLY if the user explicitly selected it via prefix or slash command
      if (!isSelf && !prefixMatchOnRaw.matched && !startsWithCommand) {
        this.logger.info(
          {
            remoteJid,
            remoteJidAlt: key.remoteJidAlt ?? null,
            botUserId: this.socket?.user?.id ?? null,
            botUserLid:
              (this.socket?.user as { lid?: string } | undefined)?.lid ?? null,
          },
          '[WA-1:1] Skipped: fromMe message in third-party chat without trigger prefix'
        );
        return;
      }
    }

    // 5. Enforce optional WHATSAPP_ALLOWED_JIDS whitelist BEFORE downloading audio or calling LLM
    if (!this.isAuthorizedJid(remoteJid, key.remoteJidAlt)) {
      this.logger.warn(
        {
          unauthorizedJid: remoteJid,
          remoteJidAlt: key.remoteJidAlt ?? null,
          pushName: msg.pushName,
        },
        '[WA-1:1] Blocked unauthorized WhatsApp sender (not in WHATSAPP_ALLOWED_JIDS)'
      );
      return;
    }

    // 6. Extract quoted/selected message context (if user swipe-replied to a message)
    const quotedContext = this.extractQuotedContext(msg.message);

    // 7. Built-in utility commands (/id, /clear, /voice, /modo) — always active regardless of triggerMode
    if (rawTextForTriggerCheck === '/id') {
      if (key.id) this.processedMessageIds.set(key.id, Date.now());
      await this.sendMessage(
        {
          channel: 'whatsapp',
          chatId: remoteJid,
          text: `🪪 *WhatsApp JID*: \`${remoteJid}\``,
        },
        msg
      );
      return;
    }

    if (rawTextForTriggerCheck === '/clear') {
      if (key.id) this.processedMessageIds.set(key.id, Date.now());
      const deletedCount = this.onClearSession
        ? this.onClearSession(remoteJid)
        : 0;
      await this.sendMessage(
        {
          channel: 'whatsapp',
          chatId: remoteJid,
          text: `🧹 Cleared ${deletedCount} conversation messages from this WhatsApp session. Your persistent memories and scheduled reminders remain intact.`,
        },
        msg
      );
      return;
    }

    if (
      rawTextForTriggerCheck === '/voice' ||
      rawTextForTriggerCheck.startsWith('/voice ')
    ) {
      if (key.id) this.processedMessageIds.set(key.id, Date.now());
      if (!this.voiceService) {
        await this.sendMessage(
          {
            channel: 'whatsapp',
            chatId: remoteJid,
            text: '⚠️ El servicio de voz no está habilitado.',
          },
          msg
        );
        return;
      }
      const scopedUserId = AgentOrchestrator.buildScopedUserId(
        'whatsapp',
        remoteJid
      );
      const rawArgs = rawTextForTriggerCheck.slice('/voice'.length).trim();
      const reply = this.voiceService.handleVoiceCommand(scopedUserId, rawArgs);
      await this.sendMessage(
        {
          channel: 'whatsapp',
          chatId: remoteJid,
          text: reply,
        },
        msg
      );
      return;
    }

    if (
      rawTextForTriggerCheck === '/servicios' ||
      rawTextForTriggerCheck === '/turnos'
    ) {
      if (key.id) this.processedMessageIds.set(key.id, Date.now());
      await this.sendMessage(
        {
          channel: 'whatsapp',
          chatId: remoteJid,
          text: formatClinicServicesList(),
        },
        msg
      );
      return;
    }

    if (rawTextForTriggerCheck === '/info' && this.clinicInfo) {
      if (key.id) this.processedMessageIds.set(key.id, Date.now());
      await this.sendMessage(
        {
          channel: 'whatsapp',
          chatId: remoteJid,
          text: formatClinicFullInfoMessage(this.clinicInfo),
        },
        msg
      );
      return;
    }

    if (
      rawTextForTriggerCheck === '/modo' ||
      rawTextForTriggerCheck.startsWith('/modo ')
    ) {
      if (key.id) this.processedMessageIds.set(key.id, Date.now());
      const arg = rawTextForTriggerCheck.slice('/modo'.length).trim().toLowerCase();
      const reply = this.handleModeCommand(arg);
      await this.sendMessage(
        {
          channel: 'whatsapp',
          chatId: remoteJid,
          text: reply,
        },
        msg
      );
      return;
    }

    // 8. Enforce Selected-Message Mode BEFORE downloading audio or calling LLM
    if (this.triggerMode === 'selected') {
      const hasAudio = Boolean(this.extractAudioMessage(msg.message));
      const isReplyingToThoth = Boolean(quotedContext?.isThothMessage);
      const isSelfQuote = Boolean(key.fromMe && this.isSelfChat(remoteJid, key.remoteJidAlt) && quotedContext?.quotedText);

      // In 'selected' mode:
      // - Text messages trigger if: starts with trigger prefix (thoth / !thoth / /t), OR replies to Thoth, OR quotes a message in self-chat
      // - Audio messages trigger ONLY if: replies directly to Thoth OR is selected via 🤖 emoji reaction
      const isSelected =
        prefixMatchOnRaw.matched ||
        isReplyingToThoth ||
        isSelfQuote;

      if (!isSelected) {
        this.logger.info(
          {
            remoteJid,
            id: key.id,
            hasAudio,
            triggerMode: this.triggerMode,
            prefixes: this.triggerPrefixes,
            triggerEmoji: this.triggerEmoji,
          },
          '[WA-1:1] Ignored in "selected" mode (no trigger prefix, Thoth quote, or 🤖 reaction — cached in case you react with 🤖)'
        );
        return;
      }
    }

    // 9. Extract text OR audio payload (unwrapping deviceSentMessage / ephemeral / viewOnce wrappers)
    let text = prefixMatchOnRaw.matched
      ? prefixMatchOnRaw.cleanedText
      : rawTextForTriggerCheck;
    let incomingWasAudio = false;

    if (!text && !prefixMatchOnRaw.matched) {
      const audioInfo = this.extractAudioMessage(msg.message);
      if (audioInfo) {
        const audioByteLength = audioInfo.audioMessage.fileLength
          ? Number(audioInfo.audioMessage.fileLength)
          : 0;
        if (
          key.fromMe &&
          audioByteLength > 0 &&
          this.recentOutboundAudioBytes.has(audioByteLength)
        ) {
          this.logger.debug(
            { remoteJid, id: key.id, audioByteLength },
            '[WA-VOICE] Skipped own outbound voice reply echo (byte size match)'
          );
          return;
        }

        if (!this.voiceService) {
          await this.sendMessage(
            {
              channel: 'whatsapp',
              chatId: remoteJid,
              text: '⚠️ Recibí tu audio, pero el servicio de voz no está habilitado.',
            },
            msg
          );
          return;
        }

        if (key.id) {
          this.processedMessageIds.set(key.id, Date.now());
        }

        const transcribed = await this.downloadAndTranscribeAudio(
          msg,
          audioInfo,
          remoteJid
        );
        if (!transcribed) {
          return;
        }
        text = transcribed;
        incomingWasAudio = true;
      }
    }

    if (!text && quotedContext?.quotedText && prefixMatchOnRaw.matched) {
      text = 'Analizá y respondé este mensaje seleccionado.';
    }

    if (!text) {
      this.logger.info(
        {
          remoteJid,
          fromMe: Boolean(key.fromMe),
          messageObjectKeys: Object.keys(msg.message),
        },
        '[WA-1:1] Skipped: 1:1 event contains no user text or audio (e.g. protocolMessage / reaction / receipt)'
      );
      return;
    }

    if (
      text.startsWith('🤖 *Thoth:*') ||
      this.recentOutboundTexts.has(text)
    ) {
      this.logger.debug(
        { remoteJid, id: key.id },
        '[WA-1:1] Skipped by anti-loop guard (matches bot reply pattern)'
      );
      return;
    }

    // Mark message ID as processed so 'notify' + 'append' duplicates never run twice
    if (key.id) {
      this.processedMessageIds.set(key.id, Date.now());
    }

    const promptText = quotedContext?.quotedText
      ? `[Mensaje seleccionado/citado]: "${quotedContext.quotedText}"\n\n[Pedido del usuario]: ${text}`
      : text;

    await this.dispatchToOrchestratorAndReply({
      targetMsg: msg,
      remoteJid,
      remoteJidAlt: key.remoteJidAlt,
      fromMe: Boolean(key.fromMe),
      pushName: msg.pushName || undefined,
      rawUserText: text,
      promptText,
      incomingWasAudio,
    });
  }

  private async handleReactionTrigger(
    reaction: proto.Message.IReactionMessage,
    remoteJid: string,
    remoteJidAlt?: string
  ): Promise<void> {
    const emoji = (reaction.text ?? '').trim();
    const targetKeyId = reaction.key?.id;

    if (!emoji || emoji !== this.triggerEmoji || !targetKeyId) {
      return;
    }

    if (!this.isAuthorizedJid(remoteJid, remoteJidAlt)) {
      return;
    }

    if (this.sentMessageIds.has(targetKeyId)) {
      this.logger.debug(
        { targetKeyId, remoteJid },
        '[WA-SELECT] Ignored reaction on Thoth own outbound message'
      );
      return;
    }

    const targetMsg = this.recentMessagesById.get(targetKeyId);
    if (!targetMsg || !targetMsg.message) {
      this.logger.info(
        { targetKeyId, remoteJid, emoji },
        '[WA-SELECT] Reaction received for a message not in recent memory cache'
      );
      await this.sendMessage({
        channel: 'whatsapp',
        chatId: remoteJid,
        text: `⚠️ Ese mensaje es anterior al último reinicio y no está en mi caché reciente. Podés *responderlo/citarlo* escribiendo \`${this.triggerPrefixes[0] ?? 'thoth'}\` para que lo lea igual.`,
      });
      return;
    }

    const reactionDedupKey = `react:${targetKeyId}`;
    if (this.processedMessageIds.has(reactionDedupKey)) {
      return;
    }
    this.processedMessageIds.set(reactionDedupKey, Date.now());

    this.logger.info(
      { targetKeyId, remoteJid, emoji },
      '🎯 [WA-SELECT] Message selected via emoji reaction — processing with Thoth!'
    );

    let text = this.extractMessageText(targetMsg.message)?.trim() ?? '';
    let incomingWasAudio = false;

    if (!text) {
      const audioInfo = this.extractAudioMessage(targetMsg.message);
      if (audioInfo && this.voiceService) {
        const transcribed = await this.downloadAndTranscribeAudio(
          targetMsg,
          audioInfo,
          remoteJid
        );
        if (!transcribed) return;
        text = transcribed;
        incomingWasAudio = true;
      }
    }

    if (!text) {
      await this.sendMessage(
        {
          channel: 'whatsapp',
          chatId: remoteJid,
          text: '⚠️ El mensaje que seleccionaste con reacción no contiene texto ni audio.',
        },
        targetMsg
      );
      return;
    }

    await this.dispatchToOrchestratorAndReply({
      targetMsg,
      remoteJid,
      remoteJidAlt,
      fromMe: Boolean(targetMsg.key?.fromMe),
      pushName: targetMsg.pushName || undefined,
      rawUserText: text,
      promptText: text,
      incomingWasAudio,
    });
  }

  private async downloadAndTranscribeAudio(
    msg: proto.IWebMessageInfo,
    audioInfo: {
      audioMessage: proto.Message.IAudioMessage;
      unwrappedMessage: proto.IMessage;
    },
    remoteJid: string
  ): Promise<string | null> {
    if (!this.voiceService) return null;

    try {
      await this.socket?.sendPresenceUpdate('composing', remoteJid).catch(() => {});
      this.logger.info(
        {
          remoteJid,
          id: msg.key?.id,
          mimetype: audioInfo.audioMessage.mimetype ?? 'audio/ogg',
          seconds: audioInfo.audioMessage.seconds ?? null,
          ptt: Boolean(audioInfo.audioMessage.ptt),
        },
        '🎙️ [WA-VOICE] Downloading incoming WhatsApp audio message...'
      );

      const mediaMsg = {
        ...msg,
        message: audioInfo.unwrappedMessage,
      };

      const audioBuffer = (await downloadMediaMessage(
        mediaMsg as any,
        'buffer',
        {},
        {
          logger: pino({ level: 'silent' }) as any,
          reuploadRequest: this.socket!.updateMediaMessage,
        }
      )) as Buffer;

      const scopedUserId = AgentOrchestrator.buildScopedUserId(
        'whatsapp',
        remoteJid
      );

      const transcript = await this.voiceService.transcribeAudio({
        buffer: audioBuffer,
        mimeType: audioInfo.audioMessage.mimetype || 'audio/ogg',
        userId: scopedUserId,
      });

      if (!transcript) {
        await this.sendMessage(
          {
            channel: 'whatsapp',
            chatId: remoteJid,
            text: '🎙️ Recibí tu audio pero no pude detectar palabras claras. ¿Podés repetirlo?',
          },
          msg
        );
        return null;
      }

      return transcript;
    } catch (err) {
      const errorMsg = err instanceof Error ? err.message : String(err);
      this.logger.error(
        { err: errorMsg, remoteJid },
        '[WA-VOICE] Error downloading or transcribing WhatsApp audio'
      );
      await this.sendMessage(
        {
          channel: 'whatsapp',
          chatId: remoteJid,
          text: `⚠️ *Aviso:* ${errorMsg}`,
        },
        msg
      );
      return null;
    }
  }

  private async dispatchToOrchestratorAndReply(params: {
    targetMsg: proto.IWebMessageInfo;
    remoteJid: string;
    remoteJidAlt?: string;
    fromMe: boolean;
    pushName?: string;
    rawUserText: string;
    promptText: string;
    incomingWasAudio: boolean;
  }): Promise<void> {
    const {
      targetMsg,
      remoteJid,
      remoteJidAlt,
      fromMe,
      pushName,
      rawUserText,
      promptText,
      incomingWasAudio,
    } = params;

    if (!this.messageHandler) {
      await this.sendMessage(
        {
          channel: 'whatsapp',
          chatId: remoteJid,
          text: 'Thoth orchestrator is still initializing. Please try again in a moment.',
        },
        targetMsg
      );
      return;
    }

    this.logger.info(
      {
        chatMode: fromMe ? 'self-chat' : 'external-1:1',
        incomingWasAudio,
        remoteJid,
        remoteJidAlt: remoteJidAlt ?? null,
        id: targetMsg.key?.id ?? null,
        textPreview: rawUserText.slice(0, 100),
      },
      '✅ [WA-1:1] Selected message passed all filters — forwarding to Thoth Agent!'
    );

    const incoming: IncomingMessage = {
      id: targetMsg.key?.id ?? `${Date.now()}`,
      channel: 'whatsapp',
      userId: remoteJid,
      userName: pushName,
      chatId: remoteJid,
      text: promptText,
      timestamp: targetMsg.messageTimestamp
        ? new Date(Number(targetMsg.messageTimestamp) * 1000)
        : new Date(),
      metadata: {
        incomingWasAudio,
      },
    };

    const presenceInterval = setInterval(() => {
      void this.socket?.sendPresenceUpdate('composing', remoteJid).catch(() => {});
    }, 4000);

    try {
      await this.socket?.sendPresenceUpdate('composing', remoteJid);
      this.logger.info(
        {
          remoteJid,
          id: incoming.id,
          incomingWasAudio,
          textPreview: rawUserText.slice(0, 80),
        },
        '[WA-1:1] Calling Thoth Orchestrator / Active LLM Provider...'
      );

      const replyText = await this.messageHandler(incoming);

      this.logger.info(
        {
          remoteJid,
          id: incoming.id,
          hasReply: Boolean(replyText),
          replyLength: replyText ? replyText.length : 0,
        },
        '[WA-1:1] Orchestrator / Active LLM Provider returned response'
      );

      if (replyText) {
        const displayText = incomingWasAudio
          ? `🎙️ _"${rawUserText}"_\n\n${replyText}`
          : replyText;

        await this.sendMessage(
          {
            channel: 'whatsapp',
            chatId: remoteJid,
            text: displayText,
          },
          targetMsg
        );

        const scopedUserId = AgentOrchestrator.buildScopedUserId(
          'whatsapp',
          remoteJid
        );

        if (
          this.voiceService?.shouldReplyWithAudio({
            userId: scopedUserId,
            incomingWasAudio,
            userText: rawUserText,
          })
        ) {
          clearInterval(presenceInterval);
          await this.sendVoiceReply(
            remoteJid,
            replyText,
            scopedUserId,
            targetMsg
          );
        }
      }
    } catch (err) {
      const errorMsg = err instanceof Error ? err.message : String(err);
      this.logger.error(
        { err: errorMsg, remoteJid },
        '[WA-DEBUG] Error handling WhatsApp message (LLM or send failure)'
      );
      await this.sendMessage(
        {
          channel: 'whatsapp',
          chatId: remoteJid,
          text: `⚠️ *Aviso:* ${errorMsg}`,
        },
        targetMsg
      );
    } finally {
      clearInterval(presenceInterval);
      void this.socket?.sendPresenceUpdate('paused', remoteJid).catch(() => {});
    }
  }

  private handleModeCommand(arg: string): string {
    if (arg === 'selected' || arg === 'seleccionados') {
      this.triggerMode = 'selected';
      return (
        `🎯 *Modo de WhatsApp cambiado a:* \`selected\` (solo mensajes seleccionados).\n\n` +
        `Ahora solo responderé cuando selecciones un mensaje:\n` +
        `• Reaccionando con *${this.triggerEmoji}* a cualquier mensaje (texto o audio)\n` +
        `• Empezando con uno de estos prefijos: ${this.triggerPrefixes.map((p) => `\`${p}\``).join(', ')}\n` +
        `• Respondiendo/citando un mensaje anterior de Thoth (o citando un mensaje en tu auto-chat)`
      );
    }

    if (arg === 'all' || arg === 'todos') {
      this.triggerMode = 'all';
      return `💬 *Modo de WhatsApp cambiado a:* \`all\` (responderá todos los mensajes privados 1:1 permitidos).`;
    }

    return [
      `⚙️ *Modo actual de WhatsApp:* \`${this.triggerMode}\``,
      '',
      `• *Prefijos activadores*: ${this.triggerPrefixes.map((p) => `\`${p}\``).join(', ')}`,
      `• *Emoji selector*: ${this.triggerEmoji}`,
      '',
      '*Cómo seleccionar mensajes para que Thoth responda:*',
      `1. Reaccioná con ${this.triggerEmoji} sobre cualquier mensaje (texto o audio).`,
      `2. Deslizá para *responder/citar* un mensaje escribiendo \`${this.triggerPrefixes[0] ?? 'thoth'} <tu pedido>\`.`,
      `3. Respondé directamente a una respuesta previa de Thoth.`,
      '',
      '*Cambiar modo:*',
      '• `/modo selected` — Solo mensajes seleccionados',
      '• `/modo all` — Todos los mensajes 1:1',
    ].join('\n');
  }

  private matchTriggerPrefix(text: string): {
    matched: boolean;
    cleanedText: string;
  } {
    const trimmed = text.trim();
    if (!trimmed) return { matched: false, cleanedText: '' };

    const lower = trimmed.toLowerCase();
    for (const prefix of this.triggerPrefixes) {
      if (lower === prefix) {
        return { matched: true, cleanedText: '' };
      }
      if (
        lower.startsWith(prefix) &&
        /^[\s,:;!?-]/.test(trimmed.slice(prefix.length))
      ) {
        const cleaned = trimmed
          .slice(prefix.length)
          .replace(/^[\s,:;-]+/, '')
          .trim();
        return { matched: true, cleanedText: cleaned };
      }
    }

    return { matched: false, cleanedText: trimmed };
  }

  private cacheRecentMessage(id: string, msg: proto.IWebMessageInfo): void {
    this.recentMessagesById.set(id, msg);
    if (this.recentMessagesById.size > MAX_RECENT_MESSAGES_CACHE) {
      const oldestKey = this.recentMessagesById.keys().next().value;
      if (oldestKey) {
        this.recentMessagesById.delete(oldestKey);
      }
    }
  }

  private extractReactionMessage(
    message: proto.IMessage | null | undefined
  ): proto.Message.IReactionMessage | null {
    if (!message) return null;
    if (message.reactionMessage) return message.reactionMessage;
    if (message.deviceSentMessage?.message) {
      return this.extractReactionMessage(message.deviceSentMessage.message);
    }
    if (message.ephemeralMessage?.message) {
      return this.extractReactionMessage(message.ephemeralMessage.message);
    }
    return null;
  }

  private extractQuotedContext(
    message: proto.IMessage | null | undefined
  ): {
    quotedText: string | null;
    stanzaId: string | null;
    isThothMessage: boolean;
  } | null {
    if (!message) return null;

    if (message.deviceSentMessage?.message) {
      return this.extractQuotedContext(message.deviceSentMessage.message);
    }
    if (message.ephemeralMessage?.message) {
      return this.extractQuotedContext(message.ephemeralMessage.message);
    }
    if (message.viewOnceMessage?.message) {
      return this.extractQuotedContext(message.viewOnceMessage.message);
    }
    if (message.viewOnceMessageV2?.message) {
      return this.extractQuotedContext(message.viewOnceMessageV2.message);
    }

    const contextInfo =
      message.extendedTextMessage?.contextInfo ??
      message.imageMessage?.contextInfo ??
      message.videoMessage?.contextInfo ??
      message.audioMessage?.contextInfo ??
      message.documentMessage?.contextInfo;

    if (!contextInfo?.quotedMessage) {
      return null;
    }

    const stanzaId = contextInfo.stanzaId ?? null;
    const quotedText =
      this.extractMessageText(contextInfo.quotedMessage)?.trim() ?? null;
    const isThothMessage = Boolean(
      (stanzaId && this.sentMessageIds.has(stanzaId)) ||
        (quotedText && quotedText.startsWith('🤖 *Thoth:*'))
    );

    return {
      quotedText,
      stanzaId,
      isThothMessage,
    };
  }

  /**
   * Extracts text from standard, extended, captioned, ephemeral, viewOnce,
   * and `deviceSentMessage` (used by WhatsApp when sending messages from your own phone).
   */
  private extractMessageText(
    message: proto.IMessage | null | undefined
  ): string | null {
    if (!message) return null;

    if (typeof message.conversation === 'string' && message.conversation) {
      return message.conversation;
    }
    if (
      typeof message.extendedTextMessage?.text === 'string' &&
      message.extendedTextMessage.text
    ) {
      return message.extendedTextMessage.text;
    }
    if (
      typeof message.imageMessage?.caption === 'string' &&
      message.imageMessage.caption
    ) {
      return message.imageMessage.caption;
    }
    if (
      typeof message.videoMessage?.caption === 'string' &&
      message.videoMessage.caption
    ) {
      return message.videoMessage.caption;
    }
    if (
      typeof message.deviceSentMessage?.message === 'object' &&
      message.deviceSentMessage?.message
    ) {
      return this.extractMessageText(message.deviceSentMessage.message);
    }
    if (
      typeof message.ephemeralMessage?.message === 'object' &&
      message.ephemeralMessage?.message
    ) {
      return this.extractMessageText(message.ephemeralMessage.message);
    }
    if (
      typeof message.viewOnceMessage?.message === 'object' &&
      message.viewOnceMessage?.message
    ) {
      return this.extractMessageText(message.viewOnceMessage.message);
    }
    if (
      typeof message.viewOnceMessageV2?.message === 'object' &&
      message.viewOnceMessageV2?.message
    ) {
      return this.extractMessageText(message.viewOnceMessageV2.message);
    }
    if (
      typeof message.documentWithCaptionMessage?.message === 'object' &&
      message.documentWithCaptionMessage?.message
    ) {
      return this.extractMessageText(message.documentWithCaptionMessage.message);
    }

    return null;
  }

  /**
   * Extracts an incoming `audioMessage` (unwrapping `deviceSentMessage`, `ephemeralMessage`,
   * `viewOnceMessage`, and `viewOnceMessageV2`) so Baileys can download and transcribe voice notes.
   */
  private extractAudioMessage(
    message: proto.IMessage | null | undefined
  ): {
    audioMessage: proto.Message.IAudioMessage;
    unwrappedMessage: proto.IMessage;
  } | null {
    if (!message) return null;

    if (message.audioMessage) {
      return {
        audioMessage: message.audioMessage,
        unwrappedMessage: message,
      };
    }

    if (message.deviceSentMessage?.message) {
      return this.extractAudioMessage(message.deviceSentMessage.message);
    }
    if (message.ephemeralMessage?.message) {
      return this.extractAudioMessage(message.ephemeralMessage.message);
    }
    if (message.viewOnceMessage?.message) {
      return this.extractAudioMessage(message.viewOnceMessage.message);
    }
    if (message.viewOnceMessageV2?.message) {
      return this.extractAudioMessage(message.viewOnceMessageV2.message);
    }

    return null;
  }

  /**
   * Determines whether a `fromMe: true` message was sent to the user's own
   * "Message Yourself" chat (comparing both standard phone JID and Linked Device @lid JID).
   */
  private isSelfChat(remoteJid: string, remoteJidAlt?: string): boolean {
    const botUser = this.socket?.user;
    if (!botUser) return true;

    const extractBaseUser = (jid: string | undefined): string | null => {
      if (!jid) return null;
      return jid.toLowerCase().split('@')[0]?.split(':')[0] ?? null;
    };

    const botPhoneUser = extractBaseUser(botUser.id);
    const botLidUser = extractBaseUser((botUser as { lid?: string }).lid);

    // If WhatsApp delivers the self-chat using a @lid JID and sock.user.lid is not populated
    // by this version of Baileys, treat a fromMe @lid direct chat as the user's own self-chat.
    if (remoteJid.toLowerCase().endsWith('@lid') && !botLidUser) {
      return true;
    }

    const targetPrimary = extractBaseUser(remoteJid);
    const targetAlt = extractBaseUser(remoteJidAlt);

    const candidates = [targetPrimary, targetAlt].filter(Boolean) as string[];
    const ownIds = [botPhoneUser, botLidUser].filter(Boolean) as string[];

    if (ownIds.length === 0) return true;

    return candidates.some((c) => ownIds.includes(c));
  }

  private isAuthorizedJid(remoteJid: string, remoteJidAlt?: string): boolean {
    if (this.allowedJids.size === 0 && this.allowedPhones.size === 0) {
      return true;
    }

    const candidates = [remoteJid, remoteJidAlt].filter(Boolean) as string[];

    for (const candidate of candidates) {
      const normalizedJid = candidate.toLowerCase();
      if (this.allowedJids.has(normalizedJid)) {
        return true;
      }

      // Handle device-suffixed JIDs like 5491122334455:12@s.whatsapp.net
      const phoneDigits = normalizedJid
        .split('@')[0]
        ?.split(':')[0]
        ?.replace(/\D/g, '');

      if (phoneDigits && this.allowedPhones.has(phoneDigits)) {
        return true;
      }
    }

    return false;
  }

  private chunkText(text: string, maxLength: number): string[] {
    if (text.length <= maxLength) {
      return [text];
    }

    const chunks: string[] = [];
    let remaining = text;

    while (remaining.length > 0) {
      if (remaining.length <= maxLength) {
        chunks.push(remaining);
        break;
      }

      let splitIndex = remaining.lastIndexOf('\n', maxLength);
      if (splitIndex <= 0) {
        splitIndex = maxLength;
      }

      chunks.push(remaining.slice(0, splitIndex));
      remaining = remaining.slice(splitIndex).trimStart();
    }

    return chunks;
  }
}
