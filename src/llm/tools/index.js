const fetchUrl = require('./fetch-url')
const searchMap = require('./search-map')
const recommendMeal = require('./recommend-meal')
const remind = require('./remind')
const userProfile = require('./user-profile')

/**
 * Single registry of client-side tools — the ones the bot executes itself.
 * Every backend offers exactly this set, so tool support can't drift between
 * providers. (Provider-hosted tools such as web search and the GitHub MCP server
 * are executed by the provider and stay in each backend.)
 *
 * Entry shape:
 *   definition — { name, description, parameters } (JSON Schema); each backend
 *                converts it to its provider's tool format
 *   enabled    — optional () => boolean, checked per request
 *   execute    — async (args, ctx) => string, ctx = { chatId, userId, username }
 */
const TOOLS = [
  { definition: fetchUrl.definition, execute: (args) => fetchUrl.execute(args) },
  { definition: searchMap.definition, execute: (args) => searchMap.execute(args) },
  { definition: recommendMeal.definition, execute: (args) => recommendMeal.execute(args) },
  {
    definition: remind.definition,
    enabled: () => remind.enabled,
    execute: (args, ctx) => remind.execute(args, ctx)
  },
  {
    definition: userProfile.getDefinition,
    enabled: () => userProfile.enabled,
    execute: (args, ctx) => userProfile.getProfile(args, ctx)
  },
  {
    definition: userProfile.updateDefinition,
    enabled: () => userProfile.enabled,
    execute: (args, ctx) => userProfile.updateProfile(args, ctx)
  }
]

/** Tools available for this request. */
function enabledTools (tools = TOOLS) {
  return tools.filter((t) => !t.enabled || t.enabled())
}

/** Tool definitions available for this request, for a backend to convert. */
function toolDefinitions (tools = TOOLS) {
  return enabledTools(tools).map((t) => t.definition)
}

/**
 * Execute one tool call. Never throws: unknown tools, unparseable arguments and
 * tool exceptions become an error result the model can read and recover from,
 * instead of aborting the whole reply.
 *
 * @param {{ name: string, args: object|string }} call — args may be a JSON string
 * @param {{ chatId, userId, username }} ctx
 * @returns {Promise<{ content: string, isError: boolean }>}
 */
async function executeTool ({ name, args }, ctx = {}, tools = TOOLS) {
  const tool = enabledTools(tools).find((t) => t.definition.name === name)
  if (!tool) return { content: `Error: unknown tool "${name}".`, isError: true }

  let parsedArgs = args ?? {}
  if (typeof parsedArgs === 'string') {
    try {
      parsedArgs = parsedArgs.trim() ? JSON.parse(parsedArgs) : {}
    } catch {
      return { content: `Error: arguments for "${name}" were not valid JSON.`, isError: true }
    }
  }

  try {
    const result = await tool.execute(parsedArgs, ctx)
    const content = typeof result === 'string' ? result : JSON.stringify(result ?? '')
    return { content, isError: false }
  } catch (err) {
    console.error(`[tools] ${name} failed:`, err?.message || err)
    return { content: `Error: ${name} failed: ${err?.message || 'unknown error'}`, isError: true }
  }
}

module.exports = { TOOLS, enabledTools, toolDefinitions, executeTool }
