import { TERMINAL_FONT_FAMILY, TERMINAL_FONT_SIZE } from '#/web/terminal/components/terminal-geometry.ts'

export function preloadTerminalFont(weight: 'normal' | 'bold' = 'normal'): Promise<void> {
  if (!document.fonts) return Promise.resolve()
  const spec = `${weight} ${TERMINAL_FONT_SIZE}px ${TERMINAL_FONT_FAMILY}`
  if (document.fonts.check(spec)) return Promise.resolve()
  return document.fonts
    .load(spec)
    .then(() => {})
    .catch(() => {})
}
