import { defineStore } from 'pinia'
import { computed, ref, watch } from 'vue'
import { mappedPath, type PathChange } from '@shared/files'
import { invoke } from '@/api'
import { useAppStore } from './app'
import { useToastsStore } from './toasts'
import { prepareContentAction } from '@/utils/pendingEdits'
import { fileContexts, type FileEntry } from '@/utils/fileNavigation'

/** 不对应文件的特殊标签页用这种路径 */
export const LIBRARY_TAB = 'jot://library'
export const REVIEW_TAB = 'jot://review'
export const ARCHIVE_TAB = 'jot://archive'
export const TODAY_TAB = 'jot://today'
export const TRASH_TAB = 'jot://trash'
export const CAPABILITIES_TAB = 'jot://capabilities'
export const TAXONOMY_TAB = 'jot://taxonomy'

export interface Tab {
  /** 仅在本次界面中标识标签页，移动文件时保留编辑组件。 */
  key: string
  path: string
  title: string
  /** 打开后要定位到的文件行号；每次定位后加一，同一行也能再次触发 */
  line?: number
  lineTick: number
  reader?: 'summary' | 'source'
  startEditing?: boolean
  preview?: boolean
}

const titleOf = (path: string) => path.split('/').pop()!.replace(/\.(md|markdown)$/i, '')

/** 内容区的标签页。同一个文件不重复打开。 */
export const useTabsStore = defineStore('tabs', () => {
  const tabs = ref<Tab[]>([])
  const activePath = ref<string | null>(null)
  const quickOpen = ref(false)
  const recent = ref<FileEntry[]>([])
  const visitOrder = ref<string[]>([])
  const contexts = computed(() => fileContexts(tabs.value))
  let switchOrder: string[] | null = null
  let openSequence = 0
  /** 要展开属性面板的文件（在“待整理”里点了“修改”） */
  const editProps = ref<string | null>(null)
  const active = computed(() => tabs.value.find((t) => t.path === activePath.value) ?? null)

  function visit(path: string): void {
    if (!switchOrder) visitOrder.value = [path, ...visitOrder.value.filter(value => value !== path)]
    if (path.startsWith('jot://')) return
    const tab = tabs.value.find(tab => tab.path === path)
    if (tab) recent.value = [{ path, title: tab.title }, ...recent.value.filter(entry => entry.path !== path)].slice(0, 60)
  }
  watch(activePath, path => { if (path) visit(path) }, { flush: 'sync' })
  watch(() => useAppStore().vault.path, () => {
    openSequence++
    tabs.value = []; activePath.value = null; recent.value = []; visitOrder.value = []
    switchOrder = null; quickOpen.value = false
  })
  function keep(path: string): void {
    const tab = tabs.value.find(tab => tab.path === path || tab.key === path)
    if (tab) tab.preview = false
  }
  function endCycle(): void {
    switchOrder = null
    if (activePath.value) visit(activePath.value)
  }
  function activate(path: string): void {
    if (!tabs.value.some(tab => tab.path === path)) return
    endCycle()
    useAppStore().showSettings = false
    activePath.value = path
  }

  /** 单击复用唯一预览标签；显式新开或开始编辑后保留，不替换已有工作。 */
  async function open(path: string, opts: { newTab?: boolean; line?: number; title?: string; reader?: 'summary' | 'source'; startEditing?: boolean } = {}): Promise<boolean> {
    const request = ++openSequence
    const vault = useAppStore().vault.path
    endCycle()
    if (!path.startsWith('jot://')) {
      const resolved = await invoke('library:resolve', { path })
      if (resolved.ok && resolved.data?.kind === 'file') {
        if (opts.line) opts.reader = path === resolved.data.summaryPath ? 'summary' : 'source'
        path = resolved.data.path
        opts.title = resolved.data.title
      }
    }
    if (request !== openSequence || vault !== useAppStore().vault.path) return false
    const existing = tabs.value.find((t) => t.path === path)
    if (existing) {
      useAppStore().showSettings = false
      if (opts.newTab || opts.startEditing) existing.preview = false
      if (opts.startEditing) existing.startEditing = true
      if (opts.reader !== undefined) existing.reader = opts.reader
      if (opts.line !== undefined) { existing.line = opts.line; existing.lineTick++ }
      activePath.value = existing.path
      visit(existing.path)
      return true
    }
    const preview = !opts.newTab && !opts.startEditing && !path.startsWith('jot://')
    const replacing = preview ? tabs.value.find(tab => tab.preview) : undefined
    if (replacing) {
      const wasActive = activePath.value
      try { await prepareContentAction(replacing.path) }
      catch (e) { useToastsStore().error((e as Error).message); return false }
      if (request !== openSequence || vault !== useAppStore().vault.path || activePath.value !== wasActive) return false
    }
    useAppStore().showSettings = false
    const tab: Tab = { key: crypto.randomUUID(), path, title: opts.title ?? titleOf(path), line: opts.line, lineTick: 0, reader: opts.reader, startEditing: opts.startEditing, preview }
    const i = tabs.value.findIndex((t) => t.path === activePath.value)
    const replaceIndex = replacing?.preview ? tabs.value.findIndex(tab => tab.key === replacing.key) : -1
    if (replaceIndex >= 0) tabs.value.splice(replaceIndex, 1, tab)
    else tabs.value.splice(i + 1, 0, tab)
    activePath.value = path
    return true
  }

  const closing = new Set<string>()
  async function close(path: string): Promise<void> {
    if (closing.has(path)) return
    closing.add(path)
    try {
      await prepareContentAction(path)
      const i = tabs.value.findIndex((t) => t.path === path)
      if (i < 0) return
      tabs.value.splice(i, 1)
      visitOrder.value = visitOrder.value.filter(value => value !== path)
      switchOrder = null
      if (activePath.value === path) activePath.value = (tabs.value[i] ?? tabs.value[i - 1])?.path ?? null
    } catch (e) { useToastsStore().error((e as Error).message) }
    finally { closing.delete(path) }
  }

  const batchClosing = ref(false)
  async function closeRelative(path: string, side: 'others' | 'left' | 'right'): Promise<void> {
    if (batchClosing.value) return
    const index = tabs.value.findIndex(tab => tab.path === path), anchor = tabs.value[index]
    if (!anchor) return
    const targets = tabs.value.filter((_tab, position) => side === 'others' ? position !== index : side === 'left' ? position < index : position > index)
      .map(tab => ({ key: tab.key, path: tab.path }))
    if (!targets.length) return
    batchClosing.value = true
    try {
      // 全部保存成功后才移除标签；任何冲突保留原标签，避免部分关闭。
      for (const tab of targets) await prepareContentAction(tab.path)
      if (!tabs.value.some(tab => tab.key === anchor.key) || targets.some(target => tabs.value.find(tab => tab.key === target.key)?.path !== target.path)) return
      const keys = new Set(targets.map(tab => tab.key))
      const activeClosed = tabs.value.some(tab => tab.path === activePath.value && keys.has(tab.key))
      tabs.value = tabs.value.filter(tab => !keys.has(tab.key))
      visitOrder.value = visitOrder.value.filter(path => tabs.value.some(tab => tab.path === path))
      switchOrder = null
      if (activeClosed) activePath.value = anchor.path
    } catch (error) { useToastsStore().error((error as Error).message) }
    finally { batchClosing.value = false }
  }
  function cycle(step: 1 | -1): void {
    if (tabs.value.length < 2) return
    switchOrder ??= [...new Set([...visitOrder.value, ...tabs.value.map(tab => tab.path)])].filter(path => tabs.value.some(tab => tab.path === path))
    const index = switchOrder.indexOf(activePath.value ?? '')
    activePath.value = switchOrder[(index + step + switchOrder.length) % switchOrder.length]!
  }

  function move(from: number, to: number): void {
    const [tab] = tabs.value.splice(from, 1)
    if (tab) tabs.value.splice(to, 0, tab)
  }

  /** 文件改名或移动后，标签页跟着换路径 */
  function retarget(oldPath: string, newPath: string): void {
    if (oldPath === newPath || oldPath.startsWith('jot://')) return
    recent.value = recent.value.map(entry => entry.path === oldPath ? { path: newPath, title: titleOf(newPath) } : entry)
    visitOrder.value = visitOrder.value.map(path => path === oldPath ? newPath : path)
    switchOrder = null
    const tab = tabs.value.find((t) => t.path === oldPath)
    if (!tab) return
    tab.path = newPath
    tab.title = titleOf(newPath)
    if (activePath.value === oldPath) activePath.value = newPath
  }

  function setTitle(path: string, title: string): void {
    const tab = tabs.value.find((t) => t.path === path)
    if (tab && title) tab.title = title
    const entry = recent.value.find(entry => entry.path === path)
    if (entry && title) entry.title = title
  }

  function applyMoves(changes: PathChange[]): void {
    const paths = new Set([...tabs.value.map(tab => tab.path), ...recent.value.map(entry => entry.path)])
    for (const path of paths) retarget(path, mappedPath(path, changes))
  }

  return { tabs, activePath, active, editProps, quickOpen, recent, contexts, open, activate, keep, close, closeRelative, batchClosing, cycle, endCycle, move, retarget, applyMoves, setTitle }
})
