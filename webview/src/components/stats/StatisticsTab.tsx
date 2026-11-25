import { useEffect, useMemo, useRef, useState, type RefObject } from 'react'
import { send } from '../../bridge'
import { useHoverTarget } from '../../hooks/useHoverTarget'
import { useLocale, useT, type Dict } from '../../i18n'
import { useWheelScroll } from '../../hooks/useWheelScroll'
import type { StatisticsData } from '../../protocol'
import { closest, dressAll, recentlyEarned, summarize, type DressedGroup } from '../../stats/achievements'
import { ROMAN } from '../../stats/catalogue'
import {
  daysTile,
  factsTile,
  filesTile,
  outputTile,
  projectRows,
  projectsSpending,
  rangeOf,
  tokenSummary,
  tokenTile,
  toolRows,
  type Range,
  type RangeKey,
  type TokenSummary,
  type TokenTile,
  type ToolRow,
} from '../../stats/compute'
import { clock, groupThousands, longDate, money, shortDate, tokenDelta, tokenAmount } from '../../stats/format'
import { drawPoster, posterName, SKIP } from '../../stats/poster'
import { AchievementChip, tierStyle } from './AchievementChip'
import { AchievementFilterSwitch, Achievements, achievementsHint, useAchievementFilter } from './Achievements'
import { Heatmap } from './Heatmap'
import { TokenCard } from './TokenCard'
import s from './stats.module.css'

/**
 * The statistics tab: every project together, for today, the last week, the last month or all time - and
 * behind it the achievements screen.
 *
 * Everything on it is arithmetic over the days the IDE keeps (see stats/compute.ts): the range switches
 * here, without a round trip. The figures arrive as one message and are asked for again while the tab
 * is open (see App), so a turn finishing shows up on the tiles within the minute.
 */

export type StatisticsView = 'overview' | 'achievements'

interface StatisticsTabProps {
  data: StatisticsData | null
  view: StatisticsView
  onView: (view: StatisticsView) => void
  /** The plugin's own version - it stands under a shared picture, see stats/poster.ts. */
  version: string
}

/**
 * The share button: whatever screen is open, drawn into a PNG and handed to the IDE, which writes it out
 * (see the saveImage message and stats/poster.ts).
 *
 * Drawing takes a moment - a screen a thousand pixels tall goes through a canvas - so the button says what
 * it is doing and then that it is done, rather than looking untouched while the file is being made.
 */
const ShareButton = ({
  screen,
  data,
  view,
  version,
}: {
  screen: RefObject<HTMLDivElement | null>
  data: StatisticsData
  view: StatisticsView
  version: string
}) => {
  const t = useT()
  const [state, setState] = useState<'idle' | 'drawing' | 'done'>('idle')

  useEffect(() => {
    if (state !== 'done') return
    const timer = setTimeout(() => setState('idle'), 2200)
    return () => clearTimeout(timer)
  }, [state])

  const share = async () => {
    const node = screen.current
    if (!node || state === 'drawing') return
    setState('drawing')
    try {
      const picture = await drawPoster(node, { byline: t.stats.posterFor(data.ide || 'JetBrains IDEs'), version, date: data.today })
      send({ type: 'saveImage', name: posterName(view === 'achievements' ? 'achievements' : 'statistics', data.today), data: picture })
      setState('done')
    } catch (error) {
      send({ type: 'trace', message: `The statistics picture could not be drawn: ${String(error)}` })
      setState('idle')
    }
  }

  return (
    <button
      type="button"
      className={s.share}
      onClick={share}
      disabled={state === 'drawing'}
      aria-label={t.stats.saveScreen}
      data-tooltip={state === 'done' ? t.stats.saved : t.stats.saveScreen}
      {...{ [SKIP]: '' }}
    >
      {state === 'done' ? (
        <svg viewBox="0 0 16 16" width="15" height="15" aria-hidden="true">
          <path d="M3.5 8.5L6.5 11.5L12.5 5" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round" />
        </svg>
      ) : (
        <svg viewBox="0 0 16 16" width="15" height="15" aria-hidden="true">
          <g fill="none" stroke="currentColor" strokeWidth="1.4" strokeLinecap="round" strokeLinejoin="round">
            <path d="M8 10.5V2.5" />
            <path d="M5 5.5L8 2.5L11 5.5" />
            <path d="M3.5 9.5v3a1 1 0 0 0 1 1h7a1 1 0 0 0 1-1v-3" />
          </g>
        </svg>
      )}
    </button>
  )
}

const RANGES: { key: RangeKey; label: (t: Dict) => string }[] = [
  { key: '1d', label: (t) => t.stats.ranges.today },
  { key: '7d', label: (t) => t.stats.ranges.week },
  { key: '30d', label: (t) => t.stats.ranges.month },
  { key: 'all', label: (t) => t.stats.ranges.all },
]

/** "today", "last 30 days", "since Aug 26, 2026" - the range in the line under the title. */
const rangeLabel = (t: Dict, locale: string, range: Range): string =>
  range.key === 'all' ? t.stats.rangeSince(longDate(range.from, locale)) : range.days === 1 ? t.stats.rangeToday : t.stats.rangeLast(range.days)

/** "TODAY", "30D", "ALL" - the same range on the first tile. */
const rangeTag = (t: Dict, range: Range): string =>
  range.key === 'all' ? t.stats.tagAll : range.days === 1 ? t.stats.tagToday : t.stats.tagDays(range.days)

export const StatisticsTab = ({ data, view, onView, version }: StatisticsTabProps) => {
  const t = useT()
  const locale = useLocale()
  const root = useRef<HTMLDivElement>(null)
  const body = useRef<HTMLDivElement>(null)
  // Today first: the figure most often looked for is the one for the day being worked.
  const [range, setRange] = useState<RangeKey>('1d')
  const [filter, setFilter] = useAchievementFilter()

  // The highlight under the pointer and the wheel both need a hand in the IDE's embedded browser - see
  // the two hooks for why.
  useHoverTarget(root)
  useWheelScroll(body)

  const groups = useMemo(() => (data ? dressAll(data.achievements, t.stats) : null), [data, t])

  return (
    <div className={s.root} ref={root}>
      {view === 'achievements' && groups ? (
        <div className={s.head}>
          <button
            type="button"
            className={s.headBack}
            aria-label={t.stats.back}
            onClick={() => onView('overview')}
            {...{ [SKIP]: '' }}
          >
            <svg viewBox="0 0 16 16" width="15" height="15" aria-hidden="true">
              <path
                d="M9.5 3.5L5 8l4.5 4.5"
                fill="none"
                stroke="currentColor"
                strokeWidth="1.5"
                strokeLinecap="round"
                strokeLinejoin="round"
              />
            </svg>
          </button>
          <div className={s.headTitles}>
            <span className={s.title}>{t.stats.achievementsTitle}</span>
            <span className={s.hint}>{achievementsHint(groups, t.stats)}</span>
          </div>
          <div className={s.headSpace} />
          {data ? <ShareButton screen={root} data={data} view={view} version={version} /> : null}
          <AchievementFilterSwitch filter={filter} onFilter={setFilter} />
        </div>
      ) : (
        <div className={s.head}>
          <div className={s.headTitles}>
            <span className={s.title}>{t.stats.title}</span>
            <span className={s.hint}>{data ? overviewHint(t, locale, data, range) : t.stats.countingUp}</span>
          </div>
          <div className={s.headSpace} />
          {data ? <ShareButton screen={root} data={data} view={view} version={version} /> : null}
          <div className={s.segments}>
            {RANGES.map((option) => (
              <button
                key={option.key}
                type="button"
                className={`${s.segment} ${range === option.key ? s.segmentOn : ''}`}
                onClick={() => setRange(option.key)}
              >
                {option.label(t)}
              </button>
            ))}
          </div>
        </div>
      )}

      <div className={s.body} ref={body}>
        {!data || !groups ? (
          <div className={s.empty}>{t.stats.countingBody}</div>
        ) : view === 'achievements' ? (
          <Achievements
            groups={groups}
            filter={filter}
            poster={{ byline: t.stats.posterFor(data.ide || 'JetBrains IDEs'), version, date: data.today }}
          />
        ) : (
          <Overview data={data} range={range} groups={groups} onAchievements={() => onView('achievements')} />
        )}
      </div>
    </div>
  )
}

/** "all 12 projects together · last 7 days" - the projects that spent tokens in the range. */
const overviewHint = (t: Dict, locale: string, data: StatisticsData, key: RangeKey): string => {
  const range = rangeOf(data, key)
  const projects = projectsSpending(data, range)
  const scope = projects === 1 ? t.stats.scopeOne : projects === 0 ? t.stats.scopeNone : t.stats.scopeAll(projects)
  return `${scope} · ${rangeLabel(t, locale, range)}`
}

// --- The overview -----------------------------------------------------------------------------

interface OverviewProps {
  data: StatisticsData
  range: RangeKey
  groups: DressedGroup[]
  onAchievements: () => void
}

const Overview = ({ data, range: key, groups, onAchievements }: OverviewProps) => {
  const t = useT()
  const locale = useLocale()
  const range = useMemo(() => rangeOf(data, key), [data, key])
  const tokens = useMemo(() => tokenTile(data, range), [data, range])
  const spent = useMemo(() => tokenSummary(data, range), [data, range])
  const days = useMemo(() => daysTile(data, range), [data, range])
  const output = useMemo(() => outputTile(data, range), [data, range])
  const tools = useMemo(() => toolRows(data, range), [data, range])
  const projects = useMemo(() => projectRows(data, range), [data, range])
  const files = useMemo(() => filesTile(data, range), [data, range])
  const facts = useMemo(() => factsTile(data, range), [data, range])
  const summary = useMemo(() => summarize(groups), [groups])
  const nearest = useMemo(() => closest(groups, t.stats), [groups, t])
  const recent = useMemo(() => recentlyEarned(groups, t.stats), [groups, t])

  const activeDots = days.dots.filter((dot) => dot.active).length
  // A single day is read differently: "a day" says nothing about one day, and "1/1" says nothing about
  // the days at work. The delta keeps the same short "vs prev" as every other range - the previous
  // stretch of one day is yesterday, and a longer word is cut off by the tile anyway (see .figureNote).
  const oneDay = key === '1d'
  const reading = data.tokensReading === true

  return (
    <>
      <div className={s.tiles}>
        <div className={s.tile}>
          <span className={`${s.label} ${s.labelAccent}`}>{t.stats.tokensLabel(rangeTag(t, range))}</span>
          <span className={s.figureRow}>
            <span className={s.figure}>{tokenAmount(tokens.tokens)}</span>
            {tokens.delta === null ? null : <span className={s.figureNote}>{t.stats.versusPrevious(tokenDelta(tokens.delta))}</span>}
          </span>
          <span className={s.foot}>{tokenFoot(t, tokens, spent, oneDay, reading)}</span>
        </div>

        <div className={s.tile}>
          <span className={`${s.label} ${s.labelOk}`}>{oneDay ? t.stats.daysInARow : t.stats.daysAtWork}</span>
          <span className={s.figureRow}>
            <span className={s.figure}>
              {oneDay ? days.streak : days.active}
              <span className={s.figureDim}>{oneDay ? t.stats.dayUnit : `/${days.total}`}</span>
            </span>
            <span className={s.figureNote}>
              {oneDay ? t.stats.best(days.best) : t.stats.streakBest(days.streak, days.best)}
            </span>
          </span>
          <div className={s.dots} data-tooltip={t.stats.dotsTip(activeDots, days.dots.length)}>
            {days.dots.map((dot, index) => (
              <span
                key={dot.date}
                className={`${s.dot} ${dot.active ? s.dotOn : ''}`}
                style={dot.active ? ({ '--dot-alpha': `${46 + index * 4}%` } as React.CSSProperties) : undefined}
                data-tooltip={dot.active ? t.stats.dotWorked(shortDate(dot.date, locale)) : t.stats.dotQuiet(shortDate(dot.date, locale))}
              />
            ))}
          </div>
        </div>

        <div className={s.tile}>
          <span className={`${s.label} ${s.labelBranch}`}>{t.stats.outputLabel}</span>
          <span className={s.figureRow}>
            <span className={s.figure}>{groupThousands(output.turns)}</span>
            <span className={s.figureNote}>
              {t.stats.outputNote(output.turns, output.sessions)}
            </span>
          </span>
          <span className={s.foot}>
            {t.stats.outputFoot(groupThousands(output.filesTouched), output.forks)}
          </span>
        </div>

        <div className={s.tile}>
          <span className={`${s.label} ${s.labelAgent}`}>{t.stats.achievementsTitle}</span>
          <span className={s.figureRow}>
            {/* The same figure the achievements screen leads with: how many are finished. */}
            <span className={s.figure}>
              {summary.completed}
              <span className={s.figureDim}>/{summary.total}</span>
            </span>
            <span className={s.figureNote}>
              <button type="button" className={s.link} onClick={onAchievements}>
                {t.stats.seeAll}
              </button>
            </span>
          </span>
          <span className={s.foot}>
            {nearest ? (
              <>
                {t.stats.next} <span className={s.footStrong}>{nearest.item.name}</span> - {nearest.remaining}
              </>
            ) : (
              t.stats.everyLineCrossed
            )}
          </span>
        </div>
      </div>

      <TokenCard data={data} range={range} />

      <div className={s.card}>
        <div className={s.labelRow}>
          <span className={s.label}>{t.stats.whenYouWork}</span>
          <span className={`${s.labelNote} ${s.labelNoteFills}`}>{t.stats.heatNote}</span>
          <span className={s.heatLegend}>
            <span>{t.stats.heatQuiet}</span>
            <span className={s.heatSwatch} style={{ background: 'rgb(var(--acc-ch-mist) / 10%)' }} />
            <span className={s.heatSwatch} style={{ background: 'rgb(var(--acc-ch-moon) / 22%)' }} />
            <span className={s.heatSwatch} style={{ background: 'rgb(var(--acc-ch-moon) / 42%)' }} />
            <span className={s.heatSwatch} style={{ background: 'rgb(var(--acc-ch-moon) / 68%)' }} />
            <span className={s.heatSwatch} style={{ background: 'var(--acc-c-moon-3)' }} />
            <span>{t.stats.heatBusy}</span>
          </span>
        </div>
        <Heatmap data={data} />
      </div>

      <div className={s.tiles}>
        <div className={s.tile} style={{ gap: 9 }}>
          <span className={s.label}>{t.stats.agentDid}</span>
          {tools.length === 0 ? <span className={s.foot}>{oneDay ? t.stats.noToolsToday : t.stats.noToolsRange}</span> : null}
          {tools.map((tool) => (
            <span key={tool.name} className={s.row}>
              <span className={s.rowName} data-tooltip={tool.name}>
                {tool.name}
              </span>
              <span className={s.bar}>
                <span className={s.barFill} style={{ width: `${Math.round(tool.share * 100)}%`, background: toolPaint(tool) }} />
              </span>
              <span className={s.rowValue}>{groupThousands(tool.count)}</span>
            </span>
          ))}
        </div>

        <div className={s.tile} style={{ gap: 9 }}>
          <span className={s.label}>{t.stats.tokensWent}</span>
          {projects.length === 0 ? (
            <span className={s.foot}>{reading ? t.stats.countingTokens : oneDay ? t.stats.noTokensToday : t.stats.noTokensRange}</span>
          ) : null}
          {projects.map((project, index) => (
            <span key={project.key} className={s.stack}>
              <span className={s.stackTop}>
                <span
                  className={`${s.stackName} ${project.current ? s.stackNameCurrent : index >= 3 ? s.stackNameDim : ''}`}
                  data-tooltip={project.name || t.stats.unnamed}
                >
                  {project.name || t.stats.unnamed}
                </span>
                <span className={s.stackValue}>{tokenAmount(project.tokens)}</span>
              </span>
              <span
                className={s.stackBar}
                style={{
                  width: `${Math.round(project.share * 100)}%`,
                  background: `rgb(var(--acc-ch-moon) / ${[85, 58, 42, 30, 20][index] ?? 20}%)`,
                }}
              />
            </span>
          ))}
        </div>

        <div className={s.tile} style={{ gap: 10 }}>
          <span className={s.label}>{t.stats.filesLabel}</span>
          <span className={s.pair}>
            <span className={s.pairAdded}>+{groupThousands(files.added)}</span>
            <span className={s.pairRemoved}>−{groupThousands(files.removed)}</span>
          </span>
          <span className={s.barSplit}>
            <span style={{ width: `${addedShare(files.added, files.removed)}%`, background: 'rgb(var(--acc-ch-mint) / 55%)' }} />
            <span style={{ width: `${100 - addedShare(files.added, files.removed)}%`, background: 'rgb(var(--acc-ch-rose-4) / 45%)' }} />
          </span>
          <span className={s.foot}>
            {t.stats.filesFoot(groupThousands(files.touched), files.refused, groupThousands(files.biggest))}
          </span>
        </div>

        <div className={s.tile} style={{ gap: 10 }}>
          <span className={s.label}>{t.stats.factsLabel}</span>
          <div className={s.facts}>
            <Fact label={t.stats.facts.sessions} value={groupThousands(facts.sessions)} />
            <Fact label={t.stats.facts.replies} value={groupThousands(facts.turns)} />
            <Fact label={t.stats.facts.forks} value={groupThousands(facts.forks)} />
            <Fact label={t.stats.facts.deepest} value={String(facts.deepestChain)} />
          </div>
          <span className={s.barSplit}>
            {facts.models.map((model, index) => (
              <span
                key={model.name}
                style={{
                  width: `${Math.round(model.share * 100)}%`,
                  background: `rgb(${MODEL_PAINT[index % MODEL_PAINT.length]} / 60%)`,
                }}
              />
            ))}
          </span>
          <span className={s.sentence}>
            {facts.models.length === 0
              ? oneDay
                ? t.stats.noRepliesToday
                : t.stats.noRepliesRange
              : `${facts.models
                  .slice(0, 3)
                  .map((model) => `${model.name} ${Math.round(model.share * 100)}%`)
                  .join(' · ')} · ${t.stats.apiPrice(money(facts.cost))}`}
          </span>
        </div>
      </div>

      <div className={s.card} style={{ padding: '11px 14px 12px' }}>
        <div className={s.labelRow}>
          <span className={s.label}>{t.stats.earnedLately}</span>
          <span className={s.labelSpace} />
          <button type="button" className={`${s.link} ${s.labelNote}`} onClick={onAchievements}>
            {t.stats.seeAll}
          </button>
        </div>
        {recent.length === 0 ? (
          <span className={s.foot}>{t.stats.nothingEarnedLately(longDate(data.today >= dayOfSince(data) ? dayOfSince(data) : data.today, locale))}</span>
        ) : (
          <div className={s.recent}>
            {recent.map((earned) => (
              <span key={`${earned.item.id}-${earned.tier}`} className={s.recentCard} style={tierStyle(earned.tier)}>
                <AchievementChip id={earned.item.id} />
                <span className={s.recentText}>
                  <span className={s.recentName}>
                    {earned.item.name}
                    {earned.item.spec.milestone ? '' : ` · ${ROMAN[earned.tier]}`}
                  </span>
                  <span className={s.recentNote} data-tooltip={earned.note}>
                    {earned.note}
                  </span>
                </span>
              </span>
            ))}
          </div>
        )}
      </div>
    </>
  )
}

/**
 * "busiest hour 08:00 · across 4 projects", "2.48B a day · in one project" - what stands under the figure
 * of tokens.
 *
 * The projects are named as a count: the list of where the tokens went, further down, says how they were
 * shared out.
 */
const tokenFoot = (t: Dict, tile: TokenTile, summary: TokenSummary, oneDay: boolean, reading: boolean): string => {
  const words = t.stats.tokenFoot
  if (tile.tokens === 0) {
    if (reading) return words.counting
    return oneDay ? words.noneToday : words.noneRange
  }

  const when = oneDay
    ? tile.busiestHour === null
      ? words.hoursUnmarked
      : words.busiestHour(clock(tile.busiestHour))
    : summary.average
      ? words.perDay(tokenAmount(summary.average.tokens))
      : words.inAll(tokenAmount(tile.tokens))
  const where = tile.projects <= 1 ? words.oneProject : words.acrossProjects(tile.projects)

  return `${when} · ${where}`
}

const dayOfSince = (data: StatisticsData): string => {
  const date = new Date(data.since)
  const pad = (value: number) => String(value).padStart(2, '0')
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}`
}

const addedShare = (added: number, removed: number): number => {
  const total = added + removed
  if (total === 0) return 50
  return Math.round((added / total) * 100)
}

const MODEL_PAINT = ['var(--acc-ch-aqua)', 'var(--acc-ch-iris)', 'var(--acc-ch-moon)', 'var(--acc-ch-sand)']

const toolPaint = (tool: ToolRow): string => {
  switch (tool.tone) {
    case 'edit':
      return tool.name === 'Write' ? 'rgb(var(--acc-ch-moon) / 45%)' : 'rgb(var(--acc-ch-moon) / 70%)'
    case 'command':
      return 'rgb(var(--acc-ch-sand) / 65%)'
    case 'agent':
      return 'rgb(var(--acc-ch-iris) / 60%)'
    case 'mcp':
      return 'rgb(var(--acc-ch-aqua) / 60%)'
    default:
      return tool.name === 'Read' ? 'rgb(var(--acc-ch-mist) / 45%)' : 'rgb(var(--acc-ch-mist) / 38%)'
  }
}

const Fact = ({ label, value }: { label: string; value: string }) => (
  <span className={s.fact}>
    <span className={s.factLabel}>{label}</span>
    <span className={s.factValue}>{value}</span>
  </span>
)
