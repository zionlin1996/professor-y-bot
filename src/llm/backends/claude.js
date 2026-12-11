const Anthropic = require('@anthropic-ai/sdk')
const { toolDefinitions } = require('../tools')
const { runToolLoop } = require('../toolLoop')

const textOf = (response) =>
  response.content
    .filter((b) => b.type === 'text')
    .map((b) => b.text)
    .join('')
    .trim()

// Claude 3.x and 4.0–4.5 only support the basic web search tool; 4.6+ get the
// dynamic-filtering version. Matches e.g. claude-3-5-haiku-*, claude-sonnet-4-20250514,
// claude-opus-4-1-20250805, claude-haiku-4-5.
const LEGACY_WEB_SEARCH_MODEL = /^claude-(3|(opus|sonnet|haiku)-4(-[0-5])?(-\d{8})?$)/

const GITHUB_MCP_URL = 'https://api.githubcopilot.com/mcp/'
const MCP_BETA = 'mcp-client-2025-11-20'

// Shown when Claude's safety classifiers decline a request (stop_reason 'refusal').
const REFUSAL_MESSAGE = "Sorry, I can't help with that one."

class ClaudeBackend {
  constructor () {
    if (!process.env.ANTHROPIC_API_KEY) {
      throw new Error('ANTHROPIC_API_KEY is required for the claude backend')
    }

    this.client = new Anthropic({ apiKey: process.env.ANTHROPIC_API_KEY })
    this.model = 'claude-haiku-5-5'
  }

  normalizeMessages (messages) {
    return messages.map((msg) => {
      if (!Array.isArray(msg.content)) return msg
      return {
        ...msg,
        content: msg.content.map((block) =>
          block.type === 'image'
            ? {
                type: 'image',
                source: {
                  type: 'base64',
                  media_type: block.mediaType,
                  data: block.data
                }
              }
            : block
        )
      }
    })
  }

  // Detect if text contains Cyrillic (Russian/Eastern European) characters
  containsCyrillic (text) {
    return /[\u0400-\u04FF]/.test(text)
  }

  // Detect primary language script in text
  detectLanguageScript (text) {
    const cyrillicCount = (text.match(/[\u0400-\u04FF]/g) || []).length
    const chineseCount = (text.match(/[\u4E00-\u9FFF\u3400-\u4DBF]/g) || []).length
    const latinCount = (text.match(/[a-zA-Z]/g) || []).length

    const total = cyrillicCount + chineseCount + latinCount
    if (total === 0) return null

    if (cyrillicCount > total * 0.2) return 'cyrillic'
    if (chineseCount > total * 0.2) return 'chinese'
    return 'latin'
  }

  webSearchTool () {
    return LEGACY_WEB_SEARCH_MODEL.test(this.model)
      ? { type: 'web_search_20250305', name: 'web_search' }
      : { type: 'web_search_20260318', name: 'web_search' }
  }

  /**
   * Provider tool list: Anthropic-hosted web search + the shared client-side tools,
   * plus the GitHub MCP toolset when GITHUB_TOKEN is set.
   */
  buildTools () {
    const tools = [
      this.webSearchTool(),
      ...toolDefinitions().map((d) => ({
        name: d.name,
        description: d.description,
        input_schema: d.parameters
      }))
    ]
    if (process.env.GITHUB_TOKEN) {
      tools.push({
        type: 'mcp_toolset',
        mcp_server_name: 'github',
        default_config: { enabled: false },
        configs: {
          get_file_contents: { enabled: true },
          search_code: { enabled: true },
          create_branch: { enabled: true },
          create_or_update_file: { enabled: true },
          create_pull_request: { enabled: true }
        }
      })
    }
    return tools
  }

  /** MCP server definitions — must accompany the mcp_toolset entry in buildTools(). */
  buildMcpServers () {
    if (!process.env.GITHUB_TOKEN) return []
    return [{
      type: 'url',
      url: GITHUB_MCP_URL,
      name: 'github',
      authorization_token: process.env.GITHUB_TOKEN
    }]
  }

  /**
   * runToolLoop adapter over the Messages API; `params` is the conversation state.
   * `adapter.lastResponse` holds the most recent raw response.
   */
  toolLoopAdapter () {
    const adapter = {
      lastResponse: null,
      send: async (params) => {
        const response = await this.client.beta.messages.create(
          params.mcp_servers?.length ? { ...params, betas: [MCP_BETA] } : params
        )
        adapter.lastResponse = response
        // Safety classifiers can decline (HTTP 200); check before reading content.
        if (response.stop_reason === 'refusal') {
          console.warn(`[ClaudeBackend] Request declined (${response.stop_details?.category ?? 'unknown'})`)
          return { raw: response, text: REFUSAL_MESSAGE, toolCalls: [] }
        }
        return {
          raw: response,
          text: textOf(response),
          // stop_reason 'tool_use' means client-side tools; server-side ones
          // (web search, MCP) arrive as other block types and are already resolved.
          toolCalls: response.stop_reason === 'tool_use'
            ? response.content
              .filter((b) => b.type === 'tool_use')
              .map((b) => ({ id: b.id, name: b.name, args: b.input }))
            : [],
          // A long server-side tool turn can be paused; it resumes by sending the
          // partial assistant turn back unchanged.
          paused: response.stop_reason === 'pause_turn'
        }
      },
      appendToolResults: (params, turn, results) => {
        params.messages.push({ role: 'assistant', content: turn.raw.content })
        params.messages.push({
          role: 'user',
          content: results.map((r) => ({
            type: 'tool_result',
            tool_use_id: r.id,
            content: r.content,
            ...(r.isError && { is_error: true })
          }))
        })
      },
      continuePaused: (params, turn) => {
        params.messages.push({ role: 'assistant', content: turn.raw.content })
      }
    }
    return adapter
  }

  async complete (messages, ctx = {}) {
    const normalized = this.normalizeMessages(messages)
    const systemMessage = normalized.find((m) => m.role === 'system')
    const conversationMessages = normalized.filter((m) => m.role !== 'system')

    // Infer expected language from the last user message
    const lastUserMsg = conversationMessages
      .slice()
      .reverse()
      .find((m) => m.role === 'user')
    const expectedLanguage = lastUserMsg
      ? this.detectLanguageScript(
        typeof lastUserMsg.content === 'string'
          ? lastUserMsg.content
          : lastUserMsg.content.find((b) => b.type === 'text')?.text || ''
      )
      : null

    // Adaptive thinking is on by default on current models and counts toward
    // max_tokens, so leave room beyond the visible reply.
    const params = {
      model: this.model,
      max_tokens: 16000,
      tools: this.buildTools(),
      messages: [...conversationMessages]
    }
    const mcpServers = this.buildMcpServers()
    if (mcpServers.length) params.mcp_servers = mcpServers
    if (systemMessage) params.system = systemMessage.content

    const adapter = this.toolLoopAdapter()
    let output = await runToolLoop(adapter, params, ctx)

    // Language validation: if Cyrillic detected but Chinese expected, regenerate once.
    // Runs through the tool loop too, so a tool call during the retry is handled.
    const declined = adapter.lastResponse?.stop_reason === 'refusal'
    if (!declined && expectedLanguage === 'chinese' && this.containsCyrillic(output)) {
      console.warn(
        '[ClaudeBackend] Language mismatch detected: Cyrillic output when Chinese was expected. Regenerating...'
      )
      // Send the final turn back unchanged (thinking blocks included) — history
      // must stay append-only for replayed thinking blocks to remain valid.
      params.messages.push({ role: 'assistant', content: adapter.lastResponse.content })
      params.messages.push({
        role: 'user',
        content:
          'ERROR: Your response contains the wrong language. The user is Chinese and you must respond ONLY in Traditional Chinese (繁體中文). Please regenerate your entire response in Traditional Chinese with no other language mixed in.'
      })
      output = await runToolLoop(adapter, params, ctx)
    }

    return output
  }

  async listModels () {
    const models = []
    for await (const m of this.client.models.list()) models.push(m.id)
    return models.filter((id) => id.startsWith('claude-'))
  }
}

module.exports = ClaudeBackend
