import { Command } from 'commander'
import { createClient, withSpinner } from '../../api-client'
import { printObject, printRows, printBanner } from '../../output'
import { getGlobalOpts, requireEventAndPartnership } from '../../global-opts'

export function registerPartnerSponsorshipApplicationsCommands(cmd: Command): void {
  const apps = cmd
    .command('sponsorship-applications')
    .description('Your sponsorship applications')

  apps
    .command('list')
    .description('List your sponsorship applications')
    .action(async (_opts, cmd) => {
      const g = getGlobalOpts(cmd)
      printBanner(g.test, g.json)
      const { event, partnership } = requireEventAndPartnership(g)
      const client = createClient({ test: g.test })
      const response = await withSpinner('Fetching applications...', () =>
        client.get(`/api/v1/e/${event}/p/${partnership}/partner/sponsorship_applications`)
      )
      if (g.json) {
        console.log(JSON.stringify(response.data, null, 2))
        return
      }
      printRows(response.data.collection ?? [], ['id', 'number', 'status', 'organization_name', 'event_name', 'amount'], { json: false })
    })

  apps
    .command('apply-again <source_application_id>')
    .description('Start a new application from a previous one (rejected while masquerading)')
    .action(async (sourceId, _opts, cmd) => {
      const g = getGlobalOpts(cmd)
      printBanner(g.test, g.json)
      const { event, partnership } = requireEventAndPartnership(g)
      const client = createClient({ test: g.test })
      const response = await withSpinner('Creating application...', () =>
        client.post(`/api/v1/e/${event}/p/${partnership}/partner/sponsorship_applications`, {
          source_application_id: sourceId,
        })
      )
      printObject(response.data, { json: g.json })
    })
}
