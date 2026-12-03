import fs from 'fs'
import path from 'path'
import crypto from 'crypto'
import FormData from 'form-data'
import chalk from 'chalk'
import { Command } from 'commander'
import { createClient, createMultipartClient, downloadToFile, PaginatedResponse, withSpinner } from '../api-client'
import { printList, printObject, printSuccess, printBanner } from '../output'
import { getGlobalOpts, requireEventAndPartnership } from '../global-opts'
import { getBaseUrl } from '../config'
import { confirmOrExit } from '../prompt'

type Photo = Record<string, any>

const LIST_COLS = ['id', 'organization', 'caption', 'taken_at', 'original_filename', 'uploaded_by']

function flatten(p: Photo): Record<string, unknown> {
  return { ...p, organization: p.organization_partnership?.name, uploaded_by: p.uploaded_by?.name }
}

function safeSegment(s: string): string {
  return s.replace(/[\\/:*?"<>|\x00-\x1f]/g, '_').replace(/^\.+/, '_').trim() || '_'
}

export function registerPhotosCommands(program: Command): void {
  const cmd = program
    .command('photos')
    .description('Host partner photos (the photo gallery). Returns 403 if partner photos are off for the event')

  const base = (event: string, partnership: string) => `/api/v1/e/${event}/p/${partnership}/host/partner_photos`

  cmd
    .command('list')
    .description('List partner photos')
    .option('--org <id>', 'Only this organization partnership')
    .option('--sort <order>', 'newest or oldest')
    .option('--page <n>', 'Page number', '1')
    .option('--per-page <n>', 'Results per page', '30')
    .option('--grouped', 'Group photos by organization')
    .option('--per-group <n>', 'Photos per group (with --grouped)')
    .action(async (opts, cmd) => {
      const g = getGlobalOpts(cmd)
      printBanner(g.test, g.json)
      const { event, partnership } = requireEventAndPartnership(g)
      const client = createClient({ test: g.test })
      const params: Record<string, unknown> = {
        organization_partnership_id: opts.org,
        sort: opts.sort,
        page: opts.page,
        per_page: opts.perPage,
      }
      if (opts.grouped) {
        params.grouped = 1
        params.per_group = opts.perGroup
      }
      const response = await withSpinner('Fetching photos...', () => client.get(base(event, partnership), { params }))
      if (opts.grouped) {
        console.log(JSON.stringify(response.data, null, 2))
        return
      }
      const data = response.data as PaginatedResponse<Photo>
      printList({ ...data, collection: data.collection.map(flatten) }, LIST_COLS, { json: g.json })
    })

  cmd
    .command('upload <files...>')
    .description('Upload one or more photos to an organization (one request per file)')
    .requiredOption('--org <id>', 'Organization partnership ID the photos belong to')
    .option('--caption <text>', 'Caption applied to every file')
    .option('--taken-at <iso>', 'Taken-at timestamp (ISO 8601) applied to every file')
    .action(async (files: string[], opts, cmd) => {
      const g = getGlobalOpts(cmd)
      printBanner(g.test, g.json)
      const { event, partnership } = requireEventAndPartnership(g)
      const client = createMultipartClient({ test: g.test })
      let failed = 0
      for (const file of files) {
        const filePath = path.resolve(file)
        if (!fs.existsSync(filePath)) {
          console.error(chalk.red('✗') + ` File not found: ${filePath}`)
          failed++
          continue
        }
        const form = new FormData()
        form.append('partner_photo[file]', fs.createReadStream(filePath), { filename: path.basename(filePath) })
        form.append('partner_photo[organization_partnership_id]', String(opts.org))
        if (opts.caption) form.append('partner_photo[caption]', opts.caption)
        if (opts.takenAt) form.append('partner_photo[taken_at]', opts.takenAt)
        form.append('partner_photo[client_uuid]', crypto.randomUUID())
        const res = await withSpinner(`Uploading ${path.basename(filePath)}...`, () =>
          client.post(base(event, partnership), form, { headers: form.getHeaders(), validateStatus: (s) => s < 500 })
        )
        if (res.status >= 400) {
          console.error(chalk.red('✗') + ` ${path.basename(filePath)}: (${res.status}) ${JSON.stringify(res.data?.errors ?? res.data?.error ?? res.data)}`)
          failed++
        } else {
          printObject(res.data, { json: g.json })
        }
      }
      if (failed > 0) process.exit(1)
    })

  cmd
    .command('caption <id> <caption>')
    .description('Set a photo caption')
    .action(async (id, caption, _opts, cmd) => {
      const g = getGlobalOpts(cmd)
      printBanner(g.test, g.json)
      const { event, partnership } = requireEventAndPartnership(g)
      const client = createClient({ test: g.test })
      const response = await withSpinner('Updating caption...', () =>
        client.patch(`${base(event, partnership)}/${id}`, { caption })
      )
      printObject(response.data, { json: g.json })
    })

  cmd
    .command('delete <id>')
    .description('Delete a photo')
    .action(async (id, _opts, cmd) => {
      const g = getGlobalOpts(cmd)
      printBanner(g.test, g.json)
      if (!g.yes) await confirmOrExit(`Delete photo ${id}?`)
      const { event, partnership } = requireEventAndPartnership(g)
      const client = createClient({ test: g.test })
      await withSpinner('Deleting photo...', () => client.delete(`${base(event, partnership)}/${id}`))
      printSuccess(`Photo ${id} deleted.`)
    })

  cmd
    .command('bulk-delete <ids...>')
    .description('Delete up to 500 photos at once. Exits non-zero if any could not be deleted')
    .action(async (ids: string[], _opts, cmd) => {
      const g = getGlobalOpts(cmd)
      printBanner(g.test, g.json)
      if (ids.length > 500) {
        console.error(chalk.red('✗') + ' At most 500 photos per bulk delete.')
        process.exit(1)
      }
      if (!g.yes) await confirmOrExit(`Delete ${ids.length} photo(s)?`)
      const { event, partnership } = requireEventAndPartnership(g)
      const client = createClient({ test: g.test })
      const response = await withSpinner('Deleting photos...', () =>
        client.post(`${base(event, partnership)}/bulk_destroy`, { ids })
      )
      const { deleted = [], kept = [] } = response.data as { deleted?: unknown[]; kept?: { id: unknown; reason: string }[] }
      if (g.json) {
        console.log(JSON.stringify(response.data, null, 2))
      } else {
        printSuccess(`Deleted ${deleted.length} photo(s).`)
        for (const k of kept) console.error(chalk.red('✗') + ` Not deleted: ${k.id} (${k.reason})`)
      }
      if (kept.length > 0) process.exit(1)
    })

  cmd
    .command('download')
    .description('Download original photos to <out>/<organization>/<filename> (stands in for the web ZIP export)')
    .option('--org <id>', 'Only this organization partnership')
    .option('--ids <list>', 'Comma-separated photo IDs')
    .option('--out <dir>', 'Output directory', '.')
    .action(async (opts, cmd) => {
      const g = getGlobalOpts(cmd)
      printBanner(g.test, g.json)
      const { event, partnership } = requireEventAndPartnership(g)
      const client = createClient({ test: g.test })
      const ids = opts.ids ? String(opts.ids).split(',').map((s) => s.trim()).filter(Boolean) : undefined
      const photos: Photo[] = []
      for (let page = 1; ; page++) {
        const res = await withSpinner(`Fetching photo list (page ${page})...`, () =>
          client.get(base(event, partnership), {
            params: { organization_partnership_id: opts.org, ids, page, per_page: 100 },
          })
        )
        const data = res.data as PaginatedResponse<Photo>
        photos.push(...data.collection)
        if (data.collection.length === 0 || photos.length >= data.total_entries) break
      }
      const used = new Set<string>()
      let count = 0
      for (const p of photos) {
        const dir = path.resolve(opts.out, safeSegment(p.organization_partnership?.name ?? 'unknown'))
        fs.mkdirSync(dir, { recursive: true })
        const parsed = path.parse(safeSegment(p.original_filename ?? `photo-${p.id}`))
        let file = path.join(dir, parsed.base)
        for (let n = 1; used.has(file) || fs.existsSync(file); n++) {
          file = path.join(dir, `${parsed.name}-${n}${parsed.ext}`)
        }
        used.add(file)
        await downloadToFile(p.original_url, file, getBaseUrl(g.test))
        count++
      }
      printSuccess(`Downloaded ${count} photo(s) to ${path.resolve(opts.out)}`)
    })
}
