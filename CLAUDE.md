# Professor-Y

A Telegram bot that proxies group messages to an LLM backend and replies with the generated response. Conversation history lives in Redis (or in-memory when Redis is unavailable). A Prisma database layer is wired up for persistent structured data. Current models: `UserProfile` (free-form Markdown notes and preferences per user — notes read/written via LLM tool calls, stealth mode flag managed via `/stealth` command), `Thread` (one row per conversation thread), `Message` (one row per user↔LLM exchange, with content, response, model, and optional attachment metadata).

## How it works

The bot activates in group chats whenever it is **@mentioned** — either in a reply or in a standalone message. In private chats, the bot responds to users with `permissionLevel >= 2` (or level 0 admins); commands (`/start`, `/me`, etc.) run for everyone. Both text and images are supported.

**Forwarded messages are always ignored** — if `msg.forward_origin` is set, the bot silently skips the message regardless of chat type or mention.

**`!noreply` suppresses the LLM** — if the user message contains `!noreply` anywhere, the message is dropped immediately before any processing. No reply is sent. Handled in `index.js`.

**`!info` appends metadata** — if the user message contains `!info` anywhere, the token is stripped before the LLM sees it and the bot appends a `<code>` block to the bottom of its reply with the current model, thread ID, and archive link. Handled in `index.js`.

**Group trigger — mention inside a reply:**

1. User replies to any message and includes `@botname` in the reply text
2. Bot receives: `> [original message]\n\n[reply text with @mention replaced by "Professor Y"]`
3. If the reply text is empty (just `@botname`), only the original message is sent as the prompt
4. If the replied-to message contains an image, it is included in the prompt
5. LLM response is formatted to Telegram HTML and sent as a reply

**Group trigger — direct mention (no reply):**

1. User sends a message (optionally with an attached image) that includes `@botname`
2. The whole message (with `@mention` replaced by "Professor Y") is sent as the prompt
3. LLM response is formatted to Telegram HTML and sent as a reply

**Conversation history** is per thread. Each new `@mention` starts a fresh thread with a random ID; replies to any message in the thread continue it regardless of who sends them. Multiple users can share a thread — each message is prefixed with `@username:` so the LLM can distinguish speakers.

## Project structure

```
index.js                      ← thin bootstrap: resolves deps from container, registers bot event handlers
src/
  container.js                ← DI container: registers all singletons (bot, store, db) and per-request factories (llm, thread, user); use container.get(name) to resolve
  bot.js                      ← EnhancedBot: accepts serviceContainerFactory in constructor; creates a service container per event and passes it as second arg to onMessage/onCommand/onCallback handlers; dispatches commands via onCommand registry, forwards the rest to onMessage handler; dispatchMessage/dispatchCallback never reject (see "Handler error safety")
  setup.js                    ← dev (polling) vs production (webhook) setup
  constants/
    commands.js               ← SLASH_COMMANDS, INLINE_COMMANDS, and BOT_COMMANDS (Telegram registration list)
  dto/
    IncomingMessage.js        ← pure DTO: parses raw Telegram msg synchronously, exposes rawContent/isValid/isCommand/inlineCommand() — no async, no DB
  services/
    ThreadService.js          ← per-request service (fresh instance per incoming event, see DI container): thread create/load/resolve/resolveOrCreate(incoming), appendPrompt, updateReply, lockKeyFor(incoming); thread.ephemeral drives storage branching (Redis for ephemeral, DB for regular)
    LLMService.js             ← instantiatable service: backend routing, chat orchestration
  llm/
    prompts/
      ROLE.md                 ← Professor Y persona and communication rules
      BOT.md                  ← Telegram-specific response guidelines (multi-user, formatting)
      TOOLS.md                ← Custom tool instructions — when and how to call each tool
    backends/
      openai.js               ← OpenAI backend
      claude.js               ← Anthropic Claude backend
      gemini.js               ← Google Gemini backend
      lumo.js                 ← Lumo (Proton) backend
    extensions/
      baki-memes.json         ← 490 Baki meme entries as flat `{ caption: url }` pairs used by the !baki inline action
      mygo-memes.json         ← 1,170 MyGO anime meme entries as flat `{ alt: url }` pairs used by the !mygo inline action
    toolLoop.js               ← runToolLoop(adapter, state, ctx): shared multi-round tool loop used by every backend (see "Tools and the tool loop")
    tools/
      index.js                ← tool registry (TOOLS), toolDefinitions(), executeTool() — the single source of client-side tools for all backends
      remind.js               ← schedule_reminder tool definition + executor (shared across backends)
      fetch-url.js            ← fetch_url tool: fetches a URL via Jina Reader and returns markdown content
      user-profile.js         ← get_user_profile / update_user_profile tools: read/write per-user Markdown notes in DB
      meme-lookup.js          ← shared factory `createMemeLookup(data, label)` used by baki-lookup.js and mygo-lookup.js
      baki-lookup.js          ← `!baki` lookup: wraps meme-lookup with baki-memes.json
      mygo-lookup.js          ← `!mygo` lookup: wraps meme-lookup with mygo-memes.json
  libs/
    formatReply.js            ← converts LLM markdown output to Telegram HTML
    attachments.js            ← getLastImage() and toImageBlock() for image support
    threadLock.js             ← withThreadLock(threadService, incoming, exchange): resolves/creates the thread and runs exchange(thread) under a per-thread AsyncLock (see "Conversation threads")
    escapeHtml.js             ← escapeHtml(str): escapes & < > " — use on every user/LLM-supplied string interpolated into a parse_mode HTML message or the archive page
    formatInfo.js             ← formatInfo(llm, thread, {format}): formats !info metadata block; format "html" (default) or "plain"
    exportHtml.js             ← renders thread history as self-contained HTML (used by GET /archive/:hash)
    redis.js                  ← shared Redis client (null when REDIS_PASSWORD unset)
    store.js                  ← thin wrapper around redis.js: null-guard + TTL, used by ThreadService
    db.js                     ← null-safe Prisma client singleton (null when DATABASE_URL unset)
    bot/
      guards/
        profile.js            ← profile(incoming, services): guards userId present + db available; returns an error string, "" (silent drop), or null (pass); used by command handlers
        pm-only.js            ← pmOnly(incoming): returns "" (silent drop) for group messages, null otherwise; used as a guard on all PM-only commands
    subscriber.js             ← Redis Pub/Sub subscriber → bot.sendMessage on notification (no-op when REDIS_PASSWORD unset)
prisma/
  schema.prisma               ← Production schema (PostgreSQL; empty — add models here)
  schema.dev.prisma           ← Development schema (SQLite; mirrors schema.prisma)
  migrations/                 ← auto-generated migration files (created when models are added)
scripts/
  start.sh                    ← container entrypoint: runs prod:db:setup then yarn start
  setup-db.js                 ← NODE_ENV-aware DB setup: SQLite for dev, PostgreSQL for prod
Dockerfile                    ← production image (node:22-alpine — Node 22+ required by openai v7 / @google/genai v3; port 80)
captain-definition            ← CapRover deployment config
.env.example                  ← all supported environment variables
```

## Environment variables

| Variable                  | Required    | Default | Description                                                                                                                                                     |
| ------------------------- | ----------- | ------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `TELEGRAM_BOT_TOKEN`      | Yes         | —       | Bot token from BotFather                                                                                                                                        |
| `TELEGRAM_BOT_USERNAME`   | Yes         | —       | Bot username without `@`                                                                                                                                        |
| `OPENAI_API_KEY`          | Optional    | —       | OpenAI API key; enables OpenAI models in `/model`                                                                                                               |
| `ANTHROPIC_API_KEY`       | Optional    | —       | Anthropic API key; enables Claude models in `/model`                                                                                                            |
| `GEMINI_API_KEY`          | Optional    | —       | Google Gemini API key; enables Gemini models in `/model`                                                                                                        |
| `LUMO_API_KEY`            | Optional    | —       | Lumo API key; enables Lumo models in `/model`                                                                                                                   |
| `GOOGLE_MAPS_API_KEY`     | Optional    | —       | Google Maps API key; required for `search_map` tool (Places API + Geocoding API)                                                                                |
| `GITHUB_TOKEN`            | Optional    | —       | GitHub Personal Access Token (read scope); required for GitHub MCP code search tools on the Claude backend                                                      |
| `LLM_SYSTEM_PROMPT`       | No          | —       | Extra instructions appended after the built-in Professor Y system prompt                                                                                        |
| `EXTERNAL_URL`            | Production  | —       | Public URL for webhook registration                                                                                                                             |
| `TELEGRAM_WEBHOOK_SECRET` | Recommended | —       | Secret token registered with Telegram (`openssl rand -hex 32`); verified via `X-Telegram-Bot-Api-Secret-Token` header to reject forged webhook requests         |
| `DATABASE_URL`            | No          | —       | Prisma database URL. SQLite: `file:./prisma/dev.db`. PostgreSQL: `postgresql://user:pass@host:5432/db`. When unset, `getDb()` returns `null` and no DB is used. |
| `NODE_ENV`                | No          | —       | Set to `production` to enable webhook mode                                                                                                                      |
| `PORT`                    | No          | `80`    | Express server port (production only)                                                                                                                           |

## Running locally

```sh
cp .env.example .env   # fill in your tokens
yarn install
yarn prisma generate   # generate Prisma client (re-run after any schema change)
yarn dev               # polling mode, NODE_ENV=development
```

## Database (Prisma)

The project uses **Prisma 6** as its ORM. Two schema files handle the dev/prod split:

| File                       | Provider   | Used by               |
| -------------------------- | ---------- | --------------------- |
| `prisma/schema.prisma`     | PostgreSQL | production (CapRover) |
| `prisma/schema.dev.prisma` | SQLite     | local development     |

Add models to both schema files when needed, then run the appropriate migrate/push command.

**Local dev (SQLite)** — zero setup required:

```sh
DATABASE_URL=file:./prisma/dev.db   # in .env
yarn dev:db:setup                   # generates client + pushes schema
# or to create a named migration:
yarn dev:db:generate && yarn db:migrate --name <migration-name>
```

**Production (PostgreSQL on CapRover)**:

1. Provision a PostgreSQL app in CapRover and get the connection string
2. Set `DATABASE_URL=postgresql://user:pass@host:5432/dbname` as a CapRover env var
3. `scripts/start.sh` runs `yarn prod:db:setup` (generate + migrate/push) before starting the app

DB scripts (`dev:db:setup`, `dev:db:generate`, `dev:db:push`, `dev:db:studio`, `prod:db:setup`, `db:generate`, `db:migrate`, `db:migrate:prod`, `db:studio`) and `clear-commands` are defined in `package.json`.

**`src/libs/db.js`** exports `getDb()` — returns a `PrismaClient` instance when `DATABASE_URL` is set, otherwise `null`. Always null-check before use.

## Deployment (CapRover)

The project uses a `captain-definition` file pointing to `./Dockerfile`. Pass all environment variables as CapRover app environment variables. `EXTERNAL_URL` must be set to the public HTTPS URL of the app so the webhook is registered on startup.

Production mode (`NODE_ENV=production`) disables polling and starts an Express server on port 80 that receives Telegram updates via `POST /webhook`.

## Conversation archive

The `!info` inline action generates a shareable archive link embedded in the bot's reply.

- **Trigger**: include `!info` anywhere in a message that the bot will process (group: `@bot !info ...` or in a thread reply; PM: `!info ...`)
- **Output**: bot appends a `<code>` block to the bottom of its reply with model name, thread ID, and archive URL
- **URL format**: `EXTERNAL_URL/archive/{threadId}` — the thread ID is itself a 128-bit cryptographically random hex string; security model is "secret link" (the ID is the only credential — no login required)
- **Rendering**: `GET /archive/:hash` resolves `req.services.get("thread").load(hash)` (injected via Express middleware), renders `exportHtml` server-side on every request (always reflects current thread state)
- **Expiry**: thread history is now persistent in the DB; Redis TTL only affects in-memory history recency, not archive availability
- **Dev mode**: the Express server does not call `app.listen` in development (polling) mode, so archive links are only accessible in production. The `!info` token still generates a valid URL, but it will not resolve locally

## Telegram setup notes

- **Group Privacy Mode must be disabled** via BotFather (`/setprivacy → Disable`) for the bot to receive `@mention` messages in groups
- The bot responds to text messages, image messages (compressed photos and uncompressed image documents), and stickers

## Handler error safety

Telegram events are delivered via EventEmitter, which ignores the promises returned by async listeners — an error escaping a handler would be an unhandled rejection, which terminates the Node process. To prevent one bad message from taking the bot down:

- `EnhancedBot.dispatchMessage(msg)` / `dispatchCallback(query)` (`src/bot.js`) wrap the whole dispatch — `llm.init()`, guards, command handlers, the message handler, the callback handler — in try/catch and never reject. Failed **commands** get a generic "Sorry, something went wrong" reply; failed plain messages send nothing (the `onMessage` handler has its own catch, and noise in groups is unwanted); failed callbacks get an error toast via `answerCallbackQuery`. Sending the error notice is itself best-effort.
- `index.js` registers a last-resort `process.on('unhandledRejection')` logger.
- All these logs print `err.stack`/`err.message` only — never the full error object, since node-telegram-bot-api errors carry the request URL containing the bot token.
- **HTML escaping:** any user- or LLM-supplied string (usernames, `first_name`, profile notes, a callback's `message.text`) interpolated into a `parse_mode: 'HTML'` message must go through `escapeHtml` (`src/libs/escapeHtml.js`). Unescaped `<` makes Telegram reject the whole message.

## Telegram command list

Bot commands are registered with Telegram automatically on startup via `setMyCommands`. The list is sourced from `BOT_COMMANDS` in `src/constants/commands.js`. All commands are PM only — registered under `{ type: "all_private_chats" }` scope.

Registration is **non-fatal**: a `setMyCommands` failure (e.g. `429` rate limit during a restart loop) is logged as a one-line warning and startup continues. Any other startup error is caught by `main().catch(...)`, which logs a one-line message and exits with code 1. Startup errors always log `err.message` only — never the full error object, because node-telegram-bot-api errors embed the request URL, which contains the bot token.

To clear all registered commands manually (e.g. after removing a command from code):

```sh
TELEGRAM_BOT_TOKEN=<token> yarn clear-commands
# or with .env configured:
yarn clear-commands
```

- **Script**: `scripts/clear-commands.js` — calls `deleteMyCommands` across all scopes (default, private chats, group chats, admins), prints before/after state
- Adding a new command: add the key to `SLASH_COMMANDS` in `src/constants/commands.js`, add a `{ command, description }` entry to `BOT_COMMANDS`, and register a `bot.onCommand(SLASH_COMMANDS.X, ...)` handler in `index.js`

## Tools and the tool loop

Client-side tools (the ones the bot executes itself) live in **one registry**, `src/llm/tools/index.js`, and run through **one shared loop**, `src/llm/toolLoop.js`. Every backend offers exactly the registry's tools, so tool support can't drift between providers.

- **Registry entry**: `{ definition: { name, description, parameters }, enabled?: () => boolean, execute: async (args, ctx) => string }`; `ctx = { chatId, userId, username }`. `toolDefinitions()` returns the enabled definitions for a backend to convert.
- **`executeTool(call, ctx)` never throws**: unknown/disabled tools, unparseable JSON arguments, and exceptions thrown by a tool come back as `{ content: "Error: …", isError: true }` so the model can recover in its reply instead of the whole chat failing. Backends map `isError` to their provider's error flag where one exists (Claude `is_error`, Gemini `response.error`).
- **`runToolLoop(adapter, state, ctx)`** calls the model until it answers without requesting tools, executing the requested tools between turns (calls within one turn run in parallel). This is what makes multi-step flows in `TOOLS.md` work (e.g. `get_user_profile` → `recommend_meal`). After `DEFAULT_MAX_TOOL_ROUNDS` (8) rounds, further calls get a "limit reached, answer now" error result; a model that still won't stop makes the loop throw rather than spin.
- **Provider-hosted tools** — Claude/OpenAI web search and the GitHub MCP server — are executed by the provider, so they stay in each backend's `buildTools()` and never reach the loop.

**Adding a tool:** create `src/llm/tools/<name>.js` exporting a `definition` and an `execute`, add one entry to `TOOLS` in `src/llm/tools/index.js`, and document when to call it in `src/llm/prompts/TOOLS.md`. No backend changes.

## Claude backend notes

`src/llm/backends/claude.js` uses `@anthropic-ai/sdk` v1+, which sends API version `2026-10-21` and the key as `Authorization: Bearer`. Things to keep in mind when editing it:

- **No sampling parameters**: `temperature`/`top_p`/`top_k` return 400 on API version `2026-10-21` (and on Claude 4.7+/Haiku 5.5 models). Don't add them.
- **Adaptive thinking is on by default** on current models (Haiku 5.5 default effort `medium`), and it counts toward `max_tokens`. That is why `max_tokens` is 16000. Responses can start with `thinking` blocks, so always read text by block `type` (`textOf()`), never `content[0]`.
- **History must stay append-only**: thinking blocks are only valid while everything before them is unchanged. Tool results, `pause_turn` continuations and the Cyrillic language retry all push the assistant's full `response.content` back unchanged. Never strip or edit blocks.
- **No assistant prefill**: Haiku 5.5 rejects a final assistant turn. `messages` must end with a user turn.
- **Refusals**: `stop_reason: "refusal"` (HTTP 200) is checked before content is read. The bot replies with a short fixed apology and skips the language retry. There is no server-side fallback for Haiku 5.5.

## Adding a new LLM backend

1. Create `src/llm/backends/<name>.js` — a class with `async complete(messages, ctx)` that accepts an OpenAI-style messages array (`[{ role, content }]`) and returns a string
   - `content` may be a plain string (text-only) or an array of blocks (multimodal). Image blocks use the neutral format `{ type: "image", mediaType, data }` — implement a `normalizeMessages()` method to translate these to your backend's format before the API call
   - If the backend uses a different system prompt format (like Anthropic), extract the `role: 'system'` entry from the array and handle it internally
   - **Tools**: don't dispatch tools yourself. Implement `buildTools()` (convert `toolDefinitions()` to the provider's format, plus any provider-hosted tools) and a `toolLoopAdapter()` returning `{ send(state), appendToolResults(state, turn, results) }` (+ `continuePaused` if the provider can pause a turn), then `return runToolLoop(adapter, state, ctx)`. `send` returns `{ text, toolCalls: [{ id, name, args }], paused? }`; `args` may be an object or a JSON string. See the existing backends and `test/llm/backends/toolLoop.test.js`
2. Register the backend in `src/services/LLMService.js`:
   ```js
   const BACKENDS = {
     openai: () => require("./backends/openai"),
     claude: () => require("./backends/claude"),
     yourbackend: () => require("./backends/yourbackend"), // add here
   };
   ```
3. Add the relevant env vars to `.env.example` and `Dockerfile`

## Conversation threads

Each bot interaction in a group starts a **new thread** with its own isolated conversation history. Replies to any message in the thread (bot or user) continue the same thread without requiring another `@mention`.

Thread management lives in `src/services/ThreadService.js`. `ThreadService` is instantiated fresh per incoming event via the DI container (see `src/services/index.js`); `resolveOrCreate(incoming)` is called per message to set `this.current`:

Key API: `resolveOrCreate(incoming)` creates or continues a thread; `appendPrompt(prompt)` appends user message (ephemeral → Redis, regular → DB `Message` row); `updateReply(replyMessageId, { replyModel })` finalises the exchange; `resolve(replyToId, chatId)` looks up thread by message ID scoped to the chat (DB first, Redis fallback); `load(threadId)` loads history for the archive route (ephemeral threads return empty → 404); `lockKeyFor(incoming)` does a cheap thread-id lookup (no full history load, scoped by `incoming.chatId`) for use as a mutex key, returning `null` when the message will start a brand-new thread.

- `thread.ephemeral` — set at creation (`stealth && isPrivate`); drives all storage branching; immutable mid-conversation
- Speaker prefix: `@handle: ` (with username) or `FirstName (id:XXXXXXXX): ` (without) — numeric ID usable with `get_user_profile`
- Redis TTL: 7-day rolling on all keys; regular threads resolve via DB indefinitely
- **Message IDs are per-chat**: Telegram `message_id` is only unique within a chat, so every lookup is scoped by `chatId` — DB queries filter on `thread.chatId`, Redis keys are `msg:{chatId}:{messageId}`. Never look up a message by ID alone.

**Concurrent replies into the same thread are serialized.** Each `ThreadService` instance is per-event, so nothing prevents two overlapping Telegram updates (e.g. two people replying into the same thread before the first reply has been answered) from calling `resolveOrCreate`/`appendPrompt`/`updateReply` concurrently — one request could load history while another's message is still unanswered (DB), or two `updateReply` calls could race and clobber each other's full-history overwrite (Redis/ephemeral). To prevent this, `index.js` runs the whole `resolveOrCreate → appendPrompt → llm.chat → sendMessage → updateReply` exchange through `withThreadLock(threadService, message, exchange)` (`src/libs/threadLock.js`), which holds a process-wide `AsyncLock` (`async-lock` package) keyed by thread id:

- **Existing thread** (`lockKeyFor` finds one): the lock is acquired *before* `resolveOrCreate`, so history is loaded only after any in-flight exchange has fully persisted.
- **New thread**: `resolveOrCreate` creates it, then the lock is acquired on the fresh id *before* the exchange runs. This matters because `appendPrompt` maps the user's message to the thread before the LLM call — a reply to that first message arriving mid-exchange finds the thread and must wait. Nothing can find the thread before the lock is taken, since the only message→thread mapping is written inside the exchange.

This guarantees a second reply into a thread always sees the previous exchange's fully-persisted result, at the cost of processing overlapping replies to one thread sequentially rather than in parallel. Different threads still run concurrently.

The lock is in-process only — correct for the current single-instance deployment, but would need to be swapped for a distributed lock (e.g. Redis `SET NX PX`) if the bot is ever scaled to multiple replicas.

## System prompt files

The default system prompt is assembled in `src/services/LLMService.js` by loading an ordered list of `.md` files from `src/llm/prompts/`:

| File       | Purpose                                                                          |
| ---------- | -------------------------------------------------------------------------------- |
| `ROLE.md`          | Professor Y persona — identity, tone, language rules, immutable constraints      |
| `BOT.md`           | Telegram-specific guidelines — response length, formatting, multi-user awareness |
| `TOOLS.md`         | Custom tool instructions — when and how to call each tool (always loaded)        |
| `GROUP_CONCISE.md` | Group-only super-concise reply rule — appended to the system prompt **only when `incoming.isGroup`** is true (see "Group concise mode") |

**Adding a new prompt file:** create the `.md` file in `src/llm/prompts/` and add `loadPrompt("YOURFILE.md")` to the `DEFAULT_SYSTEM_PROMPT` array in `src/services/LLMService.js`. Order matters — earlier files take higher precedence.

**Placeholder substitution:** use `%BOT_NAME%` anywhere in a prompt file; it will be replaced at load time with `TELEGRAM_BOT_USERNAME` from the environment.

## Group concise mode

In **group chats**, the bot replies in a super-concise style to avoid spamming the shared channel — by default a single sentence (hard cap ~2–3 short lines), no preamble, no restating the question.

- **Implementation**: `GROUP_CONCISE.md` is loaded once at module load in `src/services/LLMService.js` (kept separate from `DEFAULT_SYSTEM_PROMPT`) and appended to the system prompt inside `chat()` **only when `incoming.isGroup` is true**. Private chats are unaffected.
- **Precedence**: inserted after `DEFAULT_SYSTEM_PROMPT` but before `LLM_SYSTEM_PROMPT`, so an operator's `LLM_SYSTEM_PROMPT` can still override it.
- **Elaborate exception**: the rule instructs the LLM to drop the length limit when the user explicitly asks to elaborate / explain in detail / wants the long version. Detection is left to the LLM (no keyword parsing), so it works across phrasings and languages.

## Git conventions

- Use **conventional commits** for all commit messages (e.g. `feat:`, `fix:`, `chore:`, `docs:`)
- **Never commit unless explicitly asked** — always wait for the user to say so before running `git commit`
- **Always update CLAUDE.md** after any code change — reflect the intent, behaviour, and any new conventions introduced

## Actions

**Actions** are the mechanisms by which users control bot behaviour outside of normal LLM conversation. There are four types:

| Type               | Trigger           | Scope      | Description                                                                                                                                                                                                                                     |
| ------------------ | ----------------- | ---------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| **Command action** | `/command` prefix | Group & PM | Standard Telegram bot commands detected via `msg.entities` in `IncomingMessage._parseCommand()`; dispatched by `EnhancedBot` before thread/mention routing. In groups, `/command@botname` form is required to avoid collisions with other bots. |
| **Inline action**  | `!` prefix        | Group & PM | Tokens embedded anywhere in a message that trigger specific behaviour. Detected and processed in `index.js`.                                                                                                                                    |
| **Menu action**    | Reply keyboard    | PM only    | Interactions driven by Telegram reply keyboards (the keyboard that replaces the text input). Must never be shown or accepted in group chats.                                                                                                    |
| **Choice action**  | Inline keyboard   | PM only    | Interactions driven by Telegram inline keyboards (buttons attached to a message, handled via `callback_query`). Must never be shown or accepted in group chats.                                                                                 |

**Command actions (all PM only):**

| Command              | Description                                                                             |
| -------------------- | --------------------------------------------------------------------------------------- |
| `/start`             | Creates the user's profile row in DB — the only way a profile can be created            |
| `/model`             | Shows current AI model; admin can switch provider and model via inline keyboard         |
| `/me`                | Fetches and displays the user's saved profile notes directly from DB; no LLM involved   |
| `/forget`            | Clears the user's profile notes field (keeps the DB row); no LLM involved               |
| `/stealth [on\|off]` | Toggle stealth mode — when on, messages are not stored to DB; requires profile to exist |

**Inline actions:**

| Token              | Effect                                                                                           |
| ------------------ | ------------------------------------------------------------------------------------------------ |
| `!noreply`         | Suppresses the LLM — no reply is sent                                                            |
| `!info`            | Appends model name, thread ID, and archive link to the bottom of the bot's reply                 |
| `!baki <desc>`     | Finds the best matching Baki meme panel for the description and sends it as a photo; no LLM chat |
| `!mygo <desc>`     | Finds the best matching MyGO anime meme panel for the description and sends it as a photo; no LLM chat |

**Menu actions:** none currently.

**Choice actions:**

| `callback_data`        | Flow                  | Effect                                                                       |
| ---------------------- | --------------------- | ---------------------------------------------------------------------------- |
| `up_e:{userId}`        | `/start` notification | Promote user to level 2; any level-0 admin can act; edits message to confirm |
| `up_i:{userId}`        | `/start` notification | Ignore — user stays at level 1; edits message to confirm                     |
| `mp:{backend}`         | `/model`              | Show model list for the chosen provider                                      |
| `ms:{backend}:{index}` | `/model`              | Select model by index in the cached list                                     |
| `mb`                   | `/model`              | Back to provider list                                                        |

`up_e:`/`up_i:` are handled before the model-switching guard — the callback handler loads the actor via `userService.loadFrom({ userId })` and checks `current.isAdmin` (`permissionLevel === 0`). The `/model` callbacks use the same check.

Command handlers and the callback handler live in `index.js`, registered via `bot.onCommand(SLASH_COMMANDS.X, async (incoming, services) => {...})` and `bot.onCallback(...)`. Guard return values: `null` = pass, `""` = silent drop, non-empty string = send as error reply and stop.

## Keyword filters

Keyword filters are a separate concept from actions. They are hardcoded string patterns checked before any action handling — if a message matches, the pipeline stops immediately with no reply and no handler runs.

| Keyword  | Effect                                               |
| -------- | ---------------------------------------------------- |
| `白爛+1` | Message silently dropped; pipeline stops immediately |

## Dynamic model switching

The active backend and model are selected at runtime via `/model` — no env vars needed. The selection is persisted to Redis with no expiry (`store.set(..., null)`) so it survives restarts.

- **Default (first boot / no Redis):** `claude / claude-haiku-5-5` (hardcoded in `src/services/LLMService.js`)
- **`llm.init()`** — called per-request at the start of each handler (and once on startup in `main()` as a warm-up); loads the stored `setting:active_model` key and calls `_initBackend(backend, model)` on the instance; falls back silently to default if the key is missing or the stored backend has no API key
- **`llm.listModels()`** — instantiates each backend whose API key is set, calls `listModels()` on it, and caches results in `LLMService.modelListCache` (static — shared across all instances); OpenAI returns the 6 most recent `gpt-*` chat models (excluding audio/realtime/transcribe/tts/image/search/embedding variants and any model with a `shutdown_date`, sorted by `created`); Gemini returns models whose `supportedActions` include `generateContent`, excluding embedding/image/tts/live/transcribe variants; Claude returns all `claude-*` models; Lumo returns a hardcoded list. Read the cache via `llm.availableBackends()`, `llm.models(backendName)`, `llm.modelAt(backendName, index)`
- **`llm.setActiveModel(backend, model)`** — calls `_initBackend()` then persists to Redis
- **Callback flow** — `callback_data` prefixes: `mp:{backend}` (show provider's models), `ms:{backend}:{index}` (select model by cache index), `mb` (back to provider list); index avoids the Telegram 64-byte callback data limit on long model names
- **Admin guard** — `permissionLevel === 0` in the DB; checked via `userService.current.isAdmin` after `userService.loadFrom(incoming)` for both `/model` and callback queries

## Web search

All backends have web search enabled by default — no extra configuration needed.

| Backend | Mechanism                                                                                                                                          |
| ------- | -------------------------------------------------------------------------------------------------------------------------------------------------- |
| Claude  | `web_search_20260318` (dynamic filtering) on Claude 4.6+; models before 4.6 picked via `/model` (3.x, 4.0–4.5) automatically get the basic `web_search_20250305`. Executed server-side by Anthropic |
| OpenAI  | `web_search` tool (replaced the legacy `web_search_preview`) via the Responses API; executed server-side by OpenAI |
| Gemini  | `googleSearch` + `urlContext` hosted tools alongside our function declarations — a **Preview** feature on Gemini 3 models, requiring `toolConfig.includeServerSideToolInvocations: true`. On by default; set `GEMINI_BUILTIN_TOOLS=off` to fall back to our tools only (`fetch_url` for links) |
| Lumo    | No web search — not available via the Lumo API                                                                                                     |

## URL fetching

All backends have the `fetch_url` tool enabled. When the user shares a URL and asks about its contents, the LLM calls this tool to retrieve the page as readable markdown.

- **Implementation**: `src/llm/tools/fetch-url.js` — calls `https://r.jina.ai/{url}` (Jina Reader API), no API key required
- **Output**: clean markdown, truncated to 15,000 characters with `[Content truncated]` if the page is longer
- **Error handling**: network/HTTP errors are returned as a string to the LLM so it can respond gracefully

## Map search

The bot can search for places and POIs via Google Maps using the `search_map` tool.

- **Implementation**: `src/llm/tools/search-map.js` — uses Google Maps Places Text Search API (for `query`) and Geocoding API (for `lat`+`lon` reverse geocoding)
- **Modes**: text search (`query`), geocoding (`query` with an address), reverse geocoding (`lat`+`lon`)
- **Output**: name, address, coordinates, Google Maps link (`place_id` URL), categories (types), rating, price level, open-now status
- **Limit**: configurable via `limit` parameter (1–20); LLM defaults to 5 per `TOOLS.md` guidance
- **Requires**: `GOOGLE_MAPS_API_KEY` env var — needs **Places API** and **Geocoding API** enabled in Google Cloud Console; returns an error string to the LLM if the key is unset

## Meal recommendation

The bot recommends restaurants for breakfast, lunch, or dinner based on the user's location and chosen cuisine genre.

- **Trigger**: Any message expressing meal intent — "what should I eat", "meal recommendation", "I'm hungry", "suggest a restaurant", "recommend me lunch/dinner/breakfast"
- **Meal type detection**: Inferred from current time (breakfast 05:00–10:30, lunch 10:30–17:00, dinner 17:00–05:00); user can always override explicitly
- **Location resolution**: Read from user profile first via `get_user_profile`; if absent, ask the user before proceeding; after the first recommendation, offer to save the location to the profile
- **Genre selection**: LLM suggests 3–4 options based on meal type — breakfast: café, bakery/pastry, brunch, congee, dim sum; lunch: ramen, rice bowl, sushi, Thai, Vietnamese, sandwiches, Indian; dinner: izakaya, Korean BBQ, seafood, Italian, hotpot, steakhouse, tapas — user can also specify their own
- **Implementation**: `src/llm/tools/recommend-meal.js` — calls Google Places Text Search with `limit: 20`, applies Fisher-Yates shuffle in-place, returns the top 3 results formatted with `formatPlaceResult` (re-exported from `search-map.js`)
- **Requires**: `GOOGLE_MAPS_API_KEY` env var (same key as `search_map`); returns an error string to the LLM if unset
- **Tool guidance**: `src/llm/prompts/TOOLS.md` contains full LLM orchestration instructions including the genre pool tables and post-recommendation flow

## MyGO meme lookup (`!mygo`)

Users can retrieve a MyGO anime meme panel by description using the `!mygo <description>` inline action.

- **Trigger**: `!mygo <description>` anywhere in a message (group or PM); works alongside `@mention` in groups
- **Flow**: short-circuits the main LLM pipeline — no thread creation, no chat history; handled in `index.js` before user/thread loading
- **Matching**: `findBestMatch(description, backend)` in `src/llm/tools/mygo-lookup.js` passes all 1,170 captions as a numbered list to the active LLM backend and asks for the best index (returns `0` if nothing fits); parses the integer response and returns `{ caption, url }`
- **Output**: `bot.sendPhoto()` with the image URL — no text in the reply
- **Error cases**: no description → asks user to add one; no match → tells user to try a different description; backend error → generic retry message
- **Data source**: `src/llm/extensions/mygo-memes.json` — 1,170 entries scraped from mygo.miyago9267.com API, stored as flat `{ alt: url }` pairs (sections, episode, tags, popularity dropped)
- **Regeneration**: run `node scripts/scrape-mygo-memes.js` to re-scrape and refresh the JSON; re-flatten via `Object.fromEntries` if needed

## Baki meme lookup (`!baki`)

Users can retrieve a Baki manga meme panel by description using the `!baki <description>` inline action.

- **Trigger**: `!baki <description>` anywhere in a message (group or PM); works alongside `@mention` in groups
- **Flow**: short-circuits the main LLM pipeline — no thread creation, no chat history; handled in `index.js` before user/thread loading
- **Matching**: `findBestMatch(description, backend)` in `src/llm/tools/baki-lookup.js` passes all 490 captions as a numbered list to the active LLM backend and asks for the best index (returns `0` if nothing fits); parses the integer response and returns `{ caption, url }`
- **Output**: `bot.sendPhoto()` with the imgur URL — no text in the reply
- **Error cases**: no description → asks user to add one; no match → tells user to try a different description; backend error → generic retry message
- **Data source**: `src/llm/extensions/baki-memes.json` — 490 entries scraped from PTT C_Chat, stored as flat `{ caption: url }` pairs (section grouping dropped; duplicates deduped)
- **Shared factory**: both `baki-lookup.js` and `mygo-lookup.js` are thin wrappers over `src/llm/tools/meme-lookup.js` — `createMemeLookup(data, label)` builds the prompt and `findBestMatch` once at `require()` time; adding a new meme source requires only a new JSON file and a 3-line wrapper

## GitHub source code lookup and write access

The Claude and OpenAI backends can read source files, search code, and create branches/files/PRs in this repository via the GitHub MCP server.

- **Trigger**: Any question about the bot's implementation, architecture, a specific feature, or where code is located; also any request to create a branch, commit a file, or open a PR
- **Tools exposed**:
  - `get_file_contents` — read a file at a given path/branch
  - `search_code` — GitHub code search syntax
  - `create_branch` — create a new branch
  - `create_or_update_file` — commit a file to a branch
  - `create_pull_request` — open a PR
- **Flow**: Claude always starts by reading `CLAUDE.md` from the repo to locate the relevant files, then reads the specific source files for precise implementation details
- **Mechanism**: Both Claude and OpenAI execute MCP tools server-side — no custom dispatch needed in the tool loop
  - **Claude**: `client.beta.messages.create()` with `betas: ["mcp-client-2025-11-20"]`; toolset configured via `mcp_servers` + `mcp_toolset` entry in `tools` (both halves are required). All three are only sent when `GITHUB_TOKEN` is set
  - **OpenAI**: `client.responses.create()` with `{ type: "mcp", server_label, server_url, headers, allowed_tools, require_approval: "never" }` entry in `tools` — **read-only** (`get_file_contents`, `search_code`) until the write tools can be limited to admins. `require_approval: "never"` is essential: OpenAI otherwise asks for approval before every MCP call, which the bot can't answer, so the tools never run. Only sent when `GITHUB_TOKEN` is set
- **MCP server**: `https://api.githubcopilot.com/mcp/` (GitHub's hosted Copilot MCP endpoint); allowlisted to the five tools above
- **Requires**: `GITHUB_TOKEN` env var — a GitHub Personal Access Token (classic, `repo` scope) belonging to a bot account with Write collaborator access to the repo
- **Supported backends**: Claude (all five tools) and OpenAI (read-only tools). Gemini and Lumo have no MCP integration.
- **Tool guidance**: `src/llm/prompts/TOOLS.md` instructs the LLM when and how to call the GitHub tools

## User profiles

Each Telegram user can have a persistent Markdown profile stored in the `user_profiles` database table. The LLM reads and writes it autonomously via two tools.

- **`get_user_profile`** — retrieves profile notes for a user; omit `username` for the current user (looked up by `id`), or pass a Telegram username to look up another user (e.g. when someone asks about `@alice`); returns `"No profile found for @username."` if none exists
- **`update_user_profile`** — updates the current user's Markdown notes; no `username` parameter (cross-user writes removed); returns a "run /start first" message if no profile exists
- **Implementation**: `src/llm/tools/user-profile.js` — uses `getDb()` from `src/libs/db.js`; both tools are silently omitted when `DATABASE_URL` is unset
- **Keyed by**: Telegram `userId` stored as `id String @id` — the primary key, stable across username changes; `username` is stored as a nullable side-channel field set at `/start` time and used for cross-user read lookups only
- **Profile creation**: exclusively via `/start` command — no lazy upserts anywhere; all write operations that require a profile return a "run /start first" message if none exists
- **Permission levels**: `permissionLevel Int @default(1)` — 0 = admin (manual DB seed), 1 = new user (no PM chat access), 2 = promoted user (full PM access); admins are notified on `/start` and can promote via inline keyboard
- **Format**: free-form Markdown bullet points (e.g. `- Language: English`, `- Interests: climbing`)
- **Context flow**: `IncomingMessage` exposes `chatId`, `userId`, `username` — passed directly as the `incoming` argument to `llm.chat(thread, incoming)` → `backend.complete(messages, { chatId, userId, username })` → tool `execute()`
- **Tool guidance**: `src/llm/prompts/TOOLS.md` instructs the LLM when to call each operation

## Stealth mode

Users can opt out of DB message storage on a per-user basis via `/stealth [on|off]`. Requires a profile to exist (run `/start` first); returns an error if none is found. The `stealthMode` flag is stored as a column on the `user_profiles` table; the `/stealth` command handler in `index.js` writes it directly via `services.get("db")`.

When a PM thread is created, `resolveOrCreate()` reads `user.stealth` and sets `thread.ephemeral = true` if stealth is on. The `Thread` row is always written to DB (with `ephemeral = true`), but no `Message` rows are ever created for ephemeral threads — history lives in Redis only. The stealth toggle takes effect on the next new thread: continuing an existing thread always honours the `ephemeral` flag that was set at creation time, so mid-conversation toggles do not affect the current thread. Ephemeral threads are not accessible via the archive route by design.

## Image support

Images are plumbed from Telegram through to the LLM via a neutral internal format, then translated per-backend before the API call.

**Trigger conditions (groups):** photo or sticker attached to an `@mention` message, or a reply (with or without `@mention`) to a message that contains a photo or sticker. In private chats, any message with a photo or sticker is handled.

**Pipeline:**

1. `getLastImage(msg)` (`src/libs/attachments.js`) — extracts the largest photo size, image document, or sticker thumbnail from a Telegram message
2. `targetAttachment = msgAttachment || replyAttachment` — current message photo takes priority over the replied-to message photo
3. `toImageBlock(file)` (`src/libs/attachments.js`) — calls the Telegram API directly (no SDK) to resolve `file_id` → `file_path`, downloads the file, base64-encodes it, and returns a neutral block: `{ type: "image", fileId, mediaType, data }`; reads `TELEGRAM_BOT_TOKEN` from env
4. `userMessage` is built as a content array: `[{ type: "text", text }, imageBlock]`
5. Each backend's `normalizeMessages()` translates the neutral block to its API format before the call

**Neutral image block format** (stored in thread history):

```js
{ type: "image", fileId: "<telegram_file_id>", mediaType: "image/jpeg", data: "<base64>" }
```

**Image persistence in thread history:** because base64 payloads are large, images are never stored verbatim in Redis or DB:
- **Redis (ephemeral threads)**: `Thread.serialize()` replaces each image block with a compact `{ type: "image_ref", fileId, mediaType }`. On load, `ThreadService.resolve()` re-fetches each image via `toImageBlock({ file_id })` and restores the full block. Telegram `file_id`s are permanent, but the fetch itself can still fail (network, Telegram outage); a failed re-fetch degrades that block to `{ type: "text", text: "[image]" }` instead of failing the whole history load.
- **DB (regular threads)**: `attachmentFileId` and `attachmentMediaType` are stored on the `Message` row (text only in `content`). `ThreadService.load()` re-fetches the image via `toImageBlock` when reconstructing each message's content array.

**Per-backend translation:**
| Backend | Image block format |
|---|---|
| Claude | `{ type: "image", source: { type: "base64", media_type, data } }` |
| OpenAI | `{ type: "input_image", image_url: "data:<mediaType>;base64,<data>" }` (text blocks become `input_text`) |
| Gemini | `{ inlineData: { mimeType, data } }` (text blocks become `{ text }`) |

## Response formatting

LLM output (standard Markdown) is converted to Telegram-compatible HTML via `src/libs/formatReply.js`:

- Pre-processes ` ```table ` fenced blocks: parses CSV content, renders via `gajus/table` (Unicode box-drawing), wraps in `<pre>`; falls back to raw block on parse error
- Uses `marked` to render remaining Markdown → HTML
- Post-processes to replace unsupported tags (`<strong>→<b>`, `<em>→<i>`, `<h1-6>→<b>`, `<li>→•`, etc.)
- Strips any remaining tags not supported by Telegram
- Falls back to plain text if Telegram rejects the HTML

**Table format contract:** the LLM is instructed in `BOT.md` to output all tabular data as CSV inside a ` ```table ` fence (first row = header, comma-delimited, no commas inside cell values). `renderTableBlocks()` in `formatReply.js` intercepts these before `marked` runs. Bare Markdown table syntax (`| col |`) is explicitly forbidden in the prompt because Telegram strips it.
