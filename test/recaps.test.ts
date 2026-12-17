import { test, beforeEach } from 'node:test'
import assert from 'node:assert/strict'
import axios, { AxiosError } from 'axios'
import { Command } from 'commander'
import { registerRecapsCommands, formatDuration, parseStat } from '../src/commands/recaps'

process.env.PHQ_API_KEY = 'test-token'

type Req = { method: string; url: string; body: any }
let requests: Req[] = []
let replies: { status: number; data: any }[] = []
let out: string[] = []
let err: string[] = []

const strip = (s: string) => s.replace(/\x1b\[[0-9;]*m/g, '')

beforeEach(() => {
  requests = []
  replies = []
  out = []
  err = []
  console.log = (...a: unknown[]) => void out.push(a.map(String).join(' '))
  console.error = (...a: unknown[]) => void err.push(a.map(String).join(' '))
  ;(process as any).exit = (code?: number) => {
    throw new Error(`exit ${code}`)
  }
  axios.defaults.adapter = async (config: any) => {
    requests.push({ method: config.method, url: config.url, body: config.data ? JSON.parse(config.data) : undefined })
    const reply = replies.shift() ?? { status: 200, data: {} }
    const response = { data: reply.data, status: reply.status, statusText: '', headers: {}, config }
    if (config.validateStatus(reply.status)) return response
    throw new AxiosError('failed', 'ERR_BAD_REQUEST', config, {}, response as any)
  }
})

async function run(...args: string[]): Promise<void> {
  const program = new Command()
  program.exitOverride()
  program.option('--test').option('--json').option('--event <p>').option('--partnership <id>').option('-y, --yes')
  registerRecapsCommands(program)
  await program.parseAsync(['node', 'phq', '--event', 'ev', '--partnership', '9', ...args])
}

const BASE = '/api/v1/e/ev/p/9/contracts/21'
const outText = () => strip(out.join('\n'))

const ENGAGEMENT = {
  summary: {
    viewers: { total: 2, identified: 1, anonymous: 1, forwarded: 0 },
    visits: 3, time_on_page_seconds: 540, median_visit_seconds: 150, average_max_scroll: 83,
    read_to_end: 1, photos_opened: 6, proof_files_opened: 0, pdf_downloads: 1, contact_clicks: 1,
  },
  viewers: [
    { id: 7, email: 'marcus@example.com', source: 'first_viewer', visits: 2, seconds: 390, max_scroll: 100, photos_opened: 4, pdf_downloads: 1, contact_clicks: 1, last_seen_at: '2027-03-02T14:00:00Z' },
    { id: 8, email: null, source: 'anonymous', visits: 1, seconds: 45, max_scroll: 25, photos_opened: 0, pdf_downloads: 0, contact_clicks: 0, last_seen_at: null },
  ],
}

test('formatDuration and parseStat', () => {
  assert.equal(formatDuration(540), '9m 0s')
  assert.equal(formatDuration(3725), '1h 2m 5s')
  assert.equal(formatDuration(null), '0s')
  assert.deepEqual(parseStat('Fans reached=42,000'), { label: 'Fans reached', value: '42,000' })
  assert.deepEqual(parseStat('A=b=c'), { label: 'A', value: 'b=c' })
  assert.throws(() => parseStat('no equals'), /exit 1/)
})

test('engagement GETs recap/engagement and prints the summary and per-viewer table', async () => {
  replies = [{ status: 200, data: ENGAGEMENT }]
  await run('recaps', 'engagement', '21')
  assert.deepEqual(requests.map((r) => [r.method, r.url]), [['get', `${BASE}/recap/engagement`]])
  const text = outText()
  assert.match(text, /viewers\s*│ 2 \(1 identified, 1 anonymous, 0 forwarded\)/)
  assert.match(text, /time_on_page\s*│ 9m 0s/)
  assert.match(text, /read_to_end\s*│ 1/)
  assert.match(text, /photos_opened\s*│ 6/)
  assert.match(text, /pdf_downloads\s*│ 1/)
  assert.match(text, /marcus@example\.com/)
  assert.match(text, /anonymous/)
  assert.match(text, /6m 30s/)
  assert.match(text, /100%/)
})

test('engagement --json prints the raw payload', async () => {
  replies = [{ status: 200, data: ENGAGEMENT }]
  await run('--json', 'recaps', 'engagement', '21')
  assert.deepEqual(JSON.parse(out.join('\n')), ENGAGEMENT)
})

test('settings shows the saved settings from GET recap', async () => {
  replies = [{ status: 200, data: { settings: { message: 'Thanks', stats: [{ label: 'Fans', value: '42' }], excluded_line_item_ids: [305], brand_color_hex: '#0a2540', cover_photo_id: null } } }]
  await run('recaps', 'settings', '21')
  assert.deepEqual(requests.map((r) => [r.method, r.url]), [['get', `${BASE}/recap`]])
  const text = outText()
  assert.match(text, /message\s*│ Thanks/)
  assert.match(text, /#0a2540/)
  assert.match(text, /\[305\]/)
})

test('settings set PATCHes only the flags given', async () => {
  replies = [{ status: 200, data: { settings: { message: 'Hi', stats: [{ label: 'Fans reached', value: '42,000' }, { label: 'Games', value: '41' }], brand_color_hex: '#0a2540' } } }]
  await run('recaps', 'settings', 'set', '21', '--message', 'Hi', '--cover-photo', '12', '--signed-by', '4', '--stat', 'Fans reached=42,000', '--stat', 'Games=41', '--brand-color', '#0a2540', '--accent', '#e4572e')
  assert.equal(requests.length, 1)
  assert.equal(requests[0].method, 'patch')
  assert.equal(requests[0].url, `${BASE}/recap`)
  assert.deepEqual(requests[0].body, {
    message: 'Hi', cover_photo_id: 12, signed_by_partnership_id: 4,
    stats: [{ label: 'Fans reached', value: '42,000' }, { label: 'Games', value: '41' }],
    brand_color_hex: '#0a2540', accent_hex: '#e4572e',
  })
  assert.match(outText(), /Recap settings saved/)
  assert.match(outText(), /#0a2540/)
})

test('settings set --exclude/--include edits the saved excluded list', async () => {
  replies = [
    { status: 200, data: { settings: { excluded_line_item_ids: [305, 306] } } },
    { status: 200, data: { settings: { excluded_line_item_ids: [306, 400, 401] } } },
  ]
  await run('recaps', 'settings', 'set', '21', '--exclude', '400,401', '--include', '305')
  assert.deepEqual(requests.map((r) => [r.method, r.url]), [['get', `${BASE}/recap`], ['patch', `${BASE}/recap`]])
  assert.deepEqual(requests[1].body, { excluded_line_item_ids: [306, 400, 401] })
})

test('settings set --clear sends null (or [] for stats)', async () => {
  replies = [{ status: 200, data: { settings: {} } }]
  await run('recaps', 'settings', 'set', '21', '--clear', 'message', '--clear', 'stats', '--clear', 'cover-photo')
  assert.deepEqual(requests[0].body, { message: null, stats: [], cover_photo_id: null })
})

test('settings set prints API validation errors and exits 1', async () => {
  replies = [{ status: 422, data: { errors: ['Brand color hex is invalid', 'Message is too long'] } }]
  await assert.rejects(run('recaps', 'settings', 'set', '21', '--brand-color', 'red'), /exit 1/)
  assert.match(err.map(strip).join('\n'), /Brand color hex is invalid/)
  assert.match(err.map(strip).join('\n'), /Message is too long/)
})

test('settings set rejects bad input before any request', async () => {
  await assert.rejects(run('recaps', 'settings', 'set', '21'), /exit 1/)
  await assert.rejects(run('recaps', 'settings', 'set', '21', '--stat', 'a=1', '--stat', 'b=2', '--stat', 'c=3', '--stat', 'd=4'), /exit 1/)
  await assert.rejects(run('recaps', 'settings', 'set', '21', '--cover-photo', 'abc'), /exit 1/)
  await assert.rejects(run('recaps', 'settings', 'set', '21', '--clear', 'nope'), /exit 1/)
  assert.equal(requests.length, 0)
})

test('photo PATCHes position, hidden and show_caption', async () => {
  replies = [{ status: 200, data: { id: 12, position: 2, hidden: true, show_caption: false, totals: { photos: 30, with_proof: 8 } } }]
  await run('recaps', 'photo', '21', '305', '12', '--position', '2', '--hide', '--no-caption')
  assert.equal(requests[0].method, 'patch')
  assert.equal(requests[0].url, `${BASE}/line_items/305/photos/12`)
  assert.deepEqual(requests[0].body, { position: 2, hidden: true, show_caption: false })
  assert.match(outText(), /Photo 12 updated/)
  assert.match(outText(), /totals\.photos\s*│ 30/)
})

test('photo --show and --caption send hidden:false and show_caption:true; unset flags are not sent', async () => {
  replies = [{ status: 200, data: { id: 12, position: 0, hidden: false, show_caption: true, totals: {} } }, { status: 200, data: { id: 12, totals: {} } }]
  await run('recaps', 'photo', '21', '305', '12', '--show', '--caption')
  assert.deepEqual(requests[0].body, { hidden: false, show_caption: true })
  await run('recaps', 'photo', '21', '305', '12', '--position', '0')
  assert.deepEqual(requests[1].body, { position: 0 })
})

test('photo validates flags and shows 422 errors', async () => {
  await assert.rejects(run('recaps', 'photo', '21', '305', '12'), /exit 1/)
  await assert.rejects(run('recaps', 'photo', '21', '305', '12', '--hide', '--show'), /exit 1/)
  await assert.rejects(run('recaps', 'photo', '21', '305', '12', '--position', '-1'), /exit 1/)
  assert.equal(requests.length, 0)
  replies = [{ status: 422, data: { error: 'position must be a non-negative integer' } }]
  await assert.rejects(run('recaps', 'photo', '21', '305', '12', '--position', '1'), /exit 1/)
  assert.match(err.map(strip).join('\n'), /position must be a non-negative integer/)
})

test('shares create sends email_gate true by default and false with --no-email-gate', async () => {
  const share = { id: 5, url: 'https://x/recaps/t', email_gate: false, views_count: 0, viewers_count: 0, last_viewed_at: null }
  replies = [{ status: 201, data: share }, { status: 201, data: share }, { status: 201, data: share }]
  await run('recaps', 'shares', 'create', '21')
  await run('recaps', 'shares', 'create', '21', '--no-email-gate', '--expires-in-days', '7')
  await run('recaps', 'shares', 'create', '21', '--email-gate')
  assert.equal(requests[0].url, `${BASE}/recap/shares`)
  assert.deepEqual(requests[0].body, { expires_in_days: 30, email_gate: true })
  assert.deepEqual(requests[1].body, { expires_in_days: 7, email_gate: false })
  assert.deepEqual(requests[2].body, { expires_in_days: 30, email_gate: true })
})

test('shares list shows email_gate, views_count, viewers_count and last_viewed_at', async () => {
  replies = [{ status: 200, data: { collection: [{ id: 5, url: 'https://x/recaps/t', expires_at: '2027-03-31T15:00:00Z', created_by: 'Dana', email_gate: true, views_count: 3, viewers_count: 2, last_viewed_at: '2027-03-03T23:03:00Z' }] } }]
  await run('recaps', 'shares', 'list', '21')
  const text = outText()
  for (const col of ['email_gate', 'views_count', 'viewers_count', 'last_viewed_at']) assert.match(text, new RegExp(col))
  assert.match(text, /2027-03-03T23:03:00Z/)
})
