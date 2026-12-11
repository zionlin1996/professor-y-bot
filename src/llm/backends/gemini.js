const { GoogleGenAI } = require('@google/genai')
const { toolDefinitions } = require('../tools')
const { runToolLoop } = require('../toolLoop')

// generateContent-capable models that still can't hold a text chat.
const NON_CHAT_MODEL = /(embedding|image|tts|live|transcribe|banana|aqa)/

class GeminiBackend {
  constructor () {
    if (!process.env.GEMINI_API_KEY) {
      throw new Error('GEMINI_API_KEY is required for the gemini backend')
    }

    this.client = new GoogleGenAI({ apiKey: process.env.GEMINI_API_KEY })
    // gemini-2.5-flash was shut down 2026-12-01; this is Google's listed replacement.
    this.model = 'gemini-3.5-flash-lite'
  }

  normalizeMessages (messages) {
    return messages.map((msg) => {
      if (!Array.isArray(msg.content)) return msg
      return {
        ...msg,
        content: msg.content.map((block) => {
          if (block.type === 'image') {
            return {
              inlineData: { mimeType: block.mediaType, data: block.data }
            }
          }
          if (block.type === 'text') return { text: block.text }
          return block
        })
      }
    })
  }

  /**
   * Gemini 3 models can combine Google-hosted tools (Google Search, URL context)
   * with our function declarations — a Preview feature. GEMINI_BUILTIN_TOOLS=off
   * turns the hosted tools off, leaving only the shared client-side tools.
   */
  builtinToolsEnabled () {
    return process.env.GEMINI_BUILTIN_TOOLS !== 'off'
  }

  /** Provider tool list: optional Google-hosted tools + the shared client-side tools. */
  buildTools () {
    return [
      ...(this.builtinToolsEnabled() ? [{ googleSearch: {} }, { urlContext: {} }] : []),
      {
        functionDeclarations: toolDefinitions().map((d) => ({
          name: d.name,
          description: d.description,
          // Our schemas are JSON Schema; `parameters` expects the OpenAPI subset.
          parametersJsonSchema: d.parameters
        }))
      }
    ]
  }

  /** runToolLoop adapter over generateContent; state = { contents, config }. */
  toolLoopAdapter () {
    return {
      send: async (state) => {
        const response = await this.client.models.generateContent({
          model: this.model,
          contents: state.contents,
          config: state.config
        })
        const parts = response.candidates?.[0]?.content?.parts ?? []
        return {
          raw: parts,
          // Read text from the parts directly (skipping thoughts) rather than
          // response.text, which warns when function-call parts are present.
          text: parts.filter((p) => p.text && !p.thought).map((p) => p.text).join(''),
          toolCalls: parts
            .filter((p) => p.functionCall)
            .map((p) => ({ id: p.functionCall.id, name: p.functionCall.name, args: p.functionCall.args }))
        }
      },
      appendToolResults: (state, turn, results) => {
        // Replay the model's parts verbatim: Gemini 3 rejects the next request (400)
        // if a functionCall part loses its thoughtSignature, so never rebuild or merge them.
        state.contents.push({ role: 'model', parts: turn.raw })
        state.contents.push({
          role: 'user',
          parts: results.map((r) => ({
            functionResponse: {
              ...(r.id && { id: r.id }),
              name: r.name,
              response: r.isError ? { error: r.content } : { result: r.content }
            }
          }))
        })
      }
    }
  }

  async complete (messages, ctx = {}) {
    const normalized = this.normalizeMessages(messages)
    const systemMessage = normalized.find((m) => m.role === 'system')
    const conversationMessages = normalized.filter((m) => m.role !== 'system')

    const contents = conversationMessages.map((msg) => ({
      role: msg.role === 'assistant' ? 'model' : 'user',
      parts: Array.isArray(msg.content) ? msg.content : [{ text: msg.content }]
    }))

    const config = { tools: this.buildTools() }
    if (this.builtinToolsEnabled()) {
      // Required when mixing hosted tools with function declarations. The response
      // then also carries toolCall/toolResponse parts for the hosted tools; they are
      // resolved server-side (the loop only executes functionCall parts) but must be
      // sent back unchanged, which appendToolResults does by replaying turn.raw.
      config.toolConfig = { includeServerSideToolInvocations: true }
    }
    if (systemMessage) config.systemInstruction = systemMessage.content

    return runToolLoop(this.toolLoopAdapter(), { contents, config }, ctx)
  }

  async listModels () {
    const models = []
    const pager = await this.client.models.list()
    for await (const m of pager) models.push(m)
    return models
      .filter((m) => m.supportedActions?.includes('generateContent') && !NON_CHAT_MODEL.test(m.name))
      .map((m) => m.name.replace('models/', ''))
  }
}

module.exports = GeminiBackend
