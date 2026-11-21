import type { ScenarioRunItem, ScenarioRunStep, ScenarioStage } from '../../../webview/src/protocol'
import { MAX_STAGE_ITEMS, keyOf } from '../../../webview/src/scenarios/rules'
import { stepOver } from './ScenarioRun'

/**
 * A stage that runs once per item of a list: the list the head gives, written out as one pass per item.
 * Ported from StageList.kt.
 */
export interface Listed {
  label: string
  value: string
}

export type ListReading = { kind: 'missing' } | { kind: 'unusable'; places: number[] } | { kind: 'tooLong'; count: number } | { kind: 'items'; items: Listed[] }

export const LABEL_CHARS = 120

const labelOf = (text: string): string => {
  const line = text.trim().split(/\s+/).join(' ')
  return line.length <= LABEL_CHARS ? line : `${line.slice(0, LABEL_CHARS)}...`
}

const itemOf = (element: unknown): Listed | undefined => {
  if (typeof element === 'string') return element.trim() ? { label: labelOf(element), value: element.trim() } : undefined
  if (!element || typeof element !== 'object' || Array.isArray(element)) return undefined
  const entry = element as Record<string, unknown>
  const value = typeof entry.value === 'string' ? entry.value.trim() : ''
  if (!value) return undefined
  const label = typeof entry.label === 'string' && entry.label.trim() ? entry.label : value
  return { label: labelOf(label), value }
}

export const readList = (body: Record<string, unknown>): ListReading => {
  if (!Array.isArray(body.items)) return { kind: 'missing' }
  const listed = (body.items as unknown[]).map(itemOf)
  const unusable = listed.flatMap((item, index) => (item ? [] : [index + 1]))
  if (unusable.length > 0) return { kind: 'unusable', places: unusable }
  if (listed.length > MAX_STAGE_ITEMS) return { kind: 'tooLong', count: listed.length }
  return { kind: 'items', items: listed as Listed[] }
}

const passStep = (stageId: string, cardId: string, pass: number, title: string, item: ScenarioRunItem): ScenarioRunStep => ({
  key: keyOf(stageId, cardId, pass),
  cardId,
  stageId,
  pass,
  title,
  state: 'waiting',
  conversationId: '',
  startedAt: 0,
  finishedAt: 0,
  slots: {},
  prompt: '',
  said: '',
  summary: '',
  nudges: [],
  verdict: '',
  verdictReason: '',
  handoff: '',
  failure: '',
  error: '',
  cost: 0,
  tokens: 0,
  item,
})

/** The stand-in pass of [stage] replaced by one pass per item; an empty list skips the stage. */
export const expand = (steps: ScenarioRunStep[], stage: ScenarioStage, items: Listed[], now: number): ScenarioRunStep[] => {
  const first = steps.findIndex((step) => step.stageId === stage.id)
  if (first < 0) return steps
  let count = 0
  while (first + count < steps.length && steps[first + count].stageId === stage.id) count += 1
  const standIn = steps.slice(first, first + count)
  const written =
    items.length === 0
      ? standIn.map((step) => ({ ...step, state: 'skipped' as const, startedAt: 0, finishedAt: now, item: { label: '', value: '', index: 0, count: 0, again: '' } }))
      : items.flatMap((listed, index) => {
          const item = { label: listed.label, value: listed.value, index: index + 1, count: items.length, again: '' }
          return stage.cards.map((card) => passStep(stage.id, card.id, index + 1, card.title.trim() || 'Untitled', item))
        })
  return [...steps.slice(0, first), ...written, ...steps.slice(first + count)]
}

/** Only the first go at an item may be put off. */
export const canPutOff = (step: ScenarioRunStep): boolean => Boolean(step.item && step.item.count > 0 && !step.item.again)

/** An item put off: the rest of its pass is skipped, and a second go is written after the stage's last pass. */
export const putOff = (steps: ScenarioRunStep[], at: number, reason: string, now: number): ScenarioRunStep[] => {
  const step = steps[at]
  const item = step?.item
  if (!step || !item) return steps
  const samePass = (one: ScenarioRunStep): boolean => one.stageId === step.stageId && one.pass === step.pass
  const marked = steps.map((one, index) => (index > at && samePass(one) && !stepOver(one.state) ? { ...one, state: 'skipped' as const, finishedAt: now } : one))
  const pass = Math.max(...marked.filter((one) => one.stageId === step.stageId).map((one) => one.pass)) + 1
  const from = marked.filter(samePass)
  const again = from.slice(from.findIndex((one) => one.key === step.key)).map((one) => passStep(one.stageId, one.cardId, pass, one.title, { ...item, again: reason }))
  let end = 0
  marked.forEach((one, index) => {
    if (one.stageId === step.stageId) end = index + 1
  })
  return [...marked.slice(0, end), ...again, ...marked.slice(end)]
}

/** The first step after the pass [at] stands in. */
export const afterPass = (steps: ScenarioRunStep[], at: number): number => {
  const step = steps[at]
  if (!step) return steps.length
  const next = steps.findIndex((one, index) => index > at && (one.stageId !== step.stageId || one.pass !== step.pass))
  return next >= 0 ? next : steps.length
}
