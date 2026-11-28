// Public, non-secret host facts used for platform-aware client presentation.

import os from 'node:os'
import { getBuildInfo } from '#/server/build-info.ts'
import type { HostInfoSnapshot } from '#/shared/web-bootstrap-response-schema.ts'

export function getServerHostInfo(): HostInfoSnapshot {
  return {
    homeDir: os.homedir(),
    platform: process.platform,
    hostname: os.hostname(),
    pid: process.pid,
    build: getBuildInfo(),
  }
}
