export const NAV_PANEL_MIN_WIDTH = 300
export const NAV_PANEL_MAX_WIDTH = 720
export const NAV_PANEL_STANDARD_WIDTH = 420
export const NAV_PANEL_WIDE_WIDTH = 640
export const NAV_PANEL_WIDE_THRESHOLD = Math.round(
  (NAV_PANEL_STANDARD_WIDTH + NAV_PANEL_WIDE_WIDTH) / 2,
)

export const DEFAULT_NAV_PANEL_WIDTH_STORAGE_KEY = 'si-nav-panel-width'

export const NAV_PANEL_STORAGE_KEYS = {
  user: {
    width: 'si-userpanel-width',
    legacyWide: 'si-userpanel-wide',
  },
  tool: {
    width: 'si-toolpanel-width',
    legacyWide: 'si-toolpanel-wide',
  },
  outline: {
    width: 'si-outline-panel-width',
    legacyWide: 'si-outline-panel-wide',
  },
} as const

export type NavPanelMode = 'docked' | 'floating'

export interface StorageLike {
  getItem(key: string): string | null
  setItem(key: string, value: string): void
}

export interface NavPanelWidthStorageOptions {
  legacyWideKey?: string
  storage?: StorageLike | null
}

function getDefaultStorage(): StorageLike | null {
  try {
    if (typeof globalThis !== 'undefined' && 'localStorage' in globalThis && globalThis.localStorage) {
      return globalThis.localStorage
    }
  } catch {
    // Ignore SecurityError or unavailable storage environments.
  }
  return null
}

function resolveStorage(options?: NavPanelWidthStorageOptions): StorageLike | null {
  if (options && 'storage' in options) {
    return options.storage ?? null
  }
  return getDefaultStorage()
}

/**
 * Clamp a navigation panel width into the supported `[300, 720]` px range.
 * Non-finite inputs fall back to the standard 420px width.
 */
export function clampNavPanelWidth(width: number): number {
  if (!Number.isFinite(width)) return NAV_PANEL_STANDARD_WIDTH
  return Math.round(Math.min(NAV_PANEL_MAX_WIDTH, Math.max(NAV_PANEL_MIN_WIDTH, width)))
}

/**
 * Determine whether a custom or preset width should present the panel header
 * width toggle in its "wide" state (offering a return to standard width).
 */
export function isNavPanelWide(width: number): boolean {
  return clampNavPanelWidth(width) >= NAV_PANEL_WIDE_THRESHOLD
}

/**
 * Compute the next preset width when clicking the Widen / Standard toggle button.
 */
export function toggleNavPanelPresetWidth(currentWidth: number): number {
  return isNavPanelWide(currentWidth) ? NAV_PANEL_STANDARD_WIDTH : NAV_PANEL_WIDE_WIDTH
}

/**
 * Compute the new width while dragging the panel's left-edge resize handle.
 * Moving the pointer left decreases `currentClientX` and widens the right-side panel.
 */
export function computeResizedNavPanelWidth(
  startWidth: number,
  startClientX: number,
  currentClientX: number,
): number {
  if (!Number.isFinite(startWidth) || !Number.isFinite(startClientX) || !Number.isFinite(currentClientX)) {
    return clampNavPanelWidth(startWidth)
  }
  return clampNavPanelWidth(startWidth + (startClientX - currentClientX))
}

/**
 * Read persisted navigation panel width from storage, with fallback to the
 * legacy `*-wide` boolean flag and finally to `NAV_PANEL_STANDARD_WIDTH`.
 */
export function readNavPanelWidth(
  storageKey = DEFAULT_NAV_PANEL_WIDTH_STORAGE_KEY,
  options?: NavPanelWidthStorageOptions,
): number {
  const store = resolveStorage(options)
  if (!store) return NAV_PANEL_STANDARD_WIDTH

  try {
    const raw = store.getItem(storageKey)
    if (raw !== null && raw.trim() !== '') {
      const parsed = Number(raw)
      if (Number.isFinite(parsed)) {
        return clampNavPanelWidth(parsed)
      }
    }
    if (options?.legacyWideKey) {
      if (store.getItem(options.legacyWideKey) === '1') {
        return NAV_PANEL_WIDE_WIDTH
      }
    }
  } catch {
    // Ignore corrupted or throwing storage backends.
  }

  return NAV_PANEL_STANDARD_WIDTH
}

/**
 * Persist a clamped navigation panel width to storage and keep the optional
 * legacy `*-wide` flag synchronized. Returns the clamped pixel width.
 */
export function writeNavPanelWidth(
  storageKey = DEFAULT_NAV_PANEL_WIDTH_STORAGE_KEY,
  width: number = NAV_PANEL_STANDARD_WIDTH,
  options?: NavPanelWidthStorageOptions,
): number {
  const clamped = clampNavPanelWidth(width)
  const store = resolveStorage(options)
  if (store) {
    try {
      store.setItem(storageKey, String(clamped))
      if (options?.legacyWideKey) {
        store.setItem(options.legacyWideKey, isNavPanelWide(clamped) ? '1' : '0')
      }
    } catch {
      // Ignore storage quota / security errors.
    }
  }
  return clamped
}

/**
 * Resolve layout mode from the panel's pinned state.
 * Pinned panels dock side-by-side in the flex row; unpinned panels float over the right edge.
 */
export function resolveNavPanelMode(pinned: boolean): NavPanelMode {
  return pinned ? 'docked' : 'floating'
}

/**
 * Compute the right-side overlay inset that floating terminal controls need
 * to clear an open navigation panel.
 * Returns `0` when the panel is closed or docked side-by-side (`pinned === true`),
 * and `panelWidth` when the panel is open as a floating overlay.
 */
export function computeTerminalOverlayInset(
  panelOpen: boolean,
  pinned: boolean,
  panelWidth: number,
): number {
  if (!panelOpen || pinned) return 0
  if (!Number.isFinite(panelWidth) || panelWidth <= 0) return 0
  return panelWidth
}

/**
 * Shared Tailwind class string for the navigation panel `<aside>` container.
 * Docked (`pinned === true`) renders as a flex-row split pane with no overlay shadow;
 * floating (`pinned === false`) overlays the terminal's right edge.
 */
export function navPanelContainerClass(pinned: boolean): string {
  if (pinned) {
    return 'relative flex h-full flex-shrink-0 max-w-[55%] flex-col border-l border-[var(--border-default)] bg-[var(--bg-surface)]'
  }
  return 'absolute inset-y-0 right-0 z-10 flex max-w-[calc(100%-24px)] flex-col border-l border-[var(--border-default)] bg-[var(--bg-surface)] shadow-[-8px_0_24px_rgba(0,0,0,0.35)]'
}
