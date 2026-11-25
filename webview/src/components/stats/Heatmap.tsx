import { useEffect, useMemo, useRef, useState } from 'react'
import { useLocale, useT, type Dict } from '../../i18n'
import type { StatisticsData } from '../../protocol'
import { HEAT_WEEKS, heatMap, type WorkPattern } from '../../stats/compute'
import { clock, shortDate, tokenAmount, weekdayName } from '../../stats/format'
import s from './stats.module.css'

/**
 * The calendar of working days: a column a week, a cell a day, the paint by the tokens the day took.
 *
 * The grid fills from the right-hand edge (see .heatScroll): the newest week always stands against the
 * right side, and it is the oldest that leaves the view when the panel narrows - as far back as the
 * panel is wide, and no scrolling to reach this week.
 *
 * Which is why the number of columns is measured rather than fixed: a year of weeks is about nine hundred
 * pixels, and in a panel pulled wider than that a fixed year would end in the middle of the card with
 * blank space beside it. The card asks for as many weeks as its own width can hold, never fewer than a
 * year - a page-wide picture of this tab is drawn at nine hundred pixels whatever the panel's width (see
 * stats/poster.ts), and it is drawn from a clone of these very nodes.
 */

interface HeatmapProps {
  data: StatisticsData
}

const DAY_LABELS = [0, null, 2, null, 4, null, 6]

/** The cell and the gap between cells as .heatGrid draws them - the column count is figured from both. */
const CELL_PX = 14
const GAP_PX = 4

export const Heatmap = ({ data }: HeatmapProps) => {
  const t = useT()
  const locale = useLocale()
  const scroll = useRef<HTMLDivElement | null>(null)
  const [weeks, setWeeks] = useState(HEAT_WEEKS)

  useEffect(() => {
    const element = scroll.current
    if (!element) return

    // Rounded up rather than down: a column half a cell wide at the left edge is hidden under the mask
    // anyway, whereas a column short leaves bare card against the right one.
    const measure = () => {
      const fits = Math.ceil((element.clientWidth + GAP_PX) / (CELL_PX + GAP_PX))
      setWeeks(Math.max(HEAT_WEEKS, fits))
    }

    measure()
    const observer = new ResizeObserver(measure)
    observer.observe(element)
    return () => observer.disconnect()
  }, [])

  const heat = useMemo(() => heatMap(data, weeks), [data, weeks])

  return (
    <>
      <div className={s.heat}>
        <div className={s.heatDays}>
          {DAY_LABELS.map((day, index) => (
            <span key={index}>{day === null ? '' : weekdayName(day, locale)}</span>
          ))}
        </div>
        <div className={s.heatScroll} ref={scroll}>
          <div className={s.heatGrid}>
            {heat.weeks.flatMap((week) =>
              week.map((cell) => (
                <span
                  key={cell.date}
                  className={`${s.heatCell} ${cell.ahead ? s.heatCellAhead : ''}`}
                  data-level={cell.ahead ? undefined : cell.level}
                  data-tooltip={
                    cell.ahead
                      ? undefined
                      : cell.tokens === 0
                        ? t.stats.heatNothing(shortDate(cell.date, locale))
                        : t.stats.heatTokens(shortDate(cell.date, locale), tokenAmount(cell.tokens))
                  }
                />
              )),
            )}
          </div>
        </div>
      </div>
      <span className={s.sentence}>{workWords(t, locale, heat.pattern)}</span>
    </>
  )
}

/** "Most of your work lands Tue–Thu, between 10:00 and 13:00." */
const workWords = (t: Dict, locale: string, pattern: WorkPattern | null): string => {
  if (!pattern) return t.stats.workEmpty
  const days =
    pattern.fromDay === pattern.toDay
      ? weekdayName(pattern.fromDay, locale)
      : `${weekdayName(pattern.fromDay, locale)}–${weekdayName(pattern.toDay, locale)}`
  return t.stats.workLands(days, clock(pattern.fromHour), clock(pattern.toHour))
}
