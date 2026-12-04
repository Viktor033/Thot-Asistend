# Thoth Agent (`thoth-agent`)

**Thoth** is a modular, 24/7 personal AI assistant and workflow orchestrator built with **Node.js 24+**, **TypeScript (ESM)**, and **SQLite** (using Node's built-in `node:sqlite` `DatabaseSync`—zero native C++ addon compilation required).

It receives messages from messaging channels (starting with **Telegram** via `grammY`, with a clean adapter interface ready for **WhatsApp**), uses **Google Gemini** (`@google/genai`) with multi-turn structured tool calling, manages persistent user memory, schedules one-off and recurring cron reminders (`croner`), and integrates with **Notion** (`@notionhq/client`).

---

## Architecture & Folder Structure

```text
thoth-agent/
├── src/
│   ├── config/
│   │   └── env.ts                  # Validated environment variables (using zod)
│   ├── core/
│   │   ├── orchestrator.ts         # Main agent loop: context loading, LLM call, tool execution loop
│   │   ├── prompts.ts              # System prompt and modular prompt builders
│   │   └── types.ts                # Normalized IncomingMessage, OutgoingMessage, ToolDefinition, AgentContext
│   ├── channels/
│   │   ├── channel.interface.ts    # Channel adapter contract (start, stop, sendMessage)
│   │   ├── telegram.channel.ts     # Telegram bot implementation (grammy) with user allowlist check
│   │   └── whatsapp.channel.ts     # WhatsApp Web implementation (@whiskeysockets/baileys) with QR & JID whitelist
│   ├── llm/
│   │   ├── llm.interface.ts        # Provider-agnostic LLM interface supporting tool calling
│   │   └── gemini.provider.ts      # Official @google/genai implementation with function calling
│   ├── tools/
│   │   ├── tool.registry.ts        # Central registry & dispatcher for agent tools
│   │   ├── memory.tool.ts          # Save, search, list, and delete persistent facts/preferences
│   │   ├── scheduler.tool.ts       # Create, list, and cancel one-off or recurring cron reminders
│   │   └── notion.tool.ts          # Create, query, and update tasks in Notion (@notionhq/client)
│   ├── storage/
│   │   └── database.ts             # SQLite setup (node:sqlite DatabaseSync) for sessions, memories, and scheduled_jobs
│   └── index.ts                    # Application bootstrap, graceful shutdown, and scheduler recovery
├── prompts/
│   └── system.md                   # Externalized base system prompt for easy iteration
├── .env.example
├── .gitignore
├── Dockerfile
├── docker-compose.yml
├── package.json
├── tsconfig.json
└── README.md
```

---

## Key Capabilities

1. **Decoupled Multi-Channel Architecture (Telegram & WhatsApp)**:
   - `ChannelAdapter` normalizes inbound and outbound messages across platforms, and SQLite sessions/memories are isolated with compact channel prefixes (`tg:<id>` vs `wa:<jid>`).
   - `TelegramChannel` (`grammY`) includes strict user ID allowlisting (`TELEGRAM_ALLOWED_USER_IDS`), typing indicators, automatic 4000-char chunking, Markdown fallback, and `/start`, `/id`, and `/clear` commands.
   - `WhatsAppChannel` (`@whiskeysockets/baileys`) persists session credentials in `./auth_whatsapp`, renders QR pairing codes in the terminal, auto-reconnects on disconnects, sends `composing` presence updates, enforces an optional `WHATSAPP_ALLOWED_JIDS` whitelist, and instructs Gemini to use WhatsApp-compatible formatting (`*bold*`, `_italic_`, `~strikethrough~`).
   - Both channels can be toggled independently via `ENABLE_TELEGRAM` and `ENABLE_WHATSAPP`.
2. **Provider-Agnostic Multi-Turn Tool Calling**:
   - `LLMProvider` abstracts function declarations and tool-call loops.
   - `GeminiProvider` uses the official `@google/genai` SDK (`gemini-2.5-flash` by default).
   - `AgentOrchestrator` executes a bounded multi-step tool loop (`MAX_TOOL_ITERATIONS`) and persists all user, assistant, and tool turns in SQLite.
3. **Persistent Memory (`memory.tool.ts`)**:
   - Tools: `save_memory`, `search_memories`, `list_memories`, `delete_memory`.
   - Active user memories are automatically injected into the system instruction (`<persistent_user_memory>`) on every turn.
4. **Crash-Resilient Reminder & Cron Scheduler (`scheduler.tool.ts`)**:
   - Tools: `schedule_reminder`, `list_scheduled_reminders`, `cancel_scheduled_reminder`.
   - Supports one-off ISO-8601 timestamps (`kind: "once"`) and 5-field cron expressions (`kind: "cron"`) with timezone support.
   - On startup, `SchedulerManager.recoverJobs()` restores all active jobs from SQLite and immediately dispatches any overdue one-off reminders.
5. **Resilient Notion Integration (`notion.tool.ts`)**:
   - Tools: `notion_create_task`, `notion_query_tasks`, `notion_update_task_status`.
   - Inspects your Notion database schema dynamically to support both `status` and `select` column types without configuration friction.

---

## Quick Start (Local Development)

### 1. Prerequisites
- **Node.js** `>= 24.0.0` (uses built-in `node:sqlite`)
- A **Google Gemini API Key** ([Google AI Studio](https://aistudio.google.com/))
- A **Telegram Bot Token** from [@BotFather](https://t.me/BotFather) and your numeric Telegram User ID (from [@userinfobot](https://t.me/userinfobot))
- *(Optional)* A **Notion Internal Integration Secret** and **Database ID** shared with your integration

### 2. Install Dependencies
```bash
npm install
```

### 3. Configure Environment Variables
```bash
cp .env.example .env
```
Edit `.env` and fill in your credentials:
- `GEMINI_API_KEY`
- `TELEGRAM_BOT_TOKEN`
- `TELEGRAM_ALLOWED_USER_IDS` (comma-separated numeric Telegram user IDs)
- `TIMEZONE` (e.g. `America/Argentina/Buenos_Aires`, `America/New_York`, `UTC`)
- *(Optional)* `NOTION_API_KEY` and `NOTION_TASKS_DATABASE_ID`

### 4. Run in Development Mode
```bash
npm run dev
```

### 5. Build & Run in Production
```bash
npm run build
npm start
```

---

## Running with Docker (24/7 Deployment)

```bash
# Build and start Thoth in the background
docker compose up -d --build

# Follow logs
docker compose logs -f thoth-agent
```

SQLite data is persisted on the host inside `./data/thoth.db`, and you can edit `./prompts/system.md` without rebuilding the image.

---

## Extending Thoth

### Adding a WhatsApp Channel Adapter
1. Create `src/channels/whatsapp.channel.ts` implementing `ChannelAdapter` from `src/channels/channel.interface.ts`.
2. Register `channels.set('whatsapp', whatsappChannel)` in `src/index.ts`.
3. All existing tools (Memory, Cron Scheduler, Notion) and the `AgentOrchestrator` will work across WhatsApp automatically.

### Adding a New Tool
1. Define a `ToolDefinition` object with a JSON schema `parameters` block and an `execute(args, context)` handler.
2. Register it in `src/index.ts` via `toolRegistry.register(myNewTool)`.
