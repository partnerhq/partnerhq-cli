import axios, { AxiosInstance, AxiosError, AxiosResponse } from 'axios'
import ora from 'ora'
import chalk from 'chalk'
import fs from 'fs'
import { getToken, getBaseUrl, resolveEnvironment, getMasquerade, Environment } from './config'

export const MASQUERADE_HEADER = 'X-PHQ-Masquerade-As'

/** Bearer token plus the masquerade header when one is active. */
export function authHeaders(env: Environment): Record<string, string> {
  const headers: Record<string, string> = { Authorization: `Bearer ${getToken(env)}` }
  const masquerade = getMasquerade(env)
  if (masquerade) headers[MASQUERADE_HEADER] = String(masquerade.id)
  return headers
}

/** Tripwire: never let a masqueraded session silently run as the admin. */
function verifyMasquerade(env: Environment, response: AxiosResponse): AxiosResponse {
  const masquerade = getMasquerade(env)
  if (masquerade && response.headers['x-phq-masquerading-as'] !== String(masquerade.id)) {
    console.error(
      chalk.red('✗') + ` Server did not confirm the masquerade as ${masquerade.email}. ` +
      'Stopping. Run `phq whoami` to check who you are acting as.'
    )
    process.exit(1)
  }
  return response
}

/**
 * Error bodies fetched with responseType 'arraybuffer' (PDF downloads) arrive as
 * a Buffer/ArrayBuffer. Decode them to JSON, or text when not JSON, so the
 * server's message is printed instead of a byte dump.
 */
export function decodeErrorBody(data: unknown): unknown {
  let bytes: Uint8Array | undefined
  if (data instanceof ArrayBuffer) bytes = new Uint8Array(data)
  else if (ArrayBuffer.isView(data)) bytes = new Uint8Array(data.buffer, data.byteOffset, data.byteLength)
  if (!bytes) return data
  const text = Buffer.from(bytes).toString('utf8')
  try {
    return JSON.parse(text)
  } catch {
    return text
  }
}

export interface PaginatedResponse<T> {
  current_page: number
  per_page: number
  total_entries: number
  collection: T[]
}

export interface ApiOptions {
  test: boolean
}

export function createClient(opts: ApiOptions): AxiosInstance {
  const env = resolveEnvironment(opts.test)
  const token = getToken(env)
  const baseURL = getBaseUrl(opts.test)

  if (!token) {
    const loginCmd = opts.test
      ? chalk.cyan("'phq auth login --test'")
      : chalk.cyan("'phq auth login'")
    console.error(chalk.red('✗') + ` Not authenticated. Run ${loginCmd} first.`)
    process.exit(1)
  }

  const client = axios.create({
    baseURL,
    headers: {
      ...authHeaders(env),
      'Content-Type': 'application/json',
      Accept: 'application/json',
    },
    paramsSerializer: { serialize: serializeRailsParams },
  })

  client.interceptors.response.use(
    (response) => verifyMasquerade(env, response),
    (error: AxiosError) => {
      if (error.response) {
        const status = error.response.status
        const data = decodeErrorBody(error.response.data) as Record<string, unknown>

        if (status === 401) {
          const loginCmd = opts.test ? "'phq auth login --test'" : "'phq auth login'"
          console.error(chalk.red('✗') + ` Unauthorized. Run ${chalk.cyan(loginCmd)} to re-authenticate.`)
          process.exit(1)
        }

        if (status === 404) {
          console.error(
            chalk.red('✗') + ' Resource not found.\n' +
            chalk.dim(
              '  Hint: Your --event or --partnership may be incorrect for this environment.\n' +
              "  Run 'phq whoami' to check your current context, or\n" +
              "  'phq my-events list' to find your correct event permalink and partnership ID."
            )
          )
          process.exit(1)
        }

        const errors = data?.errors ?? data?.error ?? data
        const label = status >= 500 ? 'Server error' : 'Request failed'
        console.error(chalk.red('✗') + ` ${label} (${status}):`, JSON.stringify(errors, null, 2))
        process.exit(1)
      } else if (error.request) {
        if (opts.test && (error.code === 'ECONNREFUSED' || error.code === 'ENOTFOUND')) {
          console.error(
            chalk.red('✗') +
            ` Could not connect to ${chalk.bold(getBaseUrl(true))}. Is your local server running?`
          )
        } else {
          console.error(chalk.red('✗') + ' No response received from server. Check your network connection.')
        }
        process.exit(1)
      }
      return Promise.reject(error)
    }
  )

  return client
}

export function createUnauthenticatedClient(opts: ApiOptions): AxiosInstance {
  const baseURL = getBaseUrl(opts.test)
  return axios.create({
    baseURL,
    headers: {
      'Content-Type': 'application/json',
      Accept: 'application/json',
    },
    paramsSerializer: { serialize: serializeRailsParams },
  })
}

/**
 * Wrap an async API call with a loading spinner.
 * The spinner shows `message` while loading, a checkmark on success,
 * and stops silently on failure (the error interceptor handles output).
 */
export async function withSpinner<T>(
  message: string,
  fn: () => Promise<AxiosResponse<T>>
): Promise<AxiosResponse<T>> {
  const spinner = ora(message).start()
  try {
    const result = await fn()
    spinner.succeed()
    return result
  } catch (err) {
    spinner.stop()
    throw err
  }
}

export type FilterParams = Record<string, string | string[]>

/**
 * Parse repeatable `--filter predicate=value` flags into a Ransack `q` hash.
 * A key ending in `[]` (e.g. `status_in[]=open`) always yields an array, and a
 * key given more than once collects every value instead of keeping the last.
 */
export function buildFilterParams(filters: string[]): FilterParams {
  const q: FilterParams = {}
  const seen = new Set<string>()
  for (const f of filters) {
    const idx = f.indexOf('=')
    if (idx === -1) {
      console.error(chalk.red('✗') + ` Invalid filter "${f}". Filters must be in the format "predicate=value".`)
      process.exit(1)
    }
    const rawKey = f.slice(0, idx).trim()
    const value = f.slice(idx + 1).trim()
    const isArrayKey = rawKey.endsWith('[]')
    const key = isArrayKey ? rawKey.slice(0, -2) : rawKey
    const existing = q[key]
    if (isArrayKey || seen.has(key)) {
      const values = existing === undefined ? [] : Array.isArray(existing) ? existing : [existing]
      q[key] = [...values, value]
    } else {
      q[key] = value
    }
    seen.add(key)
  }
  return q
}

/**
 * Serialize query params the way Rails/Rack parses them: nested objects as
 * `q[key]=v` and arrays as `q[key][]=v1&q[key][]=v2`. Axios' default encoder
 * emits `q[key][0]=v1`, which Rack reads as a hash rather than an array.
 */
export function serializeRailsParams(params: Record<string, unknown>): string {
  const parts: string[] = []
  const visit = (prefix: string, value: unknown): void => {
    if (value === undefined || value === null) return
    if (Array.isArray(value)) {
      for (const v of value) visit(`${prefix}[]`, v)
    } else if (typeof value === 'object' && !(value instanceof Date)) {
      for (const [k, v] of Object.entries(value as Record<string, unknown>)) visit(`${prefix}[${k}]`, v)
    } else {
      const str = value instanceof Date ? value.toISOString() : String(value)
      parts.push(`${encodeURIComponent(prefix).replace(/%5B/g, '[').replace(/%5D/g, ']')}=${encodeURIComponent(str)}`)
    }
  }
  for (const [k, v] of Object.entries(params)) visit(k, v)
  return parts.join('&')
}

/**
 * Multipart-aware client. Same auth + interceptors as createClient,
 * but the Authorization header is set per request and the Content-Type
 * is left to axios so it can fill in the multipart boundary from FormData.
 */
export function createMultipartClient(opts: ApiOptions): AxiosInstance {
  const env = resolveEnvironment(opts.test)
  const token = getToken(env)
  const baseURL = getBaseUrl(opts.test)

  if (!token) {
    const loginCmd = opts.test
      ? chalk.cyan("'phq auth login --test'")
      : chalk.cyan("'phq auth login'")
    console.error(chalk.red('✗') + ` Not authenticated. Run ${loginCmd} first.`)
    process.exit(1)
  }

  const client = axios.create({
    baseURL,
    headers: {
      ...authHeaders(env),
      Accept: 'application/json',
    },
    maxBodyLength: Infinity,
    maxContentLength: Infinity,
    paramsSerializer: { serialize: serializeRailsParams },
  })

  client.interceptors.response.use(
    (response) => verifyMasquerade(env, response),
    (error: AxiosError) => {
      if (error.response) {
        const status = error.response.status
        const data = decodeErrorBody(error.response.data) as Record<string, unknown>
        if (status === 401) {
          const loginCmd = opts.test ? "'phq auth login --test'" : "'phq auth login'"
          console.error(chalk.red('✗') + ` Unauthorized. Run ${chalk.cyan(loginCmd)} to re-authenticate.`)
          process.exit(1)
        }
        if (status === 404) {
          console.error(
            chalk.red('✗') + ' Resource not found.\n' +
            chalk.dim(
              '  Hint: Your --event or --partnership may be incorrect for this environment.\n' +
              "  Run 'phq whoami' to check your current context, or\n" +
              "  'phq my-events list' to find your correct event permalink and partnership ID."
            )
          )
          process.exit(1)
        }
        if (status === 400) {
          const errors = data?.errors ?? data?.error ?? data
          console.error(chalk.red('✗') + ' Bad request:', JSON.stringify(errors, null, 2))
          process.exit(1)
        }
        if (status === 500) {
          const errors = data?.errors ?? data?.error ?? 'Internal server error'
          console.error(chalk.red('✗') + ' Server error:', JSON.stringify(errors, null, 2))
          process.exit(1)
        }
      } else if (error.request) {
        if (opts.test && (error.code === 'ECONNREFUSED' || error.code === 'ENOTFOUND')) {
          console.error(
            chalk.red('✗') +
            ` Could not connect to ${chalk.bold(getBaseUrl(true))}. Is your local server running?`
          )
        } else {
          console.error(chalk.red('✗') + ' No response received from server. Check your network connection.')
        }
        process.exit(1)
      }
      return Promise.reject(error)
    }
  )

  return client
}

/**
 * GET a path with maxRedirects: 0 and return the Location header value.
 * Used to capture signed S3 URLs from partner-uploads `show` endpoints
 * (which respond with `303 See Other`).
 *
 * Requires a client whose interceptors do NOT exit on 3xx — we intercept
 * the redirect ourselves via validateStatus.
 */
export async function getRedirectLocation(
  client: AxiosInstance,
  path: string
): Promise<string> {
  const res = await client.get(path, {
    maxRedirects: 0,
    validateStatus: (status) => status >= 200 && status < 400,
  })
  const location = (res.headers['location'] as string | undefined) ?? undefined
  if (!location) {
    console.error(chalk.red('✗') + ` Expected redirect from ${path}, got status ${res.status} with no Location header.`)
    process.exit(1)
  }
  return location
}

/**
 * Stream a remote URL (e.g. a signed S3 URL) to a local file path.
 * Uses an unauthenticated axios instance — the URL is presigned and
 * any extra Authorization header would be incorrect.
 */
// Relative URLs (filesystem storage, not S3) resolve against the API host.
export async function downloadToFile(url: string, outputPath: string, baseUrl?: string): Promise<void> {
  const res = await axios.get(baseUrl ? new URL(url, baseUrl).toString() : url, {
    responseType: 'stream',
    maxBodyLength: Infinity,
    maxContentLength: Infinity,
  })
  await new Promise<void>((resolve, reject) => {
    const writer = fs.createWriteStream(outputPath)
    res.data.pipe(writer)
    writer.on('finish', resolve)
    writer.on('error', reject)
    res.data.on('error', reject)
  })
}
