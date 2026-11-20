import * as fs from 'node:fs'
import * as path from 'node:path'
import { projectDirectories } from './History'

/**
 * What one agent of a workflow did, read when its line is unfolded. Ported from WorkflowAgents.kt.
 * The CLI keeps each agent's transcript in `<conversation>/subagents/workflows/<run>/agent-<id>.jsonl`.
 */
const PROMPT_CHARS = 8_000
const OUTPUT_CHARS = 60_000
const STEP_CHARS = 160
const MAX_STEPS = 200
const TARGET_FIELDS = ['file_path', 'command', 'pattern', 'path', 'url', 'description', 'prompt']

export interface AgentTranscript {
  found: boolean
  prompt?: string
  steps?: string[]
  output?: string
  truncated?: boolean
}

const fileOf = (cwd: string, conversationId: string | undefined, agentId: string): string | undefined => {
  if (!/^[A-Za-z0-9_-]+$/.test(agentId)) return undefined
  for (const project of projectDirectories(cwd)) {
    let conversations: string[]
    try {
      conversations = fs.readdirSync(project, { withFileTypes: true }).filter((e) => e.isDirectory()).map((e) => e.name)
    } catch {
      continue
    }
    // The tab's own conversation first: a working day holds hundreds of them.
    const ordered = conversationId && conversations.includes(conversationId) ? [conversationId, ...conversations.filter((c) => c !== conversationId)] : conversations
    for (const conversation of ordered) {
      const workflows = path.join(project, conversation, 'subagents', 'workflows')
      let runs: string[]
      try {
        runs = fs.readdirSync(workflows)
      } catch {
        continue
      }
      for (const run of runs) {
        const file = path.join(workflows, run, `agent-${agentId}.jsonl`)
        if (fs.existsSync(file)) return file
      }
    }
  }
  return undefined
}

type Json = Record<string, unknown>
const asText = (value: unknown): string => (typeof value === 'string' ? value : '')
const blocksOf = (payload: Json): Json[] => {
  const content = (payload.message as Json | undefined)?.content
  return Array.isArray(content) ? (content as Json[]).filter((b) => b && typeof b === 'object') : []
}

export const readAgent = (lines: string[]): AgentTranscript => {
  let prompt = ''
  let output = ''
  const steps: string[] = []
  for (const line of lines) {
    if (!line.startsWith('{')) continue
    let payload: Json
    try {
      payload = JSON.parse(line) as Json
    } catch {
      continue
    }
    if (payload.type === 'user' && !prompt) {
      const content = (payload.message as Json | undefined)?.content
      prompt = typeof content === 'string' ? content.trim() : blocksOf(payload).filter((b) => b.type === 'text').map((b) => asText(b.text)).join('\n').trim()
    } else if (payload.type === 'assistant') {
      for (const block of blocksOf(payload)) {
        if (block.type === 'text') {
          const text = asText(block.text).trim()
          if (text) output = text
        } else if (block.type === 'tool_use') {
          const name = asText(block.name)
          const input = (block.input as Json | undefined) ?? {}
          if (name === 'StructuredOutput') {
            output = JSON.stringify(input)
            continue
          }
          if (!name) continue
          const target = TARGET_FIELDS.map((field) => (typeof input[field] === 'string' ? (input[field]).trim() : '')).find(Boolean)
          steps.push(target ? `${name} ${target.split('\n')[0].slice(0, STEP_CHARS)}` : name)
        }
      }
    }
  }
  return {
    found: true,
    prompt: prompt.slice(0, PROMPT_CHARS),
    steps: steps.slice(-MAX_STEPS),
    output: output.slice(0, OUTPUT_CHARS),
    truncated: output.length > OUTPUT_CHARS,
  }
}

export const agentTranscript = (cwd: string, conversationId: string | undefined, agentId: string): AgentTranscript => {
  const file = fileOf(cwd, conversationId, agentId)
  if (!file) return { found: false }
  try {
    return readAgent(fs.readFileSync(file, 'utf8').split('\n'))
  } catch {
    return { found: false }
  }
}
