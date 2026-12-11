const OpenAI = require('openai')
const { toolDefinitions } = require('../tools')
const { runToolLoop } = require('../toolLoop')

const GITHUB_READ_TOOLS = ['get_file_contents', 'search_code']

// gpt-* also covers models that can't hold a chat (audio, realtime, image, …).
const NON_CHAT_MODEL = /(audio|realtime|transcribe|tts|image|search|embedding)/

class OpenAIBackend {
  constructor () {
    if (!process.env.OPENAI_API_KEY) {
      throw new Error('OPENAI_API_KEY is required for the openai backend')
    }

    this.client = new OpenAI({ apiKey: process.env.OPENAI_API_KEY })
    // gpt-4o-mini is deprecated (shutdown 2027-01-14); this is OpenAI's recommended replacement.
    this.model = 'gpt-6-luna'
  }

  normalizeMessages (messages) {
    return messages.map((msg) => {
      if (!Array.isArray(msg.content)) return msg
      return {
        ...msg,
        content: msg.content.map((block) => {
          if (block.type === 'image') {
            return {
              type: 'input_image',
              image_url: `data:${block.mediaType};base64,${block.data}`
            }
          }
          if (block.type === 'text') { return { type: 'input_text', text: block.text } }
          return block
        })
      }
    })
  }

  /** Provider tool list: OpenAI-hosted web search + the shared client-side tools + GitHub MCP. */
  buildTools () {
    const tools = [
      { type: 'web_search' }, // replaces the legacy web_search_preview
      ...toolDefinitions().map((d) => ({
        type: 'function',
        name: d.name,
        description: d.description,
        parameters: d.parameters,
        // Explicit: otherwise the API tries to coerce schemas into strict mode,
        // which treats our optional parameters differently.
        strict: false
      }))
    ]
    if (process.env.GITHUB_TOKEN) {
      tools.push({
        type: 'mcp',
        server_label: 'github',
        server_url: 'https://api.githubcopilot.com/mcp/',
        headers: { Authorization: `Bearer ${process.env.GITHUB_TOKEN}` },
        // Read-only on OpenAI. The write tools (create_branch, create_or_update_file,
        // create_pull_request) stay off until they can be limited to admins.
        allowed_tools: GITHUB_READ_TOOLS,
        // OpenAI asks for approval before every MCP call by default, and the bot
        // can't answer approval requests — without this the tools never run.
        require_approval: 'never'
      })
    }
    return tools
  }

  /** runToolLoop adapter over the Responses API; `params` is the conversation state. */
  toolLoopAdapter () {
    return {
      send: async (params) => {
        const response = await this.client.responses.create(params)
        return {
          raw: response,
          text: response.output_text ?? '',
          // Web search and MCP run server-side; only function calls are ours.
          toolCalls: response.output
            .filter((item) => item.type === 'function_call')
            .map((c) => ({ id: c.call_id, name: c.name, args: c.arguments }))
        }
      },
      appendToolResults: (params, turn, results) => {
        params.input = [
          ...params.input,
          ...turn.raw.output,
          ...results.map((r) => ({
            type: 'function_call_output',
            call_id: r.id,
            output: r.content
          }))
        ]
      }
    }
  }

  async complete (messages, ctx = {}) {
    const normalized = this.normalizeMessages(messages)
    const systemMessage = normalized.find((m) => m.role === 'system')
    const inputMessages = normalized.filter((m) => m.role !== 'system')

    const params = {
      model: this.model,
      input: inputMessages,
      tools: this.buildTools()
    }
    if (systemMessage) params.instructions = systemMessage.content

    return runToolLoop(this.toolLoopAdapter(), params, ctx)
  }

  async listModels () {
    const all = []
    for await (const m of this.client.models.list()) all.push(m)
    return all
      .filter((m) => /^gpt-/.test(m.id) && !NON_CHAT_MODEL.test(m.id) && !m.shutdown_date)
      .sort((a, b) => b.created - a.created)
      .slice(0, 6)
      .map((m) => m.id)
  }
}

module.exports = OpenAIBackend
