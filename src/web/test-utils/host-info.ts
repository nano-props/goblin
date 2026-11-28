// Component harnesses mount below the entrypoint's host hydration boundary.
import { hostInfoStore } from '#/web/stores/host-info.ts'
import type { HostInfoSnapshot } from '#/shared/web-bootstrap-response-schema.ts'

const testHostInfo: HostInfoSnapshot = {
  homeDir: '/Users/test',
  platform: 'darwin',
  hostname: 'test-host',
  pid: 1,
  build: { version: '1.2.3', commit: null },
}

export function seedHostInfoForTest(overrides?: Partial<HostInfoSnapshot>): void {
  hostInfoStore.setState({ snapshot: { ...testHostInfo, ...overrides }, status: 'ready', error: null })
}
