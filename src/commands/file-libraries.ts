import { Command } from 'commander'
import { createClient, withSpinner } from '../api-client'
import { printRows, printBanner } from '../output'
import { getGlobalOpts, requireEventAndPartnership } from '../global-opts'

export function registerFileLibrariesCommands(program: Command): void {
  const cmd = program
    .command('file-libraries')
    .description('File library custom fields (file management is web-only)')

  cmd
    .command('activity <custom_field_id>')
    .description('Show recent activity on a file library')
    .action(async (id, _opts, cmd) => {
      const g = getGlobalOpts(cmd)
      printBanner(g.test, g.json)
      const { event, partnership } = requireEventAndPartnership(g)
      const client = createClient({ test: g.test })
      const response = await withSpinner('Fetching activity...', () =>
        client.get(`/api/v1/e/${event}/p/${partnership}/file_libraries/${id}/activity`)
      )
      const data = response.data
      const rows = Array.isArray(data) ? data : Object.values(data).find(Array.isArray)
      if (g.json || !rows) {
        console.log(JSON.stringify(data, null, 2))
        return
      }
      printRows(rows as Record<string, unknown>[], ['id', 'action', 'kind', 'name', 'user', 'created_at'], { json: false })
    })
}
