import { createReadStream } from 'node:fs'
import fs from 'node:fs/promises'
import path from 'node:path'

export async function activityFiles(directory: string, accept: (name: string) => boolean, depth = 5): Promise<string[]> {
  const entries = await fs.readdir(directory, { withFileTypes: true }).catch(error => {
    if (error.code === 'ENOENT' || error.code === 'ENOTDIR') return []
    throw error
  })
  const files: string[] = []
  for (const entry of entries) {
    const child = path.join(directory, entry.name)
    if (entry.isDirectory() && depth > 0) files.push(...await activityFiles(child, accept, depth - 1))
    else if (entry.isFile() && accept(entry.name)) files.push(child)
  }
  return files
}

export function jsonObject(text: string): Record<string, unknown> | undefined {
  try {
    const value: unknown = JSON.parse(text)
    if (value && typeof value === 'object' && !Array.isArray(value)) return value as Record<string, unknown>
  } catch {}
  return undefined
}

/** 只确认已完整换行的记录。大行可跳过，末尾半行留到下次。 */
export async function readLines(file: string, start: number, end: number, read: (line: string, offset: number) => void | false, signal?: AbortSignal): Promise<number> {
  if (start >= end) return start
  let offset = start
  let position = start
  let parts: Buffer[] = []
  let length = 0
  const maxLine = 8 * 1024 * 1024
  const stream = createReadStream(file, { start, end: end - 1, signal })
  for await (const chunk of stream as AsyncIterable<Buffer>) {
    let from = 0
    for (let newline = chunk.indexOf(10); newline >= 0; newline = chunk.indexOf(10, from)) {
      const part = chunk.subarray(from, newline)
      if (length + part.length <= maxLine) {
        const line = (parts.length ? Buffer.concat([...parts, part]) : part).toString('utf8').trim()
        if (line && read(line, offset) === false) return position + newline + 1
      }
      length = 0
      parts = []
      from = newline + 1
      offset = position + from
    }
    const rest = chunk.subarray(from)
    length += rest.length
    if (length <= maxLine) parts.push(rest)
    else parts = []
    position += chunk.length
  }
  return offset
}
