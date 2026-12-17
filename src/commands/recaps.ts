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
const SHARE_COLS = ['id', 'url', 'expires_at', 'created_by', 'email_gate', 'views_count', 'viewers_count', 'last_viewed_at']
const VIEWER_COLS = ['email', 'source', 'visits', 'time', 'max_scroll', 'photos_opened', 'pdf_downloads', 'contact_clicks', 'last_seen_at']
const MAX_STATS = 3
const MAX_STAT_LEN = 40
// Settings the server lets you clear with null, by CLI name.
const CLEARABLE: Record<string, string> = {
  message: 'message',
  'cover-photo': 'cover_photo_id',
  'signed-by': 'signed_by_partnership_id',
  stats: 'stats',
  'brand-color': 'brand_color_hex',
  accent: 'accent_hex',
}

const MAX_TAG_BATCH = 100 // the server keeps only the first 100 photo_ids per request

/** Exit 1 unless every value is a positive integer; returns them as strings, safe in a URL path. */
function requireIds(what: string, values: string[]): string[] {
  const bad = values.filter((v) => !/^[1-9]\d*$/.test(String(v)))
  if (bad.length) {
    console.error(chalk.red('✗') + ` Invalid ${what}: ${bad.map((v) => JSON.stringify(v)).join(', ')}. Expected positive whole numbers.`)
    process.exit(1)
  }
  return values.map(String)
}

function fail(message: string): never {
  console.error(chalk.red('✗') + ` ${message}`)
  process.exit(1)
}

/** 3725 -> "1h 2m 5s". Missing or negative values show as "0s". */
export function formatDuration(seconds: unknown): string {
  const total = Math.max(0, Math.round(Number(seconds) || 0))
  const h = Math.floor(total / 3600)
  const m = Math.floor((total % 3600) / 60)
  const s = total % 60
  return [h && `${h}h`, (h || m) && `${m}m`, `${s}s`].filter(Boolean).join(' ')
}

/** Repeatable option collector: --exclude 1,2 --exclude 3 -> ['1','2','3']. */
function collectList(value: string, previous: string[] = []): string[] {
  return previous.concat(value.split(',').map((v) => v.trim()).filter(Boolean))
}

function collectValue(value: string, previous: string[] = []): string[] {
  return previous.concat(value)
}

/** "Fans reached=42,000" -> { label, value }. Splits on the first "=". */
export function parseStat(raw: string): { label: string; value: string } {
  const idx = raw.indexOf('=')
  const label = idx === -1 ? '' : raw.slice(0, idx).trim()
  const value = idx === -1 ? '' : raw.slice(idx + 1).trim()
  if (!label || !value) fail(`Invalid --stat ${JSON.stringify(raw)}. Use "Label=Value", for example --stat "Fans reached=42,000".`)
  if (label.length > MAX_STAT_LEN || value.length > MAX_STAT_LEN) fail(`Invalid --stat ${JSON.stringify(raw)}. The label and the value are each ${MAX_STAT_LEN} characters or fewer.`)
  return { label, value }
}

/** The flat per-viewer table rows for `recaps engagement`. */
export function viewerRows(viewers: Row[]): Row[] {
  return viewers.map((v) => ({ ...v, email: v.email ?? 'anonymous', time: formatDuration(v.seconds), max_scroll: v.max_scroll == null ? null : `${v.max_scroll}%` }))
}

/** The headline numbers for `recaps engagement`. */
export function engagementSummary(summary: Row): Row {
  const v = summary.viewers ?? {}
  return {
    viewers: `${v.total ?? 0} (${v.identified ?? 0} identified, ${v.anonymous ?? 0} anonymous, ${v.forwarded ?? 0} forwarded)`,
    visits: summary.visits ?? 0,
    time_on_page: formatDuration(summary.time_on_page_seconds),
    median_visit: formatDuration(summary.median_visit_seconds),
    average_max_scroll: summary.average_max_scroll == null ? null : `${summary.average_max_scroll}%`,
    read_to_end: summary.read_to_end ?? 0,
    photos_opened: summary.photos_opened ?? 0,
    proof_files_opened: summary.proof_files_opened ?? 0,
    pdf_downloads: summary.pdf_downloads ?? 0,
    contact_clicks: summary.contact_clicks ?? 0,
    first_opened_at: summary.first_opened_at ?? null,
    last_opened_at: summary.last_opened_at ?? null,
  }
}

/** Print a 422 body ({errors: [...]} or {error: "..."}) and exit 1. */
function failValidation(data: any): never {
  const messages: string[] = Array.isArray(data?.errors) ? data.errors : [data?.error ?? JSON.stringify(data)]
  for (const m of messages) console.error(chalk.red('✗') + ` ${m}`)
  process.exit(1)
}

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
      requireIds('contract id', [contractId])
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
      requireIds('contract id', [contractId])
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
      requireIds('contract id', [contractId])
      requireIds('line item id', [lineItemId])
      const ids = requireIds('photo id', photoIds)
      const g = getGlobalOpts(cmd)
      printBanner(g.test, g.json)
      const { event, partnership } = requireEventAndPartnership(g)
      const client = createClient({ test: g.test })
      const tagged: unknown[] = []
      const skipped: { id: unknown; reason: string }[] = []
      let failed: { status?: number; data: unknown } | undefined
      let reported = false
      const report = (note?: string) => {
        if (reported) return
        reported = true
        if (g.json) {
          console.log(JSON.stringify({ tagged, skipped, ...(failed ? { error: failed.data } : {}), ...(note ? { note } : {}) }, null, 2))
          return
        }
        if (tagged.length) printSuccess(`Tagged ${tagged.length} photo(s) to line item ${lineItemId}.`)
        for (const s of skipped) console.error(chalk.red('✗') + ` Skipped ${s.id}: ${s.reason}`)
        if (failed) console.error(chalk.red('✗') + ` (${failed.status ?? 'error'}) ${JSON.stringify(failed.data)}`)
        if (note) console.error(chalk.red('✗') + ` ${note}`)
      }
      // The client's error interceptor exits the process on a failed request (5xx,
      // network, 401...), so a later batch failing would hide what earlier batches
      // tagged. Print the summary on the way out in that case.
      process.once('exit', () => report(`Stopped early: ${tagged.length} of ${ids.length} photo(s) tagged, ${skipped.length} skipped before the failure.`))
      for (let i = 0; i < ids.length; i += MAX_TAG_BATCH) {
        const batch = ids.slice(i, i + MAX_TAG_BATCH)
        try {
          // 200 and 422 carry {tagged, skipped}; every other status goes to the interceptor.
          const response = await withSpinner('Tagging photos...', () =>
            client.post(`${contractBase(event, partnership, contractId)}/line_items/${lineItemId}/photos`, { photo_ids: batch }, { validateStatus: (s) => s === 200 || s === 422 })
          )
          const body = response.data as { tagged?: unknown[]; skipped?: { id: unknown; reason: string }[] }
          tagged.push(...(body.tagged ?? []))
          skipped.push(...(body.skipped ?? []))
          if (response.status === 422 && !body.skipped?.length) {
            failed = { status: response.status, data: response.data }
            break
          }
        } catch (err) {
          failed = { data: err instanceof Error ? err.message : String(err) }
          break
        }
      }
      report()
      if (failed || skipped.length > 0) process.exit(1)
    })

  cmd
    .command('untag <contractId> <lineItemId> <photoId>')
    .description('Remove a photo’s tag from a line item (the photo stays)')
    .action(async (contractId, lineItemId, photoId, _opts, cmd) => {
      requireIds('id', [contractId, lineItemId, photoId])
      const g = getGlobalOpts(cmd)
      printBanner(g.test, g.json)
      const { event, partnership } = requireEventAndPartnership(g)
      const client = createClient({ test: g.test })
      await withSpinner('Untagging photo...', () =>
        client.delete(`${contractBase(event, partnership, contractId)}/line_items/${lineItemId}/photos/${photoId}`)
      )
      printSuccess(`Photo ${photoId} untagged from line item ${lineItemId}.`)
    })

  cmd
    .command('engagement <contractId>')
    .description('Who opened the recap links and what they looked at: summary numbers and one row per viewer')
    .action(async (contractId, _opts, cmd) => {
      requireIds('contract id', [contractId])
      const g = getGlobalOpts(cmd)
      printBanner(g.test, g.json)
      const { event, partnership } = requireEventAndPartnership(g)
      const client = createClient({ test: g.test })
      const response = await withSpinner('Fetching engagement...', () => client.get(`${contractBase(event, partnership, contractId)}/recap/engagement`))
      const report = response.data as Row
      if (g.json) {
        console.log(JSON.stringify(report, null, 2))
        return
      }
      printObject(engagementSummary(report.summary ?? {}), { json: false })
      const rows = viewerRows((report.viewers as Row[]) ?? [])
      printList({ current_page: 1, per_page: rows.length, total_entries: rows.length, collection: rows }, VIEWER_COLS, { json: false })
    })

  const settings = cmd
    .command('settings <contractId>')
    .description('Show the recap’s saved presentation settings (cover photo, message, signer, stats, excluded items, colours)')
    .action(async (contractId, _opts, cmd) => {
      requireIds('contract id', [contractId])
      const g = getGlobalOpts(cmd)
      printBanner(g.test, g.json)
      const { event, partnership } = requireEventAndPartnership(g)
      const client = createClient({ test: g.test })
      const response = await withSpinner('Fetching settings...', () => client.get(`${contractBase(event, partnership, contractId)}/recap`))
      printObject(((response.data as Row).settings ?? {}) as Row, { json: g.json })
    })

  settings
    .command('set <contractId>')
    .description('Change recap settings. Only the settings you pass change; --stat, --exclude and --include replace or edit the saved lists')
    .option('--message <text>', 'Note to the sponsor shown above the benefits (up to 2,000 characters)')
    .option('--cover-photo <photoId>', 'One of the sponsor’s partner photos')
    .option('--signed-by <partnershipId>', 'A host of the project: the note is signed by them')
    .option('--stat <label=value>', `Headline number, repeatable up to ${MAX_STATS} times (replaces the saved stats)`, collectValue)
    .option('--exclude <lineItemIds>', 'Leave these line items off the recap (comma-separated, repeatable; added to the saved list)', collectList)
    .option('--include <lineItemIds>', 'Put these line items back on the recap (comma-separated, repeatable)', collectList)
    .option('--brand-color <hex>', 'Brand colour, like "#0a2540"')
    .option('--accent <hex>', 'Accent colour for buttons and links, like "#e4572e"')
    .option('--clear <setting>', `Clear a setting (${Object.keys(CLEARABLE).join(', ')}); repeatable`, collectValue)
    .action(async (contractId, opts, cmd) => {
      requireIds('contract id', [contractId])
      const g = getGlobalOpts(cmd)
      printBanner(g.test, g.json)
      const body: Row = {}
      if (opts.message !== undefined) body.message = opts.message
      if (opts.coverPhoto !== undefined) body.cover_photo_id = Number(requireIds('cover photo id', [opts.coverPhoto])[0])
      if (opts.signedBy !== undefined) body.signed_by_partnership_id = Number(requireIds('signed-by partnership id', [opts.signedBy])[0])
      if (opts.brandColor !== undefined) body.brand_color_hex = opts.brandColor
      if (opts.accent !== undefined) body.accent_hex = opts.accent
      if (opts.stat !== undefined) {
        if (opts.stat.length > MAX_STATS) fail(`At most ${MAX_STATS} --stat flags.`)
        body.stats = (opts.stat as string[]).map(parseStat)
      }
      for (const name of (opts.clear ?? []) as string[]) {
        const key = CLEARABLE[name]
        if (!key) fail(`Cannot --clear "${name}". Use one of: ${Object.keys(CLEARABLE).join(', ')}.`)
        if (key in body) fail(`--clear ${name} conflicts with the flag that sets it.`)
        body[key] = key === 'stats' ? [] : null
      }
      const exclude = opts.exclude ? requireIds('line item id', opts.exclude) : []
      const include = opts.include ? requireIds('line item id', opts.include) : []
      if (!Object.keys(body).length && !exclude.length && !include.length) {
        fail('Nothing to change. Pass at least one of --message, --cover-photo, --signed-by, --stat, --exclude, --include, --brand-color, --accent, --clear.')
      }
      const { event, partnership } = requireEventAndPartnership(g)
      const client = createClient({ test: g.test })
      const url = `${contractBase(event, partnership, contractId)}/recap`
      if (exclude.length || include.length) {
        // The server stores the whole excluded list, so edit the saved one.
        const current = await withSpinner('Fetching settings...', () => client.get(url))
        const saved = ((current.data as Row).settings?.excluded_line_item_ids ?? []).map(String) as string[]
        const next = new Set([...saved, ...exclude])
        for (const id of include) next.delete(id)
        body.excluded_line_item_ids = [...next].map(Number)
      }
      const response = await withSpinner('Saving settings...', () => client.patch(url, body, { validateStatus: (s) => s === 200 || s === 422 }))
      if (response.status === 422) failValidation(response.data)
      const saved = (response.data as Row).settings ?? {}
      if (g.json) {
        console.log(JSON.stringify(response.data, null, 2))
        return
      }
      printSuccess('Recap settings saved.')
      printObject(saved, { json: false })
    })

  cmd
    .command('photo <contractId> <lineItemId> <photoId>')
    .description('Change how a tagged photo shows on the recap: its order, whether it is hidden, whether its caption shows')
    .option('--position <n>', 'Sort key within the line item, 0 or more (lower comes first)')
    .option('--hide', 'Leave the photo off the recap (it stays tagged)')
    .option('--show', 'Put a hidden photo back on the recap')
    .option('--caption', 'Show the photo’s caption to the sponsor')
    .option('--no-caption', 'Hide the photo’s caption from the sponsor')
    .action(async (contractId, lineItemId, photoId, opts, cmd) => {
      requireIds('id', [contractId, lineItemId, photoId])
      const g = getGlobalOpts(cmd)
      printBanner(g.test, g.json)
      if (opts.hide && opts.show) fail('Pass --hide or --show, not both.')
      const body: Row = {}
      if (opts.position !== undefined) {
        if (!/^\d+$/.test(String(opts.position).trim())) fail(`Invalid --position "${opts.position}". Use a whole number, 0 or more.`)
        body.position = Number(opts.position)
      }
      if (opts.hide) body.hidden = true
      if (opts.show) body.hidden = false
      if (opts.caption !== undefined) body.show_caption = opts.caption
      if (!Object.keys(body).length) fail('Nothing to change. Pass at least one of --position, --hide, --show, --caption, --no-caption.')
      const { event, partnership } = requireEventAndPartnership(g)
      const client = createClient({ test: g.test })
      const response = await withSpinner('Updating photo...', () =>
        client.patch(`${contractBase(event, partnership, contractId)}/line_items/${lineItemId}/photos/${photoId}`, body, { validateStatus: (s) => s === 200 || s === 422 })
      )
      if (response.status === 422) failValidation(response.data)
      if (g.json) {
        console.log(JSON.stringify(response.data, null, 2))
        return
      }
      const { totals, ...photo } = response.data as Row
      printSuccess(`Photo ${photoId} updated on line item ${lineItemId}.`)
      printObject({ ...photo, ...Object.fromEntries(Object.entries(totals ?? {}).map(([k, v]) => [`totals.${k}`, v])) }, { json: false })
    })

  const shares = cmd.command('shares').description('Read-only share links for a recap (anyone with the URL can view it)')

  shares
    .command('list <contractId>')
    .description('List the contract’s active share links')
    .action(async (contractId, _opts, cmd) => {
      requireIds('contract id', [contractId])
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
    .option('--email-gate', 'Ask visitors for their email before showing the recap (the default)')
    .option('--no-email-gate', 'Open straight away, without asking for an email')
    .action(async (contractId, opts, cmd) => {
      requireIds('contract id', [contractId])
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
        client.post(`${contractBase(event, partnership, contractId)}/recap/shares`, { expires_in_days: days, email_gate: opts.emailGate !== false })
      )
      printObject(response.data, { json: g.json })
    })

  shares
    .command('revoke <contractId> <shareId>')
    .description('Revoke a share link so it stops working at once')
    .action(async (contractId, shareId, _opts, cmd) => {
      requireIds('id', [contractId, shareId])
      const g = getGlobalOpts(cmd)
      printBanner(g.test, g.json)
      if (!g.yes) await confirmOrExit(`Revoke share link ${shareId}?`)
      const { event, partnership } = requireEventAndPartnership(g)
      const client = createClient({ test: g.test })
      await withSpinner('Revoking link...', () => client.delete(`${contractBase(event, partnership, contractId)}/recap/shares/${shareId}`))
      printSuccess(`Share link ${shareId} revoked.`)
    })
}
