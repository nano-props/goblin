// @vitest-environment jsdom

import { afterEach, beforeEach, expect, test, vi } from 'vitest'
import { mockFetch } from '#/test-utils/fetch-mock.ts'
import { useFakeTimers } from '#/test-utils/timers.ts'
import { waitForMicrotaskCondition } from '#/test-utils/microtasks.ts'
import regularFontUrl from '#/web/assets/fonts/MapleMono-NF-CN-Regular.woff2?url'
import boldFontUrl from '#/web/assets/fonts/MapleMono-NF-CN-Bold.woff2?url'

const addFont = vi.fn()
const decode = vi.fn<() => Promise<object>>()
const createFont = vi.fn(
  class {
    load = decode
  },
)
const match = vi.fn()
const put = vi.fn()
const openCache = vi.fn()
const originalFonts = Object.getOwnPropertyDescriptor(document, 'fonts')
let loadTerminalFont: () => Promise<void>

beforeEach(async () => {
  // Reset the document-lifetime shared load for each test.
  vi.resetModules()
  vi.stubEnv('DEV', false)
  const font = await import('#/web/terminal/components/terminal-font.ts')
  loadTerminalFont = font.loadTerminalFont
  openCache.mockResolvedValue({ match, put })
  match.mockImplementation(async (url: string) => (url === boldFontUrl ? fontResponse() : undefined))
  decode.mockResolvedValue({})
  vi.stubGlobal('caches', { open: openCache })
  vi.stubGlobal('FontFace', createFont)
  Object.defineProperty(document, 'fonts', { configurable: true, value: { add: addFont } })
})

afterEach(() => {
  vi.unstubAllEnvs()
  vi.unstubAllGlobals()
  if (originalFonts) Object.defineProperty(document, 'fonts', originalFonts)
  else Reflect.deleteProperty(document, 'fonts')
})

function waitForBold(): Promise<void> {
  return vi.waitFor(() => expect(addFont).toHaveBeenCalledTimes(2))
}

function fontResponse(): Response {
  return new Response(new Uint8Array([1]))
}

test('requests fresh font bytes without using persistent caches in development', async () => {
  vi.stubEnv('DEV', true)
  const fetchFont = mockFetch(fontResponse)

  await expect(loadTerminalFont()).resolves.toBeUndefined()
  await expect(loadTerminalFont()).resolves.toBeUndefined()

  await waitForBold()
  expect(fetchFont.mock.calls).toEqual([
    [regularFontUrl, { cache: 'no-store', signal: expect.any(AbortSignal) }],
    [boldFontUrl, { cache: 'no-store', signal: expect.any(AbortSignal) }],
  ])
  expect(openCache).not.toHaveBeenCalled()
})

test('registers cached Regular and Bold faces without downloading them', async () => {
  match.mockResolvedValueOnce(fontResponse())
  const fetchFont = mockFetch()

  await expect(loadTerminalFont()).resolves.toBeUndefined()

  await waitForBold()
  expect(openCache).toHaveBeenCalledWith('goblin-fonts')
  expect(match.mock.calls).toEqual([[regularFontUrl], [boldFontUrl]])
  expect(createFont.mock.calls).toEqual([
    ['Goblin Mono', expect.any(ArrayBuffer), { weight: '400', style: 'normal' }],
    ['Goblin Mono', expect.any(ArrayBuffer), { weight: '700', style: 'normal' }],
  ])
  expect(fetchFont).not.toHaveBeenCalled()
})

test('preload and open share one download and wait for the font to decode', async () => {
  const pendingDecode = Promise.withResolvers<object>()
  decode.mockReturnValueOnce(pendingDecode.promise)
  const fetchFont = mockFetch(fontResponse)
  put.mockReturnValueOnce(new Promise<void>(() => {}))

  const preload = loadTerminalFont()
  const open = loadTerminalFont()
  await waitForMicrotaskCondition(() => decode.mock.calls.length === 1, 100)
  expect(preload).toBe(open)
  expect(addFont).not.toHaveBeenCalled()
  expect(put).not.toHaveBeenCalled()

  pendingDecode.resolve({})
  await expect(open).resolves.toBeUndefined()
  await expect(loadTerminalFont()).resolves.toBeUndefined()
  expect(fetchFont).toHaveBeenCalledExactlyOnceWith(regularFontUrl, {
    cache: 'default',
    signal: expect.any(AbortSignal),
  })
  expect(put).toHaveBeenCalledExactlyOnceWith(regularFontUrl, expect.any(Response))
  await waitForBold()
})

test('stores Bold separately without making Regular wait for the Bold download', async () => {
  match.mockResolvedValue(undefined)
  const pendingBold = Promise.withResolvers<Response>()
  const fetchFont = mockFetch(fontResponse)
  fetchFont.mockResolvedValueOnce(fontResponse()).mockReturnValueOnce(pendingBold.promise)

  await expect(loadTerminalFont()).resolves.toBeUndefined()
  expect(addFont).toHaveBeenCalledOnce()
  expect(put).toHaveBeenCalledExactlyOnceWith(regularFontUrl, expect.any(Response))

  pendingBold.resolve(fontResponse())
  await waitForBold()
  expect(fetchFont.mock.calls.map(([url]) => url)).toEqual([regularFontUrl, boldFontUrl])
  expect(put.mock.calls).toEqual([
    [regularFontUrl, expect.any(Response)],
    [boldFontUrl, expect.any(Response)],
  ])
})

test('logs a Bold preload failure and keeps Regular ready', async () => {
  match.mockResolvedValue(undefined)
  const { terminalLog } = await import('#/web/logger.ts')
  const warn = vi.spyOn(terminalLog, 'warn')
  const fetchFont = mockFetch(fontResponse)
  fetchFont.mockResolvedValueOnce(fontResponse()).mockResolvedValueOnce(new Response(null, { status: 404 }))

  await expect(loadTerminalFont()).resolves.toBeUndefined()
  await vi.waitFor(() => expect(warn).toHaveBeenCalledOnce())
  await expect(loadTerminalFont()).resolves.toBeUndefined()

  expect(warn).toHaveBeenCalledWith('terminal bold font preload failed', { error: expect.any(Error) })
  expect(fetchFont.mock.calls.map(([url]) => url)).toEqual([regularFontUrl, boldFontUrl])
  expect(put).toHaveBeenCalledExactlyOnceWith(regularFontUrl, expect.any(Response))
  expect(addFont).toHaveBeenCalledOnce()
})

test('downloads the font if Cache Storage is inaccessible', async () => {
  openCache.mockRejectedValueOnce(new Error('Cache inaccessible'))
  const fetchFont = mockFetch(fontResponse)

  await expect(loadTerminalFont()).resolves.toBeUndefined()

  await waitForBold()
  expect(fetchFont).toHaveBeenCalledOnce()
  expect(put).not.toHaveBeenCalled()
})

test.each(['open', 'match'])('falls back to HTTP when the cache %s hangs', async (operation) => {
  useFakeTimers()
  const cacheOperation = operation === 'open' ? openCache : match
  const lateResult = Promise.withResolvers<unknown>()
  cacheOperation.mockReturnValueOnce(lateResult.promise)
  const fetchFont = mockFetch(fontResponse)
  const load = loadTerminalFont()

  await vi.advanceTimersByTimeAsync(999)
  expect(cacheOperation).toHaveBeenCalledOnce()
  expect(fetchFont).not.toHaveBeenCalled()

  await vi.advanceTimersByTimeAsync(1)
  expect(fetchFont).toHaveBeenCalledExactlyOnceWith(regularFontUrl, {
    cache: 'default',
    signal: expect.any(AbortSignal),
  })
  await expect(load).resolves.toBeUndefined()
  await waitForBold()

  const lateMatch = vi.fn()
  lateResult.resolve(operation === 'open' ? { match: lateMatch, put } : fontResponse())
  await vi.advanceTimersByTimeAsync(0)
  expect(lateMatch).not.toHaveBeenCalled()
  expect(createFont).toHaveBeenCalledTimes(2)
})

test('replaces an unreadable cached font with a valid download', async () => {
  match.mockResolvedValueOnce(fontResponse())
  decode.mockRejectedValueOnce(new Error('Invalid font bytes'))
  const fetchFont = mockFetch(fontResponse)

  await expect(loadTerminalFont()).resolves.toBeUndefined()

  expect(fetchFont).toHaveBeenCalledOnce()
  await waitForBold()
  expect(put).toHaveBeenCalledExactlyOnceWith(regularFontUrl, expect.any(Response))
})

test('keeps the registered font usable when the browser rejects the cache write', async () => {
  mockFetch(fontResponse)
  put.mockRejectedValueOnce(new Error('Cache quota exceeded'))

  await expect(loadTerminalFont()).resolves.toBeUndefined()
  await expect(loadTerminalFont()).resolves.toBeUndefined()

  await waitForBold()
})

test('times out a stalled request, aborts it, and lets a later attempt succeed', async () => {
  useFakeTimers()
  const fetchFont = mockFetch(fontResponse)
  fetchFont.mockReturnValueOnce(new Promise<Response>(() => {}))
  const failure = expect(loadTerminalFont()).rejects.toMatchObject({ messageKey: 'terminal.font-load-timeout' })

  await vi.advanceTimersByTimeAsync(29_999)
  expect(fetchFont.mock.calls[0]?.[1]?.signal?.aborted).toBe(false)
  await vi.advanceTimersByTimeAsync(1)
  await failure

  expect(fetchFont.mock.calls[0]?.[1]?.signal?.aborted).toBe(true)
  expect(addFont).not.toHaveBeenCalled()
  await expect(loadTerminalFont()).resolves.toBeUndefined()
  await waitForBold()
  expect(fetchFont).toHaveBeenCalledTimes(2)
})

test('does not register or cache a font that finishes decoding after its deadline', async () => {
  useFakeTimers()
  mockFetch(fontResponse)
  const pendingDecode = Promise.withResolvers<object>()
  decode.mockReturnValueOnce(pendingDecode.promise)
  const failure = expect(loadTerminalFont()).rejects.toMatchObject({ messageKey: 'terminal.font-load-timeout' })
  await waitForMicrotaskCondition(() => decode.mock.calls.length === 1, 100)
  await vi.advanceTimersByTimeAsync(30_000)
  await failure

  pendingDecode.resolve({})
  await vi.advanceTimersByTimeAsync(0)

  expect(addFont).not.toHaveBeenCalled()
  expect(put).not.toHaveBeenCalled()
})

test('reports HTTP failures and permits an explicit retry', async () => {
  const fetchFont = mockFetch(fontResponse)
  fetchFont.mockReturnValueOnce(new Response(null, { status: 404 }))

  await expect(loadTerminalFont()).rejects.toMatchObject({ messageKey: 'terminal.font-load-failed' })
  expect(put).not.toHaveBeenCalled()
  await expect(loadTerminalFont()).resolves.toBeUndefined()
  await waitForBold()
})
