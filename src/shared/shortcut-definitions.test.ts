import { describe, expect, test } from 'vitest'
import { matchClientKeyboardShortcut } from '#/shared/shortcut-definitions.ts'

describe('shortcut definitions', () => {
  test('distinguishes pull and push by the Shift modifier', () => {
    expect(matchClientKeyboardShortcut({ key: 'p', code: 'KeyP', shiftKey: false })).toBe('pull')
    expect(matchClientKeyboardShortcut({ key: 'P', code: 'KeyP', shiftKey: true })).toBe('push')
  })

  test('matches client navigation and app shortcuts from keyboard input', () => {
    expect(matchClientKeyboardShortcut({ key: 'j', code: 'KeyJ', shiftKey: false })).toBe('next-branch')
    expect(matchClientKeyboardShortcut({ key: 'ArrowLeft', code: 'ArrowLeft', shiftKey: false })).toBe(
      'prev-workspace-pane-tab',
    )
    expect(matchClientKeyboardShortcut({ key: 'Enter', code: 'Enter', shiftKey: false })).toBeNull()
    expect(matchClientKeyboardShortcut({ key: '?', code: 'Slash', shiftKey: true })).toBe('show-help')
    expect(matchClientKeyboardShortcut({ key: 'Escape', code: 'Escape', shiftKey: false })).toBe('dismiss')
  })
})
