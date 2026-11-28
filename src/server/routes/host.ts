import { bodyLimit } from 'hono/body-limit'
import { createRouteApp, parseHttpBody } from '#/server/common/http-validate.ts'
import { errorJson } from '#/server/common/responses.ts'
import { getServerHostInfo } from '#/server/host-info.ts'
import { HOST_PROCEDURE_SCHEMAS } from '#/shared/procedure-schemas.ts'

/** Public host facts needed for platform-aware UI before authentication. */
export function createHostRoutes() {
  const app = createRouteApp()
  app.post(
    '/',
    bodyLimit({ maxSize: 1024, onError: (c) => errorJson(c, 'PAYLOAD_TOO_LARGE', 'Request body too large') }),
    async (c) => {
      await parseHttpBody(HOST_PROCEDURE_SCHEMAS.info, c)
      return c.json(getServerHostInfo())
    },
  )
  return app
}
