import fs from 'fs'
import path from 'path'
import chalk from 'chalk'
import { Command } from 'commander'
import { createClient, withSpinner } from '../api-client'
import { printList, printObject, printSuccess, printBanner } from '../output'
import { getGlobalOpts, requireEventAndPartnership } from '../global-opts'
import { confirmOrExit } from '../prompt'

type Row = Record<string, any>

const ROW_COLS = ['id', 'label', 'status', 'due_on', 'photos_total', 'proofs']
const SHARE_COLS = ['id', 'url', 'expires_at', 'created_by']

export function registerRecapsCommands(program: Command): void {
  const cmd = program
    .command('recaps')
    .description(
      'Fulfillment recaps (host): a sponsor’s contract line items with status and tagged photos, as JSON, PDF or a read-only share link. ' +
        'Returns 403 if Fulfillment recaps is off for the event (turn it on with: events update <permalink> --fulfillment-recaps-enabled true)'
    )

  const contractBase = (event: string, partnership: string, contract: string) =>
    `/api/v1/e/${event}/p/${partnership}/contracts/${contract}`

  cmd
    .command('show <contractId>')
    .description('Show the recap for a contract: totals and one row per line item')
    .action(async (contractId, _opts, cmd) => {
      const g = getGlobalOpts(cmd)
      printBanner(g.test, g.json)
      const { event, partnership } = requireEventAndPartnership(g)
      const client = createClient({ test: g.test })
      const response = await withSpinner('Fetching recap...', () => client.get(`${contractBase(event, partnership, contractId)}/recap`))
      const recap = response.data as Row
      if (g.json) {
        console.log(JSON.stringify(recap, null, 2))
        return
      }
      printObject({ sponsor: recap.sponsor?.name, contract: recap.contract?.name, term: recap.contract?.term, ...recap.totals }, { json: false })
      const rows = (recap.line_items as Row[]).map((r) => ({
        ...r,
        label: `${'  '.repeat(r.depth)}${r.label}`,
        status: r.overdue ? 'overdue' : r.status,
        proofs: r.proofs?.length ?? 0,
      }))
      printList({ current_page: 1, per_page: rows.length, total_entries: rows.length, collection: rows }, ROW_COLS, { json: false })
    })

  cmd
    .command('pdf <contractId>')
    .description('Download the recap as a PDF')
    .option('--out <file>', 'Output file (default: the server’s file name in the current directory)')
    .action(async (contractId, opts, cmd) => {
      const g = getGlobalOpts(cmd)
      printBanner(g.test, g.json)
      const { event, partnership } = requireEventAndPartnership(g)
      const client = createClient({ test: g.test })
      const response = await withSpinner('Building PDF...', () =>
        client.get(`${contractBase(event, partnership, contractId)}/recap.pdf`, { responseType: 'arraybuffer', headers: { Accept: 'application/pdf' } })
      )
      const disposition = String(response.headers['content-disposition'] ?? '')
      const served = /filename="?([^";]+)"?/.exec(disposition)?.[1]
      const file = path.resolve(opts.out ?? served?.replace(/[\\/:*?"<>|\x00-\x1f]/g, '_') ?? `recap-${contractId}.pdf`)
      fs.writeFileSync(file, Buffer.from(response.data))
      printSuccess(`Saved ${file}`)
    })

  cmd
    .command('tag <contractId> <lineItemId> <photoIds...>')
    .description('Tag partner photos as proof for a line item. Exits non-zero if any photo was skipped')
    .action(async (contractId, lineItemId, photoIds: string[], _opts, cmd) => {
      const g = getGlobalOpts(cmd)
      printBanner(g.test, g.json)
      const { event, partnership } = requireEventAndPartnership(g)
      const client = createClient({ test: g.test })
      const response = await withSpinner('Tagging photos...', () =>
        client.post(`${contractBase(event, partnership, contractId)}/line_items/${lineItemId}/photos`, { photo_ids: photoIds }, { validateStatus: (s) => s < 500 })
      )
      const { tagged = [], skipped = [] } = response.data as { tagged?: unknown[]; skipped?: { id: unknown; reason: string }[] }
      if (g.json) {
        console.log(JSON.stringify(response.data, null, 2))
      } else {
        if (tagged.length) printSuccess(`Tagged ${tagged.length} photo(s) to line item ${lineItemId}.`)
        for (const s of skipped) console.error(chalk.red('✗') + ` Skipped ${s.id}: ${s.reason}`)
        if (response.status >= 400 && !skipped.length) console.error(chalk.red('✗') + ` (${response.status}) ${JSON.stringify(response.data)}`)
      }
      if (response.status >= 400 || skipped.length > 0) process.exit(1)
    })

  cmd
    .command('untag <contractId> <lineItemId> <photoId>')
    .description('Remove a photo’s tag from a line item (the photo stays)')
    .action(async (contractId, lineItemId, photoId, _opts, cmd) => {
      const g = getGlobalOpts(cmd)
      printBanner(g.test, g.json)
      const { event, partnership } = requireEventAndPartnership(g)
      const client = createClient({ test: g.test })
      await withSpinner('Untagging photo...', () =>
        client.delete(`${contractBase(event, partnership, contractId)}/line_items/${lineItemId}/photos/${photoId}`)
      )
      printSuccess(`Photo ${photoId} untagged from line item ${lineItemId}.`)
    })

  const shares = cmd.command('shares').description('Read-only share links for a recap (anyone with the URL can view it)')

  shares
    .command('list <contractId>')
    .description('List the contract’s active share links')
    .action(async (contractId, _opts, cmd) => {
      const g = getGlobalOpts(cmd)
      printBanner(g.test, g.json)
      const { event, partnership } = requireEventAndPartnership(g)
      const client = createClient({ test: g.test })
      const response = await withSpinner('Fetching links...', () => client.get(`${contractBase(event, partnership, contractId)}/recap/shares`))
      const collection = (response.data as { collection: Row[] }).collection
      printList({ current_page: 1, per_page: collection.length, total_entries: collection.length, collection }, SHARE_COLS, { json: g.json })
    })

  shares
    .command('create <contractId>')
    .description('Create a share link (treat the URL as private)')
    .option('--expires-in-days <n>', 'Days until it stops working, 1 to 365', '30')
    .action(async (contractId, opts, cmd) => {
      const g = getGlobalOpts(cmd)
      printBanner(g.test, g.json)
      const { event, partnership } = requireEventAndPartnership(g)
      const days = /^\d+$/.test(String(opts.expiresInDays).trim()) ? Number(opts.expiresInDays) : NaN
      if (!(days >= 1 && days <= 365)) {
        console.error(chalk.red('✗') + ` Invalid --expires-in-days "${opts.expiresInDays}". Use a whole number from 1 to 365.`)
        process.exit(1)
      }
      const client = createClient({ test: g.test })
      const response = await withSpinner('Creating link...', () =>
        client.post(`${contractBase(event, partnership, contractId)}/recap/shares`, { expires_in_days: days })
      )
      printObject(response.data, { json: g.json })
    })

  shares
    .command('revoke <contractId> <shareId>')
    .description('Revoke a share link so it stops working at once')
    .action(async (contractId, shareId, _opts, cmd) => {
      const g = getGlobalOpts(cmd)
      printBanner(g.test, g.json)
      if (!g.yes) await confirmOrExit(`Revoke share link ${shareId}?`)
      const { event, partnership } = requireEventAndPartnership(g)
      const client = createClient({ test: g.test })
      await withSpinner('Revoking link...', () => client.delete(`${contractBase(event, partnership, contractId)}/recap/shares/${shareId}`))
      printSuccess(`Share link ${shareId} revoked.`)
    })
}
