/**
 * Questions the CLI asks a person before going on: may this tool run, is this plan approved, which
 * option does the person pick. Ported from PermissionChannel.kt, PermissionPrompt.kt and
 * SessionPermissions.kt in the original.
 *
 * With `--permission-prompt-tool stdio` the CLI writes
 *   {"type":"control_request","request_id":"…","request":{"subtype":"can_use_tool","tool_name":"Bash","input":{…},…}}
 * and waits, with no timeout, for a control_response carrying {"behavior":"allow"|"deny",…}.
 *
 * Three kinds of card in the panel answer it:
 * - an ordinary permission card, addressed by the request id;
 * - the plan card under an ExitPlanMode call, addressed by that call's tool_use_id;
 * - the question card under an AskUserQuestion call, addressed by that call's tool_use_id.
 */

export interface ToolPermission {
  requestId: string
  toolName: string
  toolUseId?: string
  input: Record<string, unknown>
  suggestions: unknown[]
  reason: string
  agentId?: string
  suppressAlwaysAllow: boolean
}

export const PLAN_TOOL = 'ExitPlanMode'
export const ASK_TOOL = 'AskUserQuestion'

export const KEEP_PLANNING = 'The user wants to keep planning: refine the plan and show it again.'
export const ASK_DISMISSED =
  "The user closed the question without picking an option and will answer in their own words. Don't ask it again - wait for their message."

// eslint-disable-next-line no-control-regex
const ANSI = /\u001B\[[0-9;?]*[ -/]*[@-~]/g

const text = (value: unknown): string => (typeof value === 'string' ? value : '')

/** Reads a can_use_tool request, or returns undefined for anything else. */
export const parsePermission = (event: Record<string, unknown>): ToolPermission | undefined => {
  if (event.type !== 'control_request') return undefined
  const request = event.request as Record<string, unknown> | undefined
  if (!request || request.subtype !== 'can_use_tool') return undefined
  return {
    requestId: text(event.request_id),
    toolName: text(request.tool_name),
    toolUseId: text(request.tool_use_id) || undefined,
    input: (request.input as Record<string, unknown>) ?? {},
    suggestions: Array.isArray(request.permission_suggestions) ? request.permission_suggestions : [],
    reason: text(request.decision_reason).replace(ANSI, '').trim(),
    agentId: text(request.agent_id) || undefined,
    suppressAlwaysAllow: request.suppress_always_allow_rule === true,
  }
}

/** The short line on the card: what the agent wants to do. */
export const target = (toolName: string, input: Record<string, unknown>): string => {
  const filePath = text(input.file_path) || text(input.notebook_path)
  if (filePath) return `wants to edit ${filePath.split(/[\\/]/).pop()}`
  if (toolName === 'Bash') return 'wants to run a command'
  if (toolName === 'WebFetch' || toolName === 'WebSearch') return 'wants to reach the network'
  return `wants to use ${toolName}`
}

/** The detail on the card: the command, the address or the file. */
export const command = (toolName: string, input: Record<string, unknown>): string =>
  text(input.command) || text(input.url) || text(input.file_path) || toolName

export const allow = (input: Record<string, unknown>, rules: unknown[] = []): Record<string, unknown> => ({
  behavior: 'allow',
  updatedInput: input,
  ...(rules.length > 0 ? { updatedPermissions: rules } : {}),
})

export const deny = (message: string): Record<string, unknown> => ({
  behavior: 'deny',
  message: message || 'The user declined.',
})

/**
 * The rule written for "Always allow": the CLI's own suggestion when it made one, otherwise the whole
 * tool, in the project's local settings (.claude/settings.local.json).
 */
export const rememberRules = (request: ToolPermission): unknown[] => {
  const offered = request.suggestions.filter(
    (suggestion) => (suggestion as Record<string, unknown>)?.type === 'addRules',
  )
  if (offered.length > 0) return offered
  return [{ type: 'addRules', rules: [{ toolName: request.toolName }], behavior: 'allow', destination: 'localSettings' }]
}
