import type { ITerminalInitOnlyOptions, ITerminalOptions } from '@xterm/xterm'

/**
 * Set terminal sizing at xterm creation so the cell metrics stay stable
 * for the lifetime of the view.
 */
export const TERMINAL_FONT_SIZE = 14
export const TERMINAL_FONT_NAME = 'Goblin Mono'
export const TERMINAL_LINE_HEIGHT = 1
export const TERMINAL_SCROLLBACK_ROWS = 10_000

export function createTerminalSizingOptions(): ITerminalOptions & ITerminalInitOnlyOptions {
  return {
    allowProposedApi: true,
    fontFamily: `'${TERMINAL_FONT_NAME}', monospace`,
    fontSize: TERMINAL_FONT_SIZE,
    lineHeight: TERMINAL_LINE_HEIGHT,
    rescaleOverlappingGlyphs: true,
    scrollback: TERMINAL_SCROLLBACK_ROWS,
  }
}
