import fs from 'fs'
import path from 'path'
import FormData from 'form-data'
import { Command } from 'commander'
import { createClient, createMultipartClient, withSpinner, PaginatedResponse } from '../api-client'
import { printList, printBanner, printObject, printSuccess, printError } from '../output'
import { getGlobalOpts } from '../global-opts'
import { parseDataFlag, deepMerge } from '../data-flag'

type Row = Record<string, any>

interface Collection {
  name: string
  singular: string
  /** Field that carries the uploaded image (`record[<image>_upload]`), if any */
  image?: string
  columns: string[]
}

const COLLECTIONS: Collection[] = [
  { name: 'updates', singular: 'update', image: 'image', columns: ['id', 'slug', 'title', 'category', 'released_on', 'published'] },
  { name: 'kb-articles', singular: 'knowledge base article', image: 'image', columns: ['id', 'slug', 'title', 'category', 'position', 'published'] },
  { name: 'use-cases', singular: 'use case', image: 'image', columns: ['id', 'slug', 'title', 'category', 'position', 'published'] },
  { name: 'team-members', singular: 'team member', image: 'photo', columns: ['id', 'slug', 'name', 'job_title', 'position', 'published'] },
  { name: 'testimonials', singular: 'testimonial', image: 'avatar', columns: ['id', 'author_name', 'author_title', 'position', 'published'] },
  { name: 'faqs', singular: 'FAQ', columns: ['id', 'page', 'question', 'position', 'published'] },
  { name: 'pages', singular: 'page override', columns: ['id', 'path', 'title', 'meta_description'] },
  { name: 'redirects', singular: 'redirect', columns: ['id', 'from_path', 'to_path'] },
]

const base = '/api/v1/admin/marketing'

/** Parse repeatable --set key=value; a value starting with @ is read from that file as a string. */
function parseSets(sets: string[]): Row {
  const out: Row = {}
  for (const s of sets) {
    const i = s.indexOf('=')
    if (i < 1) {
      printError(`--set expects key=value, got "${s}"`)
      process.exit(1)
    }
    let value = s.slice(i + 1)
    if (value.startsWith('@')) {
      try {
        value = fs.readFileSync(value.slice(1), 'utf8')
      } catch (err) {
        printError(`--set ${s.slice(0, i)}: could not read file "${value.slice(1)}": ${err instanceof Error ? err.message : err}`)
        process.exit(1)
      }
    }
    out[s.slice(0, i)] = value
  }
  return out
}

function buildRecord(opts: Row, extra: Row = {}): Row {
  let record: Row = { ...extra }
  if (opts.data) {
    const data = parseDataFlag(opts.data)
    const fields = data.record && typeof data.record === 'object' ? (data.record as Row) : data
    record = deepMerge(record, fields)
  }
  record = deepMerge(record, parseSets(opts.set ?? []))
  if (opts.publish && opts.draft) {
    printError('Pass only one of --publish and --draft')
    process.exit(1)
  }
  if (opts.publish) record.published = true
  if (opts.draft) record.published = false
  return record
}

function appendField(form: FormData, key: string, value: unknown): void {
  if (value === null || value === undefined) {
    form.append(key, '')
  } else if (Array.isArray(value)) {
    for (const item of value) {
      if (item !== null && typeof item === 'object') {
        for (const [k, v] of Object.entries(item)) appendField(form, `${key}[][${k}]`, v)
      } else {
        appendField(form, `${key}[]`, item)
      }
    }
  } else if (typeof value === 'object') {
    for (const [k, v] of Object.entries(value)) appendField(form, `${key}[${k}]`, v)
  } else {
    form.append(key, String(value))
  }
}

/** Send a record as JSON, or as multipart when an image file is attached. */
async function send(
  g: { test: boolean },
  method: 'post' | 'patch',
  url: string,
  record: Row,
  col: Collection,
  opts: Row
): Promise<Row> {
  if (col.image && opts.removeImage) record[`remove_${col.image}_upload`] = true
  if (col.image && opts.image) {
    const filePath = path.resolve(opts.image)
    if (!fs.existsSync(filePath)) {
      printError(`File not found: ${filePath}`)
      process.exit(1)
    }
    const form = new FormData()
    for (const [k, v] of Object.entries(record)) appendField(form, `record[${k}]`, v)
    form.append(`record[${col.image}_upload]`, fs.createReadStream(filePath), { filename: path.basename(filePath) })
    const client = createMultipartClient({ test: g.test })
    const res = await withSpinner('Uploading...', () => client[method](url, form, { headers: form.getHeaders() }))
    return res.data as Row
  }
  const client = createClient({ test: g.test })
  const res = await withSpinner('Saving...', () => client[method](url, { record }))
  return res.data as Row
}

function printSaved(rec: Row, verb: string, col: Collection, json: boolean): void {
  if (json) return printObject(rec, { json: true })
  printSuccess(`${verb} ${col.singular} ${rec.slug ?? rec.id}${rec.published === false ? ' (draft)' : ''}`)
  if (rec.public_url) console.log(`Public:  ${rec.public_url}`)
  if (rec.preview_url) console.log(`Preview (draft, 7 days): ${rec.preview_url}`)
}

export function registerMarketingCommands(admin: Command): void {
  const marketing = admin
    .command('marketing')
    .description('Edit the www.partnerhq.com marketing site: updates, KB articles, use cases, team, testimonials, FAQs, page SEO, redirects')

  for (const col of COLLECTIONS) {
    const cmd = marketing.command(col.name).description(`Marketing site ${col.name}`)
    const url = (id?: string) => `${base}/${col.name}${id ? `/${encodeURIComponent(id)}` : ''}`

    const list = cmd
      .command('list')
      .description(`List ${col.name}`)
      .option('--page <n>', 'Page number', '1')
      .option('--per-page <n>', 'Results per page (max 250)', '30')
    if (col.name !== 'pages' && col.name !== 'redirects') {
      list.option('--published', 'Only published records').option('--drafts', 'Only drafts')
    }
    if (col.name === 'faqs') list.option('--faq-page <page>', 'Only FAQs on this page (demo, learning-center, updates)')
    list.action(async (opts, c) => {
      const g = getGlobalOpts(c)
      printBanner(g.test, g.json)
      const client = createClient({ test: g.test })
      const params: Row = { page: opts.page, per_page: opts.perPage, faq_page: opts.faqPage }
      if (opts.published) params.published = true
      if (opts.drafts) params.published = false
      const res = await withSpinner(`Fetching ${col.name}...`, () => client.get(url(), { params }))
      printList(res.data as PaginatedResponse<Row>, col.columns, { json: g.json })
    })

    cmd
      .command('get <id|slug>')
      .description(`Show one ${col.singular} by id or slug`)
      .action(async (id, _opts, c) => {
        const g = getGlobalOpts(c)
        printBanner(g.test, g.json)
        const client = createClient({ test: g.test })
        const res = await withSpinner('Fetching...', () => client.get(url(id)))
        printObject(res.data, { json: g.json })
      })

    const addFieldOpts = (c: Command) => {
      c.option('--data <json|@file>', 'Fields as JSON, or @file.json ({"record":{...}} or a bare object)')
        .option('--set <key=value>', 'Set one field; repeatable; value @path reads a file (e.g. body_html=@body.html). Wins over --data', (v: string, prev: string[]) => [...prev, v], [] as string[])
      if (col.name !== 'pages' && col.name !== 'redirects') {
        c.option('--publish', 'Publish (published=true)').option('--draft', 'Keep as draft (published=false)')
      }
      if (col.image) {
        c.option('--image <file>', `Upload an image file (${col.image})`).option('--remove-image', `Remove the current ${col.image}`)
      }
      return c
    }

    const create = addFieldOpts(cmd.command('create').description(`Create ${/^[aeiouAEIOU]/.test(col.singular) ? 'an' : 'a'} ${col.singular}`))
    if (col.name === 'redirects') create.arguments('[from] [to]').description('Create a redirect: create /old /new (or use --set from_path=... to_path=...)')
    create.action(async (...args: any[]) => {
      const c: Command = args[args.length - 1]
      const opts = args[args.length - 2]
      const g = getGlobalOpts(c)
      printBanner(g.test, g.json)
      const extra: Row = {}
      if (col.name === 'redirects') {
        if (args[0]) extra.from_path = args[0]
        if (args[1]) extra.to_path = args[1]
      }
      const rec = await send(g, 'post', url(), buildRecord(opts, extra), col, opts)
      printSaved(rec, 'Created', col, g.json)
    })

    addFieldOpts(cmd.command('update <id|slug>').description(`Edit ${/^[aeiouAEIOU]/.test(col.singular) ? 'an' : 'a'} ${col.singular}`)).action(async (id, opts, c) => {
      const g = getGlobalOpts(c)
      printBanner(g.test, g.json)
      const rec = await send(g, 'patch', url(id), buildRecord(opts), col, opts)
      printSaved(rec, 'Updated', col, g.json)
    })

    cmd
      .command('delete <id|slug>')
      .description(`Delete one ${col.singular} (requires --yes)`)
      .action(async (id, _opts, c) => {
        const g = getGlobalOpts(c)
        printBanner(g.test, g.json)
        if (!g.yes) {
          printError(`Refusing to delete ${col.singular} ${id} without --yes. Re-run with --yes to confirm.`)
          process.exit(1)
        }
        const client = createClient({ test: g.test })
        await withSpinner('Deleting...', () => client.delete(url(id)))
        if (g.json) return printObject({ deleted: true }, { json: true })
        printSuccess(`Deleted ${col.singular} ${id}`)
      })

    if (col.name === 'pages') {
      cmd
        .command('set <path>')
        .description('Set the SEO title/description for a static page path (creates or updates the override)')
        .option('--title <text>', 'Page title')
        .option('--description <text>', 'Meta description')
        .action(async (pagePath, opts, c) => {
          const g = getGlobalOpts(c)
          printBanner(g.test, g.json)
          const client = createClient({ test: g.test })
          const record: Row = { path: pagePath }
          if (opts.title !== undefined) record.title = opts.title
          if (opts.description !== undefined) record.meta_description = opts.description
          const list = await withSpinner('Looking up page override...', () =>
            client.get(url(), { params: { per_page: 250 } })
          )
          const existing = (list.data as PaginatedResponse<Row>).collection.find((p) => p.path === pagePath)
          const rec = existing
            ? await send(g, 'patch', url(String(existing.id)), record, col, {})
            : await send(g, 'post', url(), record, col, {})
          printSaved(rec, existing ? 'Updated' : 'Created', col, g.json)
        })
    }
  }

  const subs = marketing.command('form-submissions').description('Marketing site form submissions (read-only)')
  subs
    .command('list')
    .description('List form submissions')
    .option('--page <n>', 'Page number', '1')
    .option('--per-page <n>', 'Results per page (max 250)', '30')
    .action(async (opts, c) => {
      const g = getGlobalOpts(c)
      printBanner(g.test, g.json)
      const client = createClient({ test: g.test })
      const res = await withSpinner('Fetching form submissions...', () =>
        client.get(`${base}/form-submissions`, { params: { page: opts.page, per_page: opts.perPage } })
      )
      printList(res.data as PaginatedResponse<Row>, ['id', 'form_name', 'title', 'page_path', 'created_at'], { json: g.json })
    })
  subs
    .command('get <id>')
    .description('Show one form submission')
    .action(async (id, _opts, c) => {
      const g = getGlobalOpts(c)
      printBanner(g.test, g.json)
      const client = createClient({ test: g.test })
      const res = await withSpinner('Fetching...', () => client.get(`${base}/form-submissions/${encodeURIComponent(id)}`))
      printObject(res.data, { json: g.json })
    })
}
