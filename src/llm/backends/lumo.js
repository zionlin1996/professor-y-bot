const OpenAI = require('openai')
const { toolDefinitions } = require('../tools')
const { runToolLoop } = require('../toolLoop')

class LumoBackend {
  constructor () {
    if (!process.env.LUMO_API_KEY) {
      throw new Error('LUMO_API_KEY is required for the lumo backend')
    }

    this.client = new OpenAI({
      apiKey: process.env.LUMO_API_KEY,
      baseURL: 'https://lumo.proton.me/api/ai/v1/'
    })
    this.model = 'auto'
  }

  normalizeMessages (messages) {
    return messages.map((msg) => {
      if (!Array.isArray(msg.content)) return msg
      return {
        ...msg,
        content: msg.content.map((block) => {
          if (block.type === 'image') {
            return {
              type: 'image_url',
              image_url: { url: `data:${block.mediaType};base64,${block.data}` }
            }
          }
          if (block.type === 'text') return { type: 'text', text: block.text }
          return block
        })
      }
    })
  }

  // Lumo always streams — collect chunks into a single message object.
  async _streamToMessage (params) {
    const stream = await this.client.chat.completions.create({ ...params, stream: true })
    let content = ''
    const toolCallsMap = {}

    for await (const chunk of stream) {
      const delta = chunk.choices[0]?.delta
      if (!delta) continue
      if (delta.content) content += delta.content
      if (delta.tool_calls) {
        for (const tc of delta.tool_calls) {
          if (!toolCallsMap[tc.index]) {
            toolCallsMap[tc.index] = {
              id: tc.id,
              type: tc.type || 'function',
              function: { name: tc.function?.name || '', arguments: '' }
            }
          }
          if (tc.function?.name) toolCallsMap[tc.index].function.name = tc.function.name
          if (tc.function?.arguments) toolCallsMap[tc.index].function.arguments += tc.function.arguments
        }
      }
    }

    const toolCalls = Object.values(toolCallsMap)
    return {
      role: 'assistant',
      content: content || null,
      tool_calls: toolCalls.length ? toolCalls : undefined
    }
  }

  /** Provider tool list: the shared client-side tools (Lumo has no hosted tools). */
  buildTools () {
    return toolDefinitions().map((d) => ({
      type: 'function',
      function: { name: d.name, description: d.description, parameters: d.parameters }
    }))
  }

  /** runToolLoop adapter over streamed Chat Completions; `params` is the conversation state. */
  toolLoopAdapter () {
    return {
      send: async (params) => {
        const message = await this._streamToMessage(params)
        return {
          raw: message,
          text: message.content ?? '',
          toolCalls: (message.tool_calls ?? []).map((c) => ({
            id: c.id,
            name: c.function.name,
            args: c.function.arguments
          }))
        }
      },
      appendToolResults: (params, turn, results) => {
        params.messages.push(turn.raw)
        for (const r of results) {
          params.messages.push({ role: 'tool', tool_call_id: r.id, content: r.content })
        }
      }
    }
  }

  async complete (messages, ctx = {}) {
    const params = {
      model: this.model,
      messages: this.normalizeMessages(messages),
      tools: this.buildTools(),
      tool_choice: 'auto'
    }
    return runToolLoop(this.toolLoopAdapter(), params, ctx)
  }

  async listModels () {
    return ['auto', 'lumo-fast', 'lumo-thinking']
  }
}

module.exports = LumoBackend
