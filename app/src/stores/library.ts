import { defineStore } from 'pinia'
import { computed, reactive, ref, watch } from 'vue'
import type { FileState, LibraryKind, LibraryQuery, TreeNode } from '@shared/types'
import type { ContentCollection } from '@shared/storage'
import { mappedPath, type DirectoryItem, type PathChange } from '@shared/files'
import { call } from '@/api'
import { LIBRARY_TAB, useTabsStore } from './tabs'
import { useAppStore } from './app'
import { useToastsStore } from './toasts'
import { t } from '@/strings'

export type LibraryScope = { collection: ContentCollection; directoryPath?: never } | { directoryPath: string; collection?: never }
const scopeKey = (scope: LibraryScope) => scope.directoryPath ? 'directory:' + scope.directoryPath : 'collection:' + scope.collection
const initialView = (scope: LibraryScope) => ({
  filters: { kind: '' as LibraryKind | '', text: '', sort: (scope.collection === 'ideas' ? 'created' : 'updated') as NonNullable<LibraryQuery['sort']>, fileState: '' as FileState | '', month: '', tag: '', page: 1 },
  scrollTop: 0,
})
/** content 是隐藏根；各逻辑入口与实际目录只在本次打开的库内记住列表状态。 */
export const useLibraryStore = defineStore('library', () => {
  const scope = ref<LibraryScope>({ collection: 'all' })
  const view = ref(initialView(scope.value))
  const remembered = new Map<string, ReturnType<typeof initialView>>()
  let restoring = false
  const filters = computed(() => view.value.filters)
  const scrollTop = computed({ get: () => view.value.scrollTop, set: (value: number) => { view.value.scrollTop = value } })
  const directories = reactive<Record<string, DirectoryItem[]>>({})
  const files = reactive<Record<string, TreeNode[]>>({})
  const expanded = reactive(new Set<string>())
  const all = ref<DirectoryItem[]>([])
  const focusedPath = ref('')
  const treeScrollTop = ref(0)
  const directoryToReveal = ref('')
  const focusViews = new Map<string, { expanded: string[]; scrollTop: number }>()
  const current = computed(() => all.value.find(d => d.path === scope.value.directoryPath) ?? null)
  const ancestors = computed(() => current.value ? all.value.filter(d => current.value!.path.startsWith(d.path + '/')).sort((a, b) => a.path.length - b.path.length) : [])
  const roots = computed(() => directories.root ?? [])
  const visibleRoots = computed(() => focusedPath.value ? directories[focusedPath.value] ?? [] : roots.value)
  const rootFiles = computed(() => files[focusedPath.value || 'content'] ?? [])
  const children = computed(() => scope.value.directoryPath ? directories[scope.value.directoryPath] ?? [] : [])
  const title = computed(() => scope.value.directoryPath ? current.value?.name ?? t.directory.unavailable : t.library[scope.value.collection!])
  const unavailable = computed(() => !!scope.value.directoryPath && !current.value)
  watch(() => [filters.value.kind, filters.value.text, filters.value.sort, filters.value.fileState, filters.value.month, filters.value.tag], () => {
    if (!restoring) { filters.value.page = 1; scrollTop.value = 0 }
  }, { flush: 'sync' })
  watch(() => useAppStore().vault.path, () => {
    restoring = true
    remembered.clear()
    scope.value = { collection: 'all' }
    view.value = initialView(scope.value)
    all.value = []
    for (const key of Object.keys(directories)) delete directories[key]
    for (const key of Object.keys(files)) delete files[key]
    expanded.clear()
    focusViews.clear()
    focusedPath.value = ''
    treeScrollTop.value = 0
    directoryToReveal.value = ''
    sequence++
    restoring = false
  })
  let sequence = 0
  async function refresh(): Promise<void> {
    const request = ++sequence
    const tree = await call('vault:tree', { dir: 'content' })
    if (request !== sequence) return
    const result: DirectoryItem[] = []
    const collect = (nodes: TreeNode[]): void => {
      for (const node of nodes) if (node.kind === 'dir') {
        result.push({ path: node.path, name: node.name, hasChildren: !!node.children?.length })
        collect(node.children ?? [])
      }
    }
    collect(tree)
    all.value = result
    for (const key of Object.keys(directories)) delete directories[key]
    for (const key of Object.keys(files)) delete files[key]
    const collectFiles = (nodes: TreeNode[], parent: string): void => {
      files[parent] = nodes.filter(node => node.kind === 'file')
      for (const node of nodes) if (node.kind === 'dir') collectFiles(node.children ?? [], node.path)
    }
    collectFiles(tree, 'content')
    for (const dir of result) {
      const parent = dir.path.split('/').slice(0, -1).join('/')
      const key = parent === 'content' ? 'root' : parent
      ;(directories[key] ??= []).push(dir)
    }
    for (const path of [...expanded]) if (!result.some(dir => dir.path === path)) expanded.delete(path)
    if (focusedPath.value && !result.some(dir => dir.path === focusedPath.value)) focusDirectory('')
  }
  function focusDirectory(path: string): void {
    if (path === 'content') path = ''
    if (path === focusedPath.value || path && !all.value.some(dir => dir.path === path)) return
    focusViews.set(focusedPath.value, { expanded: [...expanded], scrollTop: treeScrollTop.value })
    const saved = focusViews.get(path)
    if (saved) { expanded.clear(); saved.expanded.forEach(value => expanded.add(value)) }
    treeScrollTop.value = saved?.scrollTop ?? 0
    focusedPath.value = path
  }
  function focusParent(): void {
    focusDirectory(focusedPath.value.split('/').slice(0, -1).join('/'))
  }
  async function loadChildren(): Promise<void> { await refresh() }
  function toggle(path: string): void {
    if (expanded.has(path)) expanded.delete(path)
    else expanded.add(path)
  }
  function branches(path?: string): DirectoryItem[] {
    return all.value.filter(dir => dir.hasChildren && (!path || dir.path === path || dir.path.startsWith(path + '/')))
  }
  function branchExpanded(path?: string): boolean {
    const items = branches(path)
    return items.length > 0 && items.every(dir => expanded.has(dir.path))
  }
  function toggleBranch(path?: string): void {
    const items = branches(path)
    const collapse = branchExpanded(path)
    if (collapse) {
      for (const expandedPath of [...expanded]) if (!path || expandedPath === path || expandedPath.startsWith(path + '/')) expanded.delete(expandedPath)
    } else for (const dir of items) expanded.add(dir.path)
  }
  const canExpand = computed(() => all.value.some(dir => dir.hasChildren))
  function revealDirectory(path: string): void {
    if (focusedPath.value && path !== focusedPath.value && !path.startsWith(focusedPath.value + '/')) focusDirectory('')
    for (const dir of all.value) if (path.startsWith(dir.path + '/')) expanded.add(dir.path)
  }
  function revealFile(path: string): void {
    const parent = path.split('/').slice(0, -1).join('/')
    revealDirectory(parent)
    if (parent !== 'content') expanded.add(parent)
  }
  function locationFor(path: string | null): LibraryScope | null {
    if (!path) return null
    if (path.startsWith('ideas/')) return { collection: 'ideas' }
    if (path.startsWith('inbox/')) return { collection: 'pending' }
    if (!path.startsWith('content/')) return null
    const parent = path.split('/').slice(0, -1).join('/')
    if (parent === 'content') return { collection: 'all' }
    return all.value.some(dir => dir.path === parent) ? { directoryPath: parent } : null
  }
  function applyMoves(changes: PathChange[]): void {
    if (scope.value.directoryPath) scope.value = { directoryPath: mappedPath(scope.value.directoryPath, changes) }
    for (const [key, state] of [...remembered]) if (key.startsWith('directory:')) {
      const next = 'directory:' + mappedPath(key.slice(10), changes)
      if (next !== key) { remembered.delete(key); remembered.set(next, state) }
    }
    const paths = [...expanded].map(path => mappedPath(path, changes))
    expanded.clear(); paths.forEach(path => expanded.add(path))
    focusedPath.value = mappedPath(focusedPath.value, changes)
    for (const [key, state] of [...focusViews]) {
      focusViews.delete(key)
      focusViews.set(mappedPath(key, changes), { ...state, expanded: state.expanded.map(path => mappedPath(path, changes)) })
    }
  }
  function clearFilters(): void {
    Object.assign(filters.value, initialView(scope.value).filters)
    scrollTop.value = 0
  }
  function select(next: LibraryScope): void {
    if (next.directoryPath) revealDirectory(next.directoryPath)
    if (scopeKey(next) !== scopeKey(scope.value)) {
      remembered.set(scopeKey(scope.value), view.value)
      restoring = true
      scope.value = next
      view.value = remembered.get(scopeKey(next)) ?? initialView(next)
      restoring = false
      void refresh().catch(e => useToastsStore().error((e as Error).message))
    }
    void useTabsStore().open(LIBRARY_TAB, { newTab: true, title: t.library.title })
  }
  return { scope, directories, files, expanded, roots, visibleRoots, rootFiles, focusedPath, treeScrollTop, directoryToReveal, focusDirectory, focusParent, children, current, ancestors, unavailable, filters, scrollTop, title, loadChildren, refresh, select, toggle, canExpand, branchExpanded, toggleBranch, revealDirectory, revealFile, locationFor, applyMoves, clearFilters }
})
