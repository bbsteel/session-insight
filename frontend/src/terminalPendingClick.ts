// Stale-safe async validation & pending-click coordinator (P1.3) and bottom
// sticky user-message bar occlusion policy. Kept DOM-free so headless Node
// unit scripts can exercise concurrency, staleness, and viewport edge cases.

export type InteractionValidationState = 'pending' | boolean

/**
 * Right-edge horizontal clearance reserved by the bottom sticky next-user bar
 * so it never collides with `follow-fab` (`right: 12px`, ~80-100px wide) on
 * live sessions.
 */
export const STICKY_NEXT_BAR_RIGHT_CLEARANCE_PX = 132

export interface TerminalPendingClickCoordinatorOptions<TEntry> {
  validityMap?: Map<TEntry, InteractionValidationState>
  validationPromises?: Map<TEntry, Promise<boolean>>
}

export interface ActivateAfterValidationParams<TEntry> {
  entry: TEntry
  validate: () => Promise<boolean> | boolean
  onSettled?: (ok: boolean) => void
  onActivate: () => void
}

export interface TerminalPendingClickCoordinator<TEntry> {
  readonly validityMap: Map<TEntry, InteractionValidationState>
  readonly validationPromises: Map<TEntry, Promise<boolean>>
  getClickActivationGen: () => number
  isDisposed: () => boolean
  getValidity: (entry: TEntry) => InteractionValidationState | undefined
  ensureValidation: (
    entry: TEntry,
    validate: () => Promise<boolean> | boolean,
    onSettled?: (ok: boolean) => void,
  ) => Promise<boolean>
  invalidatePendingClick: () => number
  clearValidationCache: () => void
  activateAfterValidation: (params: ActivateAfterValidationParams<TEntry>) => Promise<boolean>
  dispose: () => void
}

export function createTerminalPendingClickCoordinator<TEntry>(
  options: TerminalPendingClickCoordinatorOptions<TEntry> = {},
): TerminalPendingClickCoordinator<TEntry> {
  const validityMap = options.validityMap ?? new Map<TEntry, InteractionValidationState>()
  const validationPromises = options.validationPromises ?? new Map<TEntry, Promise<boolean>>()
  let clickActivationGen = 0
  let cacheEpoch = 0
  let disposed = false

  const invalidatePendingClick = (): number => {
    clickActivationGen += 1
    return clickActivationGen
  }

  const clearValidationCache = (): void => {
    cacheEpoch += 1
    clickActivationGen += 1
    validityMap.clear()
    validationPromises.clear()
  }

  const ensureValidation = (
    entry: TEntry,
    validate: () => Promise<boolean> | boolean,
    onSettled?: (ok: boolean) => void,
  ): Promise<boolean> => {
    if (disposed) return Promise.resolve(false)

    const cached = validityMap.get(entry)
    if (cached === true) return Promise.resolve(true)
    if (cached === false) return Promise.resolve(false)

    const inFlight = validationPromises.get(entry)
    if (inFlight) return inFlight

    const epoch = cacheEpoch
    validityMap.set(entry, 'pending')

    let rawResult: Promise<boolean> | boolean
    try {
      rawResult = validate()
    } catch {
      rawResult = false
    }

    const promise = Promise.resolve(rawResult)
      .then(Boolean, () => false)
      .then(ok => {
        if (disposed || epoch !== cacheEpoch || validationPromises.get(entry) !== promise) {
          return false
        }
        validationPromises.delete(entry)
        validityMap.set(entry, ok)
        onSettled?.(ok)
        return ok
      })

    validationPromises.set(entry, promise)
    return promise
  }

  const activateAfterValidation = async ({
    entry,
    validate,
    onSettled,
    onActivate,
  }: ActivateAfterValidationParams<TEntry>): Promise<boolean> => {
    if (disposed) return false
    const gen = invalidatePendingClick()
    const ok = await ensureValidation(entry, validate, onSettled)
    if (disposed || !ok || gen !== clickActivationGen) {
      return false
    }
    onActivate()
    return true
  }

  const dispose = (): void => {
    disposed = true
    cacheEpoch += 1
    clickActivationGen += 1
    validityMap.clear()
    validationPromises.clear()
  }

  return {
    validityMap,
    validationPromises,
    getClickActivationGen: () => clickActivationGen,
    isDisposed: () => disposed,
    getValidity: (entry: TEntry) => validityMap.get(entry),
    ensureValidation,
    invalidatePendingClick,
    clearValidationCache,
    activateAfterValidation,
    dispose,
  }
}

export interface BottomStickyBarVisibilityParams {
  hasNextUser: boolean
  viewportY: number
  baseY: number
  rows: number
  progressMarkerLine: number | null
}

/**
 * Determine whether the bottom sticky next-user bar should be displayed.
 *
 * Hides the bar when:
 * 1. There is no next user message to offer.
 * 2. The viewport is already at the bottom (`viewportY >= baseY`), keeping the
 *    bottom terminal output row unobstructed.
 * 3. The live progress row (`progressMarker`) is active and currently visible
 *    within `[viewportY, viewportY + rows - 1]`.
 */
export function shouldShowBottomStickyNextBar({
  hasNextUser,
  viewportY,
  baseY,
  rows,
  progressMarkerLine,
}: BottomStickyBarVisibilityParams): boolean {
  if (!hasNextUser) return false
  if (viewportY >= baseY) return false
  if (
    progressMarkerLine !== null
    && rows > 0
    && progressMarkerLine >= viewportY
    && progressMarkerLine <= viewportY + rows - 1
  ) {
    return false
  }
  return true
}
