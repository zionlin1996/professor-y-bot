const { executeTool } = require('./tools')

const DEFAULT_MAX_TOOL_ROUNDS = 8

const LIMIT_MESSAGE =
  'Error: tool-call limit reached for this reply. Do not call any more tools; ' +
  'answer the user now with the information you already have.'

/**
 * Provider-agnostic tool loop shared by every backend.
 *
 * Keeps calling the model until it answers without requesting tools, executing
 * the requested client-side tools between turns. This is what makes multi-step
 * flows work (e.g. get_user_profile → recommend_meal, read-then-write profile
 * updates). Tool failures come back to the model as error results (see
 * executeTool) rather than aborting the reply.
 *
 * The backend supplies an adapter that owns the provider-specific conversation state:
 *   send(state)        → Promise<{ text, toolCalls: [{ id, name, args }], paused? }>
 *   appendToolResults(state, turn, results)
 *                      — record the model turn plus one result per tool call;
 *                        results[i] = { id, name, content, isError } matches turn.toolCalls[i]
 *   continuePaused(state, turn)
 *                      — only for providers that can pause a long turn (Claude's
 *                        pause_turn): record the partial turn so send() resumes it
 *
 * After `maxToolRounds` rounds of tool execution, further tool calls get an error
 * result asking the model to answer; a model that still won't stop makes the loop
 * throw rather than spin forever.
 *
 * @returns {Promise<string>} the model's final text
 */
async function runToolLoop (adapter, state, ctx = {}, { maxToolRounds = DEFAULT_MAX_TOOL_ROUNDS, execute = executeTool } = {}) {
  // Hard stop on API calls: every tool round, plus the post-limit answer, plus
  // a little slack for pauses.
  const maxCalls = maxToolRounds + 3
  let toolRounds = 0

  for (let calls = 1; calls <= maxCalls; calls++) {
    const turn = await adapter.send(state)

    if (turn.paused) {
      adapter.continuePaused(state, turn)
      continue
    }

    if (!turn.toolCalls?.length) return turn.text ?? ''

    const exhausted = toolRounds >= maxToolRounds
    const results = await Promise.all(
      turn.toolCalls.map(async (call) => ({
        id: call.id,
        name: call.name,
        ...(exhausted ? { content: LIMIT_MESSAGE, isError: true } : await execute(call, ctx))
      }))
    )
    toolRounds++
    adapter.appendToolResults(state, turn, results)
  }

  throw new Error(`LLM tool loop exceeded ${maxCalls} model calls without a final answer`)
}

module.exports = { runToolLoop, DEFAULT_MAX_TOOL_ROUNDS, LIMIT_MESSAGE }
