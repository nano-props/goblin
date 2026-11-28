import { execaSync } from 'execa'
import path from 'node:path'
import packageJson from '../../package.json' with { type: 'json' }

declare const __BUILD_COMMIT__: string | null

let buildInfo: Readonly<{ version: string; commit: string | null }> | undefined

export function readSourceCommit(): string | null {
  const result = execaSync('git', ['rev-parse', '--short', 'HEAD'], {
    cwd: path.resolve(import.meta.dirname, '../..'),
    reject: false,
  })
  return result.failed ? null : result.stdout
}

export function getBuildInfo() {
  return (buildInfo ??= {
    version: packageJson.version,
    commit: typeof __BUILD_COMMIT__ === 'undefined' ? readSourceCommit() : __BUILD_COMMIT__,
  })
}
