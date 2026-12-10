const TelegramBot = require('node-telegram-bot-api')
const IncomingMessage = require('./dto/IncomingMessage')

// Log the stack/message only — node-telegram-bot-api errors carry the request
// (whose URL embeds the bot token) on extra properties.
function describeError (err) {
  return err?.stack || err?.message || String(err)
}

class EnhancedBot extends TelegramBot {
  handleMessage = () => {}
  handleCallback = () => {}
  callbackHandlers = {}

  constructor (token, options) {
    super(token, {
      polling: options.mode !== 'production',
      request: { family: 4 }
    })

    if (!token) {
      throw new Error('Telegram bot token is required')
    }

    this._serviceContainerFactory = options.serviceContainerFactory

    this.on('error', (error) => {
      console.error('Bot error:', error)
    })

    this.on('polling_error', (error) => {
      console.error('Polling error:', error)
    })

    // Listeners are async and EventEmitter ignores their promises, so any
    // rejection escaping a handler would become an unhandled rejection and
    // terminate the process. dispatch*() never reject.
    this.on('message', (msg) => this.dispatchMessage(msg))
    this.on('callback_query', (query) => this.dispatchCallback(query))
  }

  /** Route a raw Telegram message to its command handler or the message handler. Never rejects. */
  async dispatchMessage (msg) {
    let incoming
    try {
      incoming = new IncomingMessage(msg)
      const services = this._serviceContainerFactory()
      await services.get('llm').init()
      if (incoming.isCommand) {
        const handler = this.callbackHandlers[incoming.command]
        if (handler) return await handler(incoming, services)
      }
      return await this.handleMessage(incoming, services)
    } catch (err) {
      console.error('[bot] message handler error:', describeError(err))
      // Only notify on commands: the message handler has its own catch, and a
      // generic error in a group for a message we'd have ignored is just noise.
      if (incoming?.isCommand) {
        await this.sendMessage(incoming.chatId, 'Sorry, something went wrong. Please try again.', {
          reply_to_message_id: incoming.id
        }).catch(() => {})
      }
    }
  }

  /** Route a callback_query to the callback handler. Never rejects. */
  async dispatchCallback (query) {
    try {
      const services = this._serviceContainerFactory()
      await services.get('llm').init()
      return await this.handleCallback(query, services)
    } catch (err) {
      console.error('[bot] callback handler error:', describeError(err))
      await this.answerCallbackQuery(query.id, { text: 'Something went wrong' }).catch(() => {})
    }
  }

  onMessage (callback) {
    this.handleMessage = callback
  }

  onCommand (command, ...args) {
    const guards = args.slice(0, -1)
    const callback = args[args.length - 1]
    this.callbackHandlers[command] = async (incoming, services) => {
      for (const guard of guards) {
        const err = await guard(incoming, services)
        if (err !== null) {
          if (err) await this.sendMessage(incoming.chatId, err, { reply_to_message_id: incoming.id })
          return
        }
      }
      return callback(incoming, services)
    }
  }

  onCallback (callback) {
    this.handleCallback = callback
  }
}

module.exports = EnhancedBot
