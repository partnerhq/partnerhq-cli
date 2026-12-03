import path from 'path'
import { Command } from 'commander'
import { createClient, downloadToFile, withSpinner } from '../../api-client'
import { printObject, printRows, printSuccess, printError, printBanner } from '../../output'
import { getGlobalOpts, requireEventAndPartnership } from '../../global-opts'
import { getBaseUrl } from '../../config'

const ZIP_POLL_INTERVAL_MS = 2000
const ZIP_TIMEOUT_MS = 5 * 60 * 1000

interface Entry { id: number; name: string }

export function registerPartnerFileLibraryCommands(cmd: Command): void {
  const lib = cmd
    .command('file-library')
    .description('Browse and download files from a file library field (uploads and edits are web-only)')

  const base = (event: string, partnership: string, id: string) =>
    `/api/v1/e/${event}/p/${partnership}/partner/file_libraries/${id}`

  lib
    .command('show <custom_field_id>')
    .description('List the entries (files and folders) in a file library')
    .action(async (id, _opts, cmd) => {
      const g = getGlobalOpts(cmd)
      printBanner(g.test, g.json)
      const { event, partnership } = requireEventAndPartnership(g)
      const client = createClient({ test: g.test })
      const response = await withSpinner('Fetching file library...', () => client.get(base(event, partnership, id)))
      if (g.json) {
        console.log(JSON.stringify(response.data, null, 2))
        return
      }
      console.log(`${response.data.name} (id ${response.data.id})`)
      printRows(response.data.entries ?? [], ['id', 'parent_id', 'kind', 'name', 'position', 'size', 'content_type'], { json: false })
    })

  lib
    .command('download <custom_field_id> <entry_id>')
    .description('Download one file')
    .option('--out <path>', 'Local path (default: the entry name)')
    .action(async (id, entryId, opts, cmd) => {
      const g = getGlobalOpts(cmd)
      printBanner(g.test, g.json)
      const { event, partnership } = requireEventAndPartnership(g)
      const client = createClient({ test: g.test })
      let out: string | undefined = opts.out
      if (!out) {
        const show = await withSpinner('Fetching file library...', () => client.get(base(event, partnership, id)))
        const entry = (show.data.entries as Entry[]).find((e) => String(e.id) === String(entryId))
        out = entry ? path.basename(entry.name) : `entry-${entryId}`
      }
      const res = await withSpinner('Requesting download link...', () =>
        client.get(`${base(event, partnership, id)}/entries/${entryId}/download`)
      )
      const outputPath = path.resolve(out)
      await downloadToFile(res.data.url, outputPath, getBaseUrl(g.test))
      printSuccess(`Wrote ${outputPath}`)
    })

  lib
    .command('zip <custom_field_id>')
    .description('Build a ZIP of the library (or one folder) and download it')
    .option('--folder <entry_id>', 'Only this folder')
    .option('--out <path>', 'Local path (default: file-library-<id>.zip)')
    .action(async (id, opts, cmd) => {
      const g = getGlobalOpts(cmd)
      printBanner(g.test, g.json)
      const { event, partnership } = requireEventAndPartnership(g)
      const client = createClient({ test: g.test })
      const zipsPath = `${base(event, partnership, id)}/zips`
      let zip = (await withSpinner('Requesting ZIP...', () =>
        client.post(zipsPath, { folder_id: opts.folder })
      )).data
      const deadline = Date.now() + ZIP_TIMEOUT_MS
      while (!zip.url) {
        if (Date.now() > deadline) {
          printError('Timed out waiting for the ZIP to build.')
          process.exit(1)
        }
        await new Promise((r) => setTimeout(r, ZIP_POLL_INTERVAL_MS))
        zip = (await client.get(`${zipsPath}/${zip.id}`)).data
      }
      const outputPath = path.resolve(opts.out ?? `file-library-${id}.zip`)
      await downloadToFile(zip.url, outputPath, getBaseUrl(g.test))
      if (g.json) printObject({ ...zip, path: outputPath }, { json: true })
      else printSuccess(`Wrote ${outputPath}`)
    })
}
