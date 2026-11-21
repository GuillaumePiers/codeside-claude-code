import type { ScenarioRoadmapStop, ScenarioRun, ScenarioRunStep, ScenarioRunSummary } from '../../../webview/src/protocol'
import { plan } from '../../../webview/src/scenarios/rules'

/**
 * A run as it is kept on disk: what the page is sent, plus when it was last written (what closes a run whose
 * window went away, see [abandoned]) and the person's star.
 */
export type StoredRun = ScenarioRun & { writtenAt?: number; starred?: boolean }

export const finished = (state: string): boolean => state === 'done' || state === 'failed' || state === 'stopped'
export const stepOver = (state: string): boolean => state === 'done' || state === 'failed' || state === 'skipped'
export const stepBegun = (state: string): boolean => state !== 'waiting' && state !== 'skipped'

const ROADMAP_TITLE = 80

const stopTitle = (step: ScenarioRunStep): string => (step.item?.label?.trim() ? step.item.label : step.title)

/** What a list of runs draws of one: a few hundred bytes rather than the whole record. Ported from RunSummary. */
export const summarise = (run: StoredRun): ScenarioRunSummary => {
  const here = run.steps.find((s) => !stepOver(s.state) && stepBegun(s.state)) ?? [...run.steps].reverse().find((s) => stepBegun(s.state))
  const stageOf = new Map(run.snapshot.stages.map((stage, index) => [stage.id, index + 1]))
  const road: ScenarioRoadmapStop[] =
    run.steps.length > 0
      ? run.steps.map((s) => ({ state: s.state, stage: stageOf.get(s.stageId) ?? 0, pass: s.pass, title: stopTitle(s) }))
      : plan(run.snapshot).map((p) => ({ state: 'waiting', stage: stageOf.get(p.stageId) ?? 0, pass: p.pass, title: p.title }))
  const standing = road.find((stop) => !stepOver(stop.state)) ?? road[road.length - 1]
  const standingTitle = run.snapshot.stages[(standing?.stage ?? 1) - 1]?.title ?? ''
  return {
    id: run.id,
    scenarioId: run.scenarioId,
    scenarioName: run.scenarioName,
    scope: run.scope,
    startedAt: run.startedAt,
    finishedAt: run.finishedAt,
    state: run.state,
    total: run.total,
    done: run.steps.filter((s) => s.state === 'done').length,
    failure: run.failure,
    cost: run.cost,
    inputs: run.inputs,
    tokens: run.tokens,
    idle: run.idle ?? 0,
    rested: run.rested ?? 0,
    restingSince: run.restingSince ?? 0,
    stageTitle: standingTitle,
    at: here?.title ?? '',
    asking: run.question ? run.question.title || run.question.tool : '',
    roadmap: finished(run.state) ? [] : road.map((stop) => ({ ...stop, title: stop.title.slice(0, ROADMAP_TITLE) })),
    starred: run.starred ?? false,
    ...(run.limit ? { limit: run.limit } : {}),
  }
}

/**
 * A run whose window went away while it was going, closed at the moment it was last written - not at the
 * moment somebody noticed. A card that never got its go was skipped; one halfway through may have left half a
 * change on the disk, and is called crashed.
 */
export const abandoned = (run: StoredRun, now: number): StoredRun => {
  const written = run.writtenAt && run.writtenAt > 0 ? Math.min(Math.max(run.writtenAt, run.startedAt), now) : now
  const rest = run.restingSince && run.restingSince > 0 ? Math.max(0, written - run.restingSince) : 0
  return {
    ...run,
    state: 'failed',
    answering: false,
    failure: run.failure || 'crashed',
    finishedAt: run.finishedAt > 0 ? run.finishedAt : written,
    rested: (run.rested ?? 0) + rest,
    restingSince: 0,
    question: null,
    limit: undefined,
    steps: run.steps.map((step) => {
      if (stepOver(step.state)) return step
      const begun = stepBegun(step.state)
      return {
        ...step,
        state: (begun ? 'failed' : 'skipped'),
        failure: step.failure || (begun ? 'crashed' : ''),
        finishedAt: step.finishedAt > 0 ? step.finishedAt : written,
        rested: begun ? (step.rested ?? 0) + rest : step.rested,
      }
    }),
  }
}
