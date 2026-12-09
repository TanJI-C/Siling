import { execFileSync } from 'node:child_process'
import { existsSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

const checkout = fileURLToPath(new URL('../../..', import.meta.url))
export const library =
  process.env.SILING_WORKSPACE_ROOT ||
  (existsSync(join(checkout, 'services/library-api/backend')) || existsSync(join(checkout, 'code/backend'))
    ? checkout
    : dirname(
        execFileSync('git', ['rev-parse', '--path-format=absolute', '--git-common-dir'], {
          cwd: checkout,
          encoding: 'utf8',
        }).trim(),
      ))
