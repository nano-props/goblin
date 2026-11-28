/// <reference types="vite/client" />

import type { ClientBootstrapSnapshot } from '#/shared/bootstrap.ts'

declare global {
  interface Window {
    __GOBLIN_BOOTSTRAP__?: ClientBootstrapSnapshot
  }
}

export {}
