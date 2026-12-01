import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import type { ActivityCli } from '@shared/activity'
import { activityCommand, activityId, environmentPath, windowsPath } from './system'
import type { ActivitySource } from './types'

const adapters: readonly { cli: ActivityCli; command: string; variable?: string; directory: string; roots: string[] }[] = [
  { cli: 'Codex', command: 'codex', variable: 'CODEX_HOME', directory: '.codex', roots: ['sessions', 'archived_sessions'] },
  { cli: 'Claude Code', command: 'claude', variable: 'CLAUDE_CONFIG_DIR', directory: '.claude', roots: ['projects'] },
  { cli: 'Gemini CLI', command: 'gemini', variable: 'GEMINI_CLI_HOME', directory: '.', roots: ['.gemini/tmp'] },
  { cli: 'Pi', command: 'pi', variable: 'PI_CODING_AGENT_DIR', directory: '.pi/agent', roots: ['sessions'] },
  { cli: 'Grok', command: 'agent', directory: '.grok', roots: ['sessions'] },
]

export interface ActivityDiscoveryOptions {
  home?: string
  env?: NodeJS.ProcessEnv
  wsl?: boolean
}

export async function listDistributions(options: ActivityDiscoveryOptions): Promise<string[]> {
  if (process.platform !== 'win32' || options.wsl === false) return []
  const output = await activityCommand('wsl.exe', ['--list', '--quiet'], { timeout: 5000 }).catch(() => '')
  return output.split(/\r?\n/).map(line => line.replace(/\u0000/g, '').trim())
    .filter(name => name.length > 0 && name.length <= 128 && !/^[*-]|[\\/<>:"|?*\p{Cc}]/u.test(name))
}

async function directoryReadable(directory: string): Promise<boolean> {
  try {
    const handle = await fs.opendir(directory)
    await handle.close()
    return true
  } catch { return false }
}

async function recordSource(adapter: typeof adapters[number], directory: string, installed: boolean, distribution?: string): Promise<ActivitySource | undefined> {
  const resolved = await fs.realpath(directory).catch(() => directory)
  const roots = await Promise.all(adapter.roots.map(async root => {
    const candidate = path.join(resolved, root)
    return fs.realpath(candidate).catch(() => candidate)
  }))
  const readable = (await Promise.all(roots.map(directoryReadable))).some(Boolean)
  if (!installed && !readable) return undefined
  const canonicalDirectory = roots[0]!.replace(/^\\\\wsl\$\\/i, '\\\\wsl.localhost\\')
  return {
    id: activityId(adapter.cli, windowsPath(canonicalDirectory) ? canonicalDirectory.toLowerCase() : canonicalDirectory),
    cli: adapter.cli, directory: roots[0]!, roots,
    environment: distribution ?? 'Windows', distribution, installed, readable,
  }
}

async function currentWindowsPath(env: NodeJS.ProcessEnv): Promise<string[]> {
  const values = [env.Path ?? env.PATH ?? '']
  if (process.platform === 'win32') {
    const results = await Promise.all(
      ['HKCU\\Environment', 'HKLM\\SYSTEM\\CurrentControlSet\\Control\\Session Manager\\Environment'].map(key =>
        activityCommand('reg.exe', ['query', key, '/v', 'Path'], { timeout: 5000 }).catch(() => '')),
    )
    for (const result of results) {
      const value = /^\s*Path\s+REG_(?:EXPAND_)?SZ\s+(.+)$/im.exec(result)?.[1]
      if (value) values.push(value.replace(/%([^%]+)%/g, (match: string, key: string) => env[key] ?? match))
    }
  }
  return [...new Set(values.join(path.delimiter).split(path.delimiter).map(value => value.trim().replace(/^"|"$/g, '')).filter(Boolean))]
}

async function windowsSources(options: ActivityDiscoveryOptions): Promise<ActivitySource[]> {
  const home = options.home ?? os.homedir()
  const env = options.env ?? process.env
  const directories = options.home ? [path.join(home, 'bin')] : [
    path.join(home, '.local', 'bin'),
    path.join(home, 'AppData', 'Roaming', 'npm'),
    ...(await currentWindowsPath(env)),
  ]
  const commands = await Promise.all(adapters.map(async adapter => {
    const directory = (adapter.variable && env[adapter.variable]) || path.join(home, adapter.directory)
    const search = adapter.cli === 'Grok' ? [path.join(home, '.grok', 'bin')] : directories
    const installed = (await Promise.all(search.map(async folder => {
      const candidates = ['', '.exe', '.cmd', '.ps1'].map(extension => path.join(folder, adapter.command + extension))
      return (await Promise.all(candidates.map(candidate => fs.stat(candidate).then(stat => stat.isFile(), () => false)))).some(Boolean)
    }))).some(Boolean)
    return recordSource(adapter, path.resolve(directory), installed)
  }))
  return commands.filter((source): source is ActivitySource => !!source)
}

async function wslSources(distribution: string, signal?: AbortSignal): Promise<ActivitySource[]> {
  // 变量和命令名均来自适配表，由发行版默认用户解析。探测无需运行 CLI。
  const script = adapters.map(adapter => {
    const base = adapter.variable
      ? '"${' + adapter.variable + ':-$HOME/' + adapter.directory + '}"'
      : '"$HOME/' + adapter.directory + '"'
    return 'printf "%s\\t%s\\n" ' + base + ' "$(command -v ' + adapter.command + ' || true)"'
  }).join('\n')
  const output = await activityCommand('wsl.exe', ['--distribution', distribution, '--cd', '/', '--exec', '/bin/sh', '-lc', script], { signal })
  const lines = output.trimEnd().split(/\r?\n/)
  if (lines.length !== adapters.length) throw new Error('WSL 返回的 CLI 路径格式无效')
  const results = await Promise.all(adapters.map(async (adapter, index) => {
    const [directory, command = ''] = lines[index]!.split('\t')
    if (!directory?.startsWith('/')) return undefined
    const absolute = environmentPath(directory, distribution)
    let installed = command.startsWith('/') && !windowsPath(command)
    if (windowsPath(command) && ['Gemini CLI', 'Pi'].includes(adapter.cli) && !/\.exe$/i.test(command)) {
      const shim = await fs.readFile(environmentPath(command), 'utf8').catch(() => '')
      installed = shim.startsWith('#!') && /\bexec (?:node|"\$basedir\/node") /.test(shim)
    }
    return recordSource(adapter, absolute, installed, distribution)
  }))
  return results.filter((source): source is ActivitySource => !!source)
}

export async function discoverSources(distributions: string[], options: ActivityDiscoveryOptions, signal?: AbortSignal): Promise<{
  sources: ActivitySource[]; errors: string[]
}> {
  const sources = await windowsSources(options)
  const errors: string[] = []
  for (const distribution of distributions) {
    signal?.throwIfAborted()
    try { sources.push(...await wslSources(distribution, signal)) }
    catch { errors.push(distribution + ' 的 CLI 探测失败') }
  }
  const unique = new Map<string, ActivitySource>()
  for (const source of sources) {
    const existing = unique.get(source.id)
    if (existing) {
      existing.roots = [...new Set([...existing.roots, ...source.roots])]
      existing.installed ||= source.installed
      existing.readable ||= source.readable
    } else unique.set(source.id, source)
  }
  return { sources: [...unique.values()], errors }
}
