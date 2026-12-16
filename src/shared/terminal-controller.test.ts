import { describe, expect, test } from 'vitest'
import { resolveTerminalClientRole, resolveTerminalController } from '#/shared/terminal-controller.ts'

describe('shared terminal controller helpers', () => {
  test('resolves controller, viewer, and unowned attachment roles', () => {
    expect(resolveTerminalClientRole(null, 'client_a')).toBe('unowned')
    expect(resolveTerminalClientRole({ clientId: 'client_a', status: 'connected' }, 'client_a')).toBe('controller')
    expect(resolveTerminalClientRole({ clientId: 'client_a', status: 'connected' }, 'client_b')).toBe('viewer')
  })

  test('resolves controller view model with controller status fallback', () => {
    expect(resolveTerminalController(null, 'client_a')).toEqual({
      role: 'unowned',
      controllerStatus: 'none',
    })
    expect(resolveTerminalController({ clientId: 'client_a', status: 'connected' }, 'client_b')).toEqual({
      role: 'viewer',
      controllerStatus: 'connected',
    })
  })
})
