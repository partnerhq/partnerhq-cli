import chalk from 'chalk'

/** Parse a boolean CLI value: true/false, yes/no, 1/0 (any case). Anything else exits 1 instead of silently meaning false. */
export function parseBool(value: unknown, flag: string): boolean {
  const v = String(value).trim().toLowerCase()
  if (['true', 'yes', '1'].includes(v)) return true
  if (['false', 'no', '0'].includes(v)) return false
  console.error(chalk.red('✗') + ` Invalid value "${value}" for ${flag}. Use true or false.`)
  process.exit(1)
}
