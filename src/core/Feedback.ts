import * as os from 'node:os'

/** How many happenings a tab keeps for the debug report, and how long one line of them may be. */
const TRAIL_KEPT = 40
const LINE_LIMIT = 300

/**
 * What the extension saw of each tab's CLI process - starts, exits and error output - for the debug
 * report of the feedback screen. Never what was said: the stream itself is not recorded here.
 */
export class DebugTrail {
  private readonly trails = new Map<string, string[]>()

  constructor(private readonly now: () => Date = () => new Date()) {}

  note(tabId: string, happening: string): void {
    const trail = this.trails.get(tabId) ?? []
    for (const line of happening.split(/\r?\n/)) {
      if (!line.trim()) continue
      const cut = line.length > LINE_LIMIT ? `${line.slice(0, LINE_LIMIT)}…` : line
      trail.push(`${this.now().toISOString()} ${cut}`)
    }
    trail.splice(0, Math.max(0, trail.length - TRAIL_KEPT))
    this.trails.set(tabId, trail)
  }

  lines(tabId: string): string[] {
    return [...(this.trails.get(tabId) ?? [])]
  }

  forget(tabId: string): void {
    this.trails.delete(tabId)
  }
}

export interface ReportFacts {
  extensionVersion: string
  editor: string
  cliVersion: string
  generatedAt: Date
  tab?: {
    id: string
    conversationId?: string
    model?: string
    effort?: string
    mode?: string
    fast?: boolean
    forked?: boolean
    status: string
    processAlive: boolean
    queued: number
  }
  trail: string[]
}

const orNone = (value: string | undefined): string => value || '(none)'

/** The debug report as the feedback screen shows it, whole, before the person copies it into an issue. */
export const debugReport = (facts: ReportFacts): string => {
  const lines = [
    'Codeside debug report',
    `Generated: ${facts.generatedAt.toISOString()}`,
    '',
    `Codeside: ${orNone(facts.extensionVersion)}`,
    `Editor: ${orNone(facts.editor)}`,
    `Claude Code CLI: ${orNone(facts.cliVersion)}`,
    `OS: ${os.type()} ${os.release()} (${process.platform}/${process.arch})`,
    `Node: ${process.version}`,
    '',
  ]
  const tab = facts.tab
  if (tab) {
    lines.push(
      `Tab: ${tab.id}`,
      `Conversation: ${orNone(tab.conversationId)}`,
      `Model: ${orNone(tab.model)} · effort: ${orNone(tab.effort)} · mode: ${orNone(tab.mode)}${tab.fast ? ' · fast' : ''}`,
      `Fork: ${tab.forked ? 'yes' : 'no'}`,
      `Status: ${tab.status} · process: ${tab.processAlive ? 'running' : 'not running'} · queued: ${tab.queued}`,
    )
  } else {
    lines.push('Tab: (not open)')
  }
  lines.push('', 'CLI process:', ...(facts.trail.length ? facts.trail : ['(nothing recorded)']))
  return lines.join('\n')
}
