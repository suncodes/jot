export interface FileEntry { path: string; title: string }

export function displayParent(path: string): string {
  if (path.startsWith('jot://')) return '工作区'
  const parent = path.split('/').slice(0, -1).join('/')
  return parent.replace(/^content\/?/, '') || '内容根目录'
}

export function fileContexts(entries: FileEntry[]): Map<string, string> {
  const contexts = new Map<string, string>()
  const groups = new Map<string, FileEntry[]>()
  for (const entry of entries) {
    const key = entry.title.toLocaleLowerCase()
    groups.set(key, [...(groups.get(key) ?? []), entry])
  }
  for (const group of groups.values()) {
    if (group.length < 2) continue
    for (const entry of group) {
      const parts = displayParent(entry.path).split('/')
      let context = parts.join('/')
      for (let depth = 1; depth <= parts.length; depth++) {
        const suffix = parts.slice(-depth).join('/')
        if (group.every(other => other.path === entry.path || displayParent(other.path).split('/').slice(-depth).join('/').toLocaleLowerCase() !== suffix.toLocaleLowerCase())) {
          context = suffix
          break
        }
      }
      if (group.some(other => other.path !== entry.path && displayParent(other.path).toLocaleLowerCase() === displayParent(entry.path).toLocaleLowerCase())) context = entry.path
      contexts.set(entry.path, context)
    }
  }
  return contexts
}

export function matchesFile(entry: FileEntry, query: string): boolean {
  const text = (entry.title + ' ' + entry.path).toLocaleLowerCase()
  return query.trim().toLocaleLowerCase().split(/\s+/).every(word => text.includes(word))
}
