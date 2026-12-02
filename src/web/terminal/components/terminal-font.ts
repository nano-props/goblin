import regularFontUrl from '#/web/assets/fonts/MapleMono-NF-CN-Regular.woff2?url'
import boldFontUrl from '#/web/assets/fonts/MapleMono-NF-CN-Bold.woff2?url'
import { createTimeoutAbortController, waitForPromiseWithSignal } from '#/web/lib/abort.ts'
import { terminalLog } from '#/web/logger.ts'
import { TERMINAL_FONT_NAME } from '#/web/terminal/components/terminal-geometry.ts'

// Production URLs include a content hash, so old entries cannot serve a new font version.
// Keep retention under browser control so older open pages can still use their cached asset.
const TERMINAL_FONT_CACHE = 'goblin-fonts'
const CACHE_READ_TIMEOUT_MS = 1_000
const TERMINAL_FONT_TIMEOUT_MS = 30_000

let regularFontLoad: Promise<void> | undefined

export class TerminalFontLoadError extends Error {
  constructor(messageKey: 'terminal.font-load-failed' | 'terminal.font-load-timeout', options: ErrorOptions) {
    super(messageKey, options)
    this.name = 'TerminalFontLoadError'
    this.messageKey = messageKey
  }

  readonly messageKey: 'terminal.font-load-failed' | 'terminal.font-load-timeout'
}

export function loadTerminalFont(): Promise<void> {
  return (regularFontLoad ??= loadRegularFont())
}

async function loadRegularFont(): Promise<void> {
  try {
    await registerTerminalFont(regularFontUrl, '400')
  } catch (error) {
    regularFontLoad = undefined
    throw error
  }

  void registerTerminalFont(boldFontUrl, '700').catch((error: unknown) => {
    terminalLog.warn('terminal bold font preload failed', { error })
  })
}

async function registerTerminalFont(url: string, weight: '400' | '700'): Promise<void> {
  const timeout = createTimeoutAbortController(TERMINAL_FONT_TIMEOUT_MS, 'Terminal font load timed out')
  try {
    const face = await waitForPromiseWithSignal(readTerminalFont(url, weight, timeout.signal), timeout.signal)
    timeout.signal.throwIfAborted()
    document.fonts.add(face)
  } catch (cause) {
    const messageKey = timeout.signal.aborted ? 'terminal.font-load-timeout' : 'terminal.font-load-failed'
    throw new TerminalFontLoadError(messageKey, { cause })
  } finally {
    timeout.dispose()
  }
}

async function readTerminalFont(url: string, weight: '400' | '700', signal: AbortSignal): Promise<FontFace> {
  let cache: Cache | undefined
  if (!import.meta.env.DEV) {
    const timeout = createTimeoutAbortController(CACHE_READ_TIMEOUT_MS, 'Terminal font cache read timed out')
    const cacheSignal = AbortSignal.any([signal, timeout.signal])
    try {
      cache = await waitForPromiseWithSignal(caches.open(TERMINAL_FONT_CACHE), cacheSignal)
      const cachedResponse = await waitForPromiseWithSignal(cache.match(url), cacheSignal)
      if (cachedResponse) {
        return await waitForPromiseWithSignal(decodeFont(cachedResponse, weight, cacheSignal), cacheSignal)
      }
    } catch {
      // Leave time to load the deployed font when the optional cache stalls or fails.
    } finally {
      timeout.dispose()
    }
  }

  signal.throwIfAborted()
  const response = await fetch(url, { signal, cache: import.meta.env.DEV ? 'no-store' : 'default' })
  if (!response.ok) throw new Error(`Terminal font request returned HTTP ${response.status}`)

  const face = await decodeFont(cache ? response.clone() : response, weight, signal)
  signal.throwIfAborted()
  if (cache) void storeFont(cache, url, response)
  return face
}

async function decodeFont(response: Response, weight: '400' | '700', signal: AbortSignal): Promise<FontFace> {
  const bytes = await response.arrayBuffer()
  signal.throwIfAborted()
  return new FontFace(TERMINAL_FONT_NAME, bytes, { weight, style: 'normal' }).load()
}

async function storeFont(cache: Cache, url: string, response: Response): Promise<void> {
  try {
    await cache.put(url, response)
  } catch {
    // Persistence is optional once a usable font has been downloaded.
  }
}
