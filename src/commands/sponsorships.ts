import { Command } from 'commander'
import chalk from 'chalk'
import { createClient, withSpinner } from '../api-client'
import { printObject, printRows, printBanner } from '../output'
import { getGlobalOpts, requireEventAndPartnership } from '../global-opts'
import { parseDataFlag, deepMerge } from '../data-flag'
import { confirmOrExit } from '../prompt'

const ROW_COLS = ['id', 'number', 'status', 'organization_name', 'organization', 'event_name', 'amount']

export function registerSponsorshipsCommands(program: Command): void {
  const cmd = program
    .command('sponsorships')
    .description(
      'Host sponsorship applications and program settings (400 if sponsorships are off for the event). ' +
      'To approve an application, use the task-completion approval commands (phq task-completions).'
    )

  const base = (event: string, partnership: string) => `/api/v1/e/${event}/p/${partnership}`

  cmd
    .command('list')
    .description('List sponsorship applications')
    .option('--year <yyyy|all>', 'Filter by year')
    .option('--status <status>', 'Filter by status')
    .option('--q <text>', 'Free-text search')
    .action(async (opts, cmd) => {
      const g = getGlobalOpts(cmd)
      printBanner(g.test, g.json)
      const { event, partnership } = requireEventAndPartnership(g)
      const client = createClient({ test: g.test })
      const response = await withSpinner('Fetching sponsorship applications...', () =>
        client.get(`${base(event, partnership)}/sponsorship_applications`, {
          params: { year: opts.year, status: opts.status, q: opts.q },
        })
      )
      if (g.json) {
        console.log(JSON.stringify(response.data, null, 2))
        return
      }
      printRows(response.data.rows ?? [], ROW_COLS, { json: false })
    })

  cmd
    .command('show <id>')
    .description('Show a sponsorship application')
    .action(async (id, _opts, cmd) => {
      const g = getGlobalOpts(cmd)
      printBanner(g.test, g.json)
      const { event, partnership } = requireEventAndPartnership(g)
      const client = createClient({ test: g.test })
      const response = await withSpinner('Fetching sponsorship application...', () =>
        client.get(`${base(event, partnership)}/sponsorship_applications/${id}`)
      )
      printObject(response.data, { json: g.json })
    })

  cmd
    .command('decline <id>')
    .description('Decline a sponsorship application')
    .requiredOption('--reason <reason>', 'Decline reason (one of the program decline reasons)')
    .option('--note <text>', 'Note to the applicant')
    .action(async (id, opts, cmd) => {
      const g = getGlobalOpts(cmd)
      printBanner(g.test, g.json)
      if (!g.yes) await confirmOrExit(`Decline sponsorship application ${id}?`)
      const { event, partnership } = requireEventAndPartnership(g)
      const client = createClient({ test: g.test })
      const response = await withSpinner('Declining application...', () =>
        client.post(`${base(event, partnership)}/sponsorship_applications/${id}/decline`, {
          reason: opts.reason,
          note: opts.note,
        })
      )
      printObject(response.data, { json: g.json })
    })

  cmd
    .command('fulfill <id>')
    .description('Mark a sponsorship application fulfilled')
    .action(async (id, _opts, cmd) => {
      const g = getGlobalOpts(cmd)
      printBanner(g.test, g.json)
      const { event, partnership } = requireEventAndPartnership(g)
      const client = createClient({ test: g.test })
      const response = await withSpinner('Marking fulfilled...', () =>
        client.post(`${base(event, partnership)}/sponsorship_applications/${id}/fulfill`)
      )
      printObject(response.data, { json: g.json })
    })

  cmd
    .command('reopen <id>')
    .description('Reopen the fulfilment of a sponsorship application')
    .action(async (id, _opts, cmd) => {
      const g = getGlobalOpts(cmd)
      printBanner(g.test, g.json)
      const { event, partnership } = requireEventAndPartnership(g)
      const client = createClient({ test: g.test })
      const response = await withSpinner('Reopening fulfilment...', () =>
        client.post(`${base(event, partnership)}/sponsorship_applications/${id}/reopen_fulfilment`)
      )
      printObject(response.data, { json: g.json })
    })

  cmd
    .command('settings')
    .description('Show the sponsorship program settings')
    .action(async (_opts, cmd) => {
      const g = getGlobalOpts(cmd)
      printBanner(g.test, g.json)
      const { event, partnership } = requireEventAndPartnership(g)
      const client = createClient({ test: g.test })
      const response = await withSpinner('Fetching program...', () =>
        client.get(`${base(event, partnership)}/sponsorship_program`)
      )
      printObject(response.data, { json: g.json })
    })

  cmd
    .command('settings-update')
    .description('Update the sponsorship program settings')
    .option('--application-task <id>', 'Task that acts as the application form')
    .option('--response-days <n>', 'Days the host has to respond')
    .option('--allow-reapply <bool>', 'true/false: let partners apply again')
    .option('--decline-reasons <list>', 'Comma-separated decline reasons')
    .option('--unlock-tasks <ids>', 'Comma-separated task IDs to unlock on approval (empty string clears)')
    .option('--data <json>', 'Extra sponsorship_program fields as JSON or @file, merged over flags (e.g. event_name_field_id, event_date_field_id, ask_field_id, amount_field_id, license_field_id, report_quantity_field_id)')
    .action(async (opts, cmd) => {
      const g = getGlobalOpts(cmd)
      printBanner(g.test, g.json)
      const { event, partnership } = requireEventAndPartnership(g)
      const list = (s: string) => s.split(',').map((x) => x.trim()).filter(Boolean)
      let program: Record<string, unknown> = {}
      if (opts.applicationTask !== undefined) program.application_task_id = opts.applicationTask
      if (opts.responseDays !== undefined) program.response_days = Number(opts.responseDays)
      if (opts.allowReapply !== undefined) program.allow_reapply = opts.allowReapply === 'true'
      if (opts.declineReasons !== undefined) program.decline_reasons = list(opts.declineReasons)
      if (opts.data) program = deepMerge(program, parseDataFlag(opts.data))
      const body: Record<string, unknown> = { sponsorship_program: program }
      if (opts.unlockTasks !== undefined) body.unlock_task_ids = list(opts.unlockTasks)
      const client = createClient({ test: g.test })
      const response = await withSpinner('Updating program...', () =>
        client.patch(`${base(event, partnership)}/sponsorship_program`, body)
      )
      printObject(response.data, { json: g.json })
      const open = response.data?.unlocks_still_open
      if (Array.isArray(open) && open.length > 0) {
        console.error(chalk.yellow('⚠') + ` Unlocks still open: ${JSON.stringify(open)}`)
      }
    })
}
