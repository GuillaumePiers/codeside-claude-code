/**
 * The model's searches under way, by the request's number, and which of them were taken back. A cancel
 * names a request, which exists before its process does (the index is refreshed and the corpus written
 * first): a cancel in that gap must keep the run from ever starting, and a process that arrives after
 * it is stopped on arrival. Ported from AiRuns.kt.
 */
export class AiRuns<H> {
  private readonly runs = new Map<string, { handle?: H; cancelled: boolean }>()

  constructor(private readonly stop: (handle: H) => void) {}

  get size(): number {
    return this.runs.size
  }

  /** A request has been asked: from here on a cancel naming it means something. */
  asked(id: string): void {
    this.runs.set(id, { cancelled: false })
  }

  /** The run has a process now; stopped on the spot when it was taken back meanwhile or already forgotten. */
  started(id: string, handle: H): void {
    const run = this.runs.get(id)
    if (!run) {
      this.stop(handle)
      return
    }
    run.handle = handle
    if (run.cancelled) this.stop(handle)
  }

  /** The person pressed Cancel. Whether anybody was still working on it. */
  cancel(id: string): boolean {
    const run = this.runs.get(id)
    if (!run) return false
    run.cancelled = true
    if (run.handle !== undefined) this.stop(run.handle)
    return true
  }

  /** Every run stopped and forgotten - the panel is going away. */
  stopAll(): void {
    for (const run of this.runs.values()) {
      run.cancelled = true
      if (run.handle !== undefined) this.stop(run.handle)
    }
    this.runs.clear()
  }

  isCancelled(id: string): boolean {
    return this.runs.get(id)?.cancelled ?? true
  }

  /** The run is over, however it ended. Whether it had been taken back: then its outcome is nobody's news. */
  finished(id: string): boolean {
    const run = this.runs.get(id)
    if (!run) return true
    this.runs.delete(id)
    return run.cancelled
  }
}
