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

// The table word-wraps every cell, which stalls on a page-sized HTML string.
const clip = (rec: Row): Row =>
  Object.fromEntries(Object.entries(rec).map(([k, v]) =>
    [k, typeof v === 'string' && !k.endsWith('_url') && v.length > 300 ? `${v.slice(0, 200)}… (${v.length} chars; use --json for all of it)` : v]))

const refArg = (col: { name: string }) => (col.name === 'custom-pages' ? 'id|path' : 'id|slug')

const COLLECTIONS: Collection[] = [
  { name: 'updates', singular: 'update', image: 'image', columns: ['id', 'slug', 'title', 'category', 'released_on', 'published'] },
  { name: 'kb-articles', singular: 'knowledge base article', image: 'image', columns: ['id', 'slug', 'title', 'category', 'position', 'published'] },
  { name: 'use-cases', singular: 'use case', image: 'image', columns: ['id', 'slug', 'title', 'category', 'position', 'published'] },
  { name: 'team-members', singular: 'team member', image: 'photo', columns: ['id', 'slug', 'name', 'job_title', 'position', 'published'] },
  { name: 'testimonials', singular: 'testimonial', image: 'avatar', columns: ['id', 'author_name', 'author_title', 'position', 'published'] },
  { name: 'faqs', singular: 'FAQ', columns: ['id', 'page', 'question', 'position', 'published'] },
  { name: 'pages', singular: 'page override', columns: ['id', 'path', 'title', 'meta_description'] },
  { name: 'redirects', singular: 'redirect', columns: ['id', 'from_path', 'to_path'] },
  { name: 'custom-pages', singular: 'custom page', columns: ['id', 'path', 'title', 'published'] },
]

const base = '/api/v1/admin/marketing'
const NOT_FOUND = 'Not found: no record with that id or slug (list the collection to check)'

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
    if (value.startsWith('@@')) {
      value = value.slice(1) // @@ escapes a literal leading @
    } else if (value.startsWith('@')) {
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
  // --set/--data may give "true"/"false" strings.
  if (typeof record.published === 'string') {
    const v = record.published.trim().toLowerCase()
    if (['true', 't', '1', 'yes', 'y', 'on'].includes(v)) record.published = true
    else if (['false', 'f', '0', 'no', 'n', 'off', ''].includes(v)) record.published = false
    else {
      printError(`published must be true or false, got "${record.published}"`)
      process.exit(1)
    }
  }
  if (opts.publish) record.published = true
  if (opts.draft) record.published = false
  return record
}

/**
 * Fields always go as JSON, so [] and null mean the same thing with or without
 * --image. An image is a second, multipart request carrying only the file.
 */
async function send(
  g: { test: boolean },
  method: 'post' | 'patch',
  url: string,
  record: Row,
  col: Collection,
  opts: Row
): Promise<Row> {
  if (opts.image && opts.removeImage) {
    printError('Pass only one of --image and --remove-image')
    process.exit(1)
  }
  let filePath: string | undefined
  if (col.image && opts.image) {
    filePath = path.resolve(opts.image)
    try {
      if (!fs.statSync(filePath).isFile()) throw new Error('not a file')
      fs.accessSync(filePath, fs.constants.R_OK)
    } catch {
      printError(`Not a readable file: ${filePath}`)
      process.exit(1)
    }
  }
  if (col.image && opts.removeImage) record[`remove_${col.image}_upload`] = true
  if (method === 'patch' && Object.keys(record).length === 0 && !filePath) {
    printError('Nothing to update: pass --set, --data, --publish/--draft, --image or --remove-image')
    process.exit(1)
  }

  // Publish only once the image is in, so a failed upload never leaves a live record without it.
  const publishWithImage = Boolean(filePath) && record.published === true
  if (publishWithImage) delete record.published
  // The server defaults new records to published; the CLI creates drafts unless --publish.
  if (method === 'post' && 'published' in record === false && hasPublishedFlag(col)) record.published = false

  let saved: Row | undefined
  if (method === 'post' || Object.keys(record).length > 0 || !filePath) {
    const client = createClient({ test: g.test })
    saved = (await withSpinner('Saving...', () => client[method](url, { record }, { notFound: NOT_FOUND } as any))).data as Row
  }
  if (!filePath) return saved as Row

  // After a JSON save, target the saved id: the fields may have changed the slug.
  // Slug first: the server looks up slugs before ids, and slugs may be all digits.
  const imageUrl = saved ? `${base}/${col.name}/${encodeURIComponent(String(saved.slug ?? saved.id))}` : url
  const form = new FormData()
  form.append(`record[${col.image}_upload]`, fs.createReadStream(filePath), { filename: path.basename(filePath) })
  if (publishWithImage) form.append('record[published]', 'true')
  const client = createMultipartClient({ test: g.test })
  let failure: string | undefined
  try {
    // validateStatus: errors come back here, not to the interceptor (which exits).
    const res = await withSpinner('Uploading image...', () =>
      client.patch(imageUrl, form, { headers: form.getHeaders(), validateStatus: () => true, ownErrors: true } as any)
    )
    if (res.status < 400) return res.data as Row
    const d = res.data as any
    failure = `${res.status} ${typeof d?.error === 'string' ? d.error : JSON.stringify(d?.errors ?? d?.error ?? d)}`
  } catch (err: any) {
    failure = err?.message ?? String(err)
  }
  printError(`Image upload failed: ${failure}`)
  if (saved) {
    const ref = saved.slug ?? saved.id
    const state = saved.published ? 'published' : 'draft'
    console.error(method === 'post'
      ? `The ${col.singular} was created without its image (${ref}, #${saved.id}, ${state}).`
      : `The other changes to ${ref} (#${saved.id}, ${state}) were saved; only the image was not.`)
    const flags = `${g.test ? ' --test' : ''}${publishWithImage ? ' --publish' : ''}`
    console.error(`Retry just the image with: phq admin marketing ${col.name} update ${ref} --image <file>${flags}`)
  }
  process.exit(1)
}

// Collections with a published flag (pages and redirects have none).
const hasPublishedFlag = (col: Collection) => col.name !== 'pages' && col.name !== 'redirects'

function printSaved(rec: Row, verb: string, col: Collection, json: boolean): void {
  if (json) return printObject(rec, { json: true })
  printSuccess(`${verb} ${col.singular} ${rec.slug ?? rec.id}${rec.published === false ? ' (draft)' : ''}`)
  if (rec.public_url) console.log(`Public:  ${rec.public_url}`)
  if (rec.preview_url) console.log(`Preview (draft, 7 days): ${rec.preview_url}`)
}

/** Custom pages are addressed by id (a bare number is always an id), or by path (/platform/x, platform/x/, or a full URL). The server filters ?path= exactly (partnerhq#907). */
async function resolveRef(g: { test: boolean }, col: Collection, ref: string): Promise<string> {
  if (col.name !== 'custom-pages' || /^\d+$/.test(ref)) return ref
  ref = '/' + ref.replace(/^https?:\/\/[^/]+/, '').replace(/[?#].*$/, '').replace(/^\/+|\/+$/g, '')
  const client = createClient({ test: g.test })
  const res = await withSpinner('Looking up page...', () => client.get(`${base}/${col.name}`, { params: { path: ref, per_page: 250 } }))
  const found = (res.data as PaginatedResponse<Row>).collection.find((r) => r.path === ref)
  if (!found) {
    printError(`No ${col.singular} at ${ref}`)
    process.exit(1)
  }
  return String(found.id)
}

export function registerMarketingCommands(admin: Command): void {
  const marketing = admin
    .command('marketing')
    .description('Edit the www.partnerhq.com marketing site: updates, KB articles, use cases, team, testimonials, FAQs, page SEO, redirects, custom pages, assets')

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
      .command(`get <${refArg(col)}>`)
      .description(`Show one ${col.singular} by ${refArg(col).replace("|", " or ")}${col.name === "custom-pages" ? " (a bare number is an id)" : ""}`)
      .action(async (ref, _opts, c) => {
        const g = getGlobalOpts(c)
        printBanner(g.test, g.json)
        const id = await resolveRef(g, col, ref)
        const client = createClient({ test: g.test })
        const res = await withSpinner('Fetching...', () => client.get(url(id), { notFound: `No ${col.singular} with id or slug "${id}"` } as any))
        printObject(g.json ? res.data : clip(res.data), { json: g.json })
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

    addFieldOpts(cmd.command(`update <${refArg(col)}>`).description(`Edit ${/^[aeiouAEIOU]/.test(col.singular) ? 'an' : 'a'} ${col.singular}`)).action(async (ref, opts, c) => {
      const g = getGlobalOpts(c)
      printBanner(g.test, g.json)
      const id = await resolveRef(g, col, ref)
      const rec = await send(g, 'patch', url(id), buildRecord(opts), col, opts)
      printSaved(rec, 'Updated', col, g.json)
    })

    cmd
      .command(`delete <${refArg(col)}>`)
      .description(`Delete one ${col.singular} (requires --yes)`)
      .action(async (ref, _opts, c) => {
        const g = getGlobalOpts(c)
        printBanner(g.test, g.json)
        if (!g.yes) {
          printError(`Refusing to delete ${col.singular} ${ref} without --yes. Re-run with --yes to confirm.`)
          process.exit(1)
        }
        const id = await resolveRef(g, col, ref)
        const client = createClient({ test: g.test })
        await withSpinner('Deleting...', () => client.delete(url(id), { notFound: `No ${col.singular} with id or slug "${id}"` } as any))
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
          // Same shape the server stores: leading slash, no trailing slash.
          const normalized = '/' + String(pagePath).replace(/^\/+|\/+$/g, '')
          const record: Row = { path: normalized }
          if (opts.title !== undefined) record.title = opts.title
          if (opts.description !== undefined) record.meta_description = opts.description
          // The server filters by exact path (partnerhq#904), so this is 0 or 1 result.
          const list = await withSpinner('Looking up page override...', () =>
            client.get(url(), { params: { path: normalized, per_page: 250 } })
          )
          const existing = (list.data as PaginatedResponse<Row>).collection.find((p) => p.path === normalized)
          const rec = existing
            ? await send(g, 'patch', url(String(existing.id)), record, col, {})
            : await send(g, 'post', url(), record, col, {})
          printSaved(rec, existing ? 'Updated' : 'Created', col, g.json)
        })
    }
  }

  const assets = marketing.command('assets').description('Marketing site file assets (images etc.) to reference from custom page HTML')
  const assetsUrl = `${base}/assets`
  assets
    .command('upload <file>')
    .description('Upload a file; prints the URL to use in body_html')
    .option('--description <text>', 'Description')
    .action(async (file, opts, c) => {
      const g = getGlobalOpts(c)
      printBanner(g.test, g.json)
      const filePath = path.resolve(file)
      try {
        if (!fs.statSync(filePath).isFile()) throw new Error('not a file')
        fs.accessSync(filePath, fs.constants.R_OK)
      } catch {
        printError(`Not a readable file: ${filePath}`)
        process.exit(1)
      }
      const form = new FormData()
      form.append('record[file_upload]', fs.createReadStream(filePath), { filename: path.basename(filePath) })
      if (opts.description) form.append('record[description]', opts.description)
      const client = createMultipartClient({ test: g.test })
      const res = await withSpinner('Uploading...', () =>
        client.post(assetsUrl, form, { headers: form.getHeaders(), validateStatus: () => true, ownErrors: true } as any)
      )
      if (res.status >= 400) {
        const d = res.data as any
        printError(`Upload failed: ${res.status} ${typeof d?.error === 'string' ? d.error : JSON.stringify(d?.errors ?? d?.error ?? d)}`)
        process.exit(1)
      }
      const rec = res.data as Row
      if (g.json) return printObject(rec, { json: true })
      printSuccess(`Uploaded asset ${rec.id}`)
      console.log(rec.url)
    })
  assets
    .command('list')
    .description('List assets')
    .option('--page <n>', 'Page number', '1')
    .option('--per-page <n>', 'Results per page (max 250)', '30')
    .action(async (opts, c) => {
      const g = getGlobalOpts(c)
      printBanner(g.test, g.json)
      const client = createClient({ test: g.test })
      const res = await withSpinner('Fetching assets...', () => client.get(assetsUrl, { params: { page: opts.page, per_page: opts.perPage } }))
      printList(res.data as PaginatedResponse<Row>, ['id', 'file_name', 'description', 'url'], { json: g.json })
    })
  assets
    .command('delete <id>')
    .description('Delete one asset (requires --yes)')
    .action(async (id, _opts, c) => {
      const g = getGlobalOpts(c)
      printBanner(g.test, g.json)
      if (!g.yes) {
        printError(`Refusing to delete asset ${id} without --yes. Re-run with --yes to confirm.`)
        process.exit(1)
      }
      const client = createClient({ test: g.test })
      await withSpinner('Deleting...', () => client.delete(`${assetsUrl}/${encodeURIComponent(id)}`, { notFound: `No asset ${id}` } as any))
      if (g.json) return printObject({ deleted: true }, { json: true })
      printSuccess(`Deleted asset ${id}`)
    })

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
      const res = await withSpinner('Fetching...', () => client.get(`${base}/form-submissions/${encodeURIComponent(id)}`, { notFound: `No form submission ${id}` } as any))
      printObject(res.data, { json: g.json })
    })
}
