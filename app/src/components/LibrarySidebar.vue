<script setup lang="ts">
import { ArrowLeft, ChevronUp, ChevronsDownUp, ChevronsUpDown, Inbox, Layers, Lightbulb, LocateFixed, Search, Tags } from 'lucide-vue-next'
import { computed, nextTick, onMounted, onUnmounted, ref, watch } from 'vue'
import { on } from '@/api'
import { useLibraryStore } from '@/stores/library'
import { useAppStore } from '@/stores/app'
import { LIBRARY_TAB, TAXONOMY_TAB, useTabsStore } from '@/stores/tabs'
import { useToastsStore } from '@/stores/toasts'
import FolderActions from '@/components/FolderActions.vue'
import LibraryDirectory from '@/components/LibraryDirectory.vue'
import LibraryFile from '@/components/LibraryFile.vue'
import LibraryPins from '@/components/LibraryPins.vue'
import { t } from '@/strings'

const emit = defineEmits<{ import: [files: File[], directoryPath: string] }>()
const library = useLibraryStore()
const tabs = useTabsStore()
const toasts = useToastsStore()
const nav = ref<HTMLElement | null>(null)
const inLibrary = computed(() => tabs.activePath === LIBRARY_TAB)
const located = ref('')
const hint = ref<{ text: string; left: number; top: number } | null>(null)
function showHint(event: Event): void {
  const element = event.target instanceof Element ? event.target.closest<HTMLElement>('.tree-label, .file-link') : null
  const text = element?.getAttribute('title')
  if (!element || !text) { hint.value = null; return }
  const bounds = element.getBoundingClientRect()
  hint.value = { text, left: Math.max(8, Math.min(bounds.right + 8, innerWidth - 330)), top: Math.max(8, Math.min(bounds.top, innerHeight - 140)) }
}
const focusLabel = computed(() => {
  const parts = library.focusedPath.split('/').slice(1)
  return parts.length > 2 ? parts[0] + ' / … / ' + parts.at(-1) : parts.join(' / ')
})
const target = computed(() => library.locationFor(tabs.activePath))
const collapsed = computed(() => library.branchExpanded())
const expandLabel = computed(() => collapsed.value ? t.directory.collapseAll : t.directory.expandAll)
let timer: ReturnType<typeof setTimeout> | undefined
let highlightTimer: ReturnType<typeof setTimeout> | undefined
const offs: (() => void)[] = []
function refresh(): void {
  clearTimeout(timer)
  timer = setTimeout(() => void library.refresh().catch((e: Error) => toasts.error(e.message)), 100)
}
async function locate(): Promise<void> {
  const destination = target.value
  if (!destination) return
  const file = tabs.activePath?.startsWith('content/') ? tabs.activePath : null
  if (file) library.revealFile(file)
  await highlight(file ?? destination.collection!, file ? 'file' : 'collection')
}
async function highlight(key: string, kind: 'file' | 'directory' | 'collection'): Promise<void> {
  located.value = key
  clearTimeout(highlightTimer)
  await nextTick()
  const element = kind !== 'collection'
    ? [...(nav.value?.querySelectorAll<HTMLElement>('[data-' + kind + '-path]') ?? [])].find(row => row.getAttribute('data-' + kind + '-path') === key)
    : nav.value?.querySelector<HTMLElement>('[data-testid="library-' + key + '"]')
  element?.scrollIntoView({ block: 'nearest', inline: 'nearest' })
  highlightTimer = setTimeout(() => { located.value = ''; library.directoryToReveal = '' }, 1600)
}
watch(() => library.directoryToReveal, path => { if (path) void highlight(path, 'directory') })
watch(() => useAppStore().vault.path, refresh)
watch(() => library.focusedPath, async () => {
  const top = library.treeScrollTop
  await nextTick()
  if (nav.value) nav.value.scrollTop = top
}, { flush: 'sync' })
onMounted(() => {
  refresh()
  offs.push(on('vault:changed', refresh), on('storage:changed', refresh))
})
onUnmounted(() => { clearTimeout(timer); clearTimeout(highlightTimer); offs.forEach(off => off()) })
</script>

<template>
  <div class="library-side" data-testid="library-sidebar">
    <header><strong>{{ t.library.title }}</strong><button class="ghost icon-button" title="查找文件 (Ctrl+O)" aria-label="查找文件 (Ctrl+O)" data-testid="library-quick-open" @click="tabs.quickOpen = true"><Search :size="15" /></button></header>
    <nav ref="nav" class="categories" data-object-list :aria-label="t.library.title" @scroll="library.treeScrollTop = nav?.scrollTop ?? 0; hint = null" @pointerover="showHint" @pointerleave="hint = null" @pointerdown="hint = null" @focusin="showHint" @focusout="hint = null" @keydown.esc="hint = null">
      <button class="shortcut ghost" :class="{ selected: inLibrary && library.scope.collection === 'all', located: located === 'all' }" :aria-current="inLibrary && library.scope.collection === 'all' ? 'page' : undefined" data-testid="library-all" @click="library.select({ collection: 'all' })"><Layers :size="15" />{{ t.library.all }}</button>
      <button class="shortcut ghost" :class="{ selected: inLibrary && library.scope.collection === 'ideas', located: located === 'ideas' }" :aria-current="inLibrary && library.scope.collection === 'ideas' ? 'page' : undefined" data-testid="library-ideas" @click="library.select({ collection: 'ideas' })"><Lightbulb :size="15" />{{ t.library.ideas }}</button>
      <button class="shortcut ghost" :class="{ selected: inLibrary && library.scope.collection === 'pending', located: located === 'pending' }" :aria-current="inLibrary && library.scope.collection === 'pending' ? 'page' : undefined" data-testid="library-pending" @click="library.select({ collection: 'pending' })"><Inbox :size="15" />{{ t.library.pending }}</button>
      <LibraryPins />
      <section class="library-group" :aria-label="t.directory.sectionTitle">
        <div class="library-group-heading">
          <h2>{{ t.directory.sectionTitle }}</h2>
          <div class="directory-controls">
            <button class="ghost icon-button" :title="target ? t.directory.locate : t.directory.cannotLocate" :aria-label="t.directory.locate" :disabled="!target" data-testid="library-locate" @click="locate"><LocateFixed :size="14" /></button>
            <button class="ghost icon-button" :title="expandLabel" :aria-label="expandLabel" :disabled="!library.canExpand" data-testid="library-expand-all" @click="library.toggleBranch()"><ChevronsDownUp v-if="collapsed" :size="14" /><ChevronsUpDown v-else :size="14" /></button>
            <FolderActions :path="library.focusedPath || 'content'" :label="t.library.createAtRoot" create-only />
          </div>
        </div>
        <div v-if="library.focusedPath" class="focused-directory" data-testid="library-focus">
          <div class="focus-actions"><button class="ghost small" data-testid="library-focus-reset" @click="library.focusDirectory('')"><ArrowLeft :size="13" />全部目录</button><button class="ghost icon-button" title="返回上级目录" aria-label="返回上级目录" data-testid="library-focus-parent" @click="library.focusParent"><ChevronUp :size="14" /></button></div>
          <button class="ghost focus-path" :title="library.focusedPath" :aria-label="library.focusedPath" data-testid="library-focus-path" @click="library.select({ directoryPath: library.focusedPath })">{{ focusLabel }}</button>
        </div>
        <ul class="library-tree" data-testid="library-tree"><LibraryDirectory v-for="directory in library.visibleRoots" :key="directory.path" :directory :located-path="located" @import="(files, id) => emit('import', files, id)" /><LibraryFile v-for="file in library.rootFiles" :key="file.path" :file :located-path="located" /></ul>
        <p v-if="library.focusedPath && !library.visibleRoots.length && !library.rootFiles.length" class="empty-directory small muted">此目录为空</p>
      </section>
    </nav>
    <Teleport to="body"><div v-if="hint" class="navigation-hint" role="tooltip" data-testid="library-path-hint" :style="{ left: hint.left + 'px', top: hint.top + 'px' }">{{ hint.text }}</div></Teleport>
    <footer><button class="ghost" data-testid="projects-manage" @click="tabs.open(TAXONOMY_TAB, { newTab: true, title: t.taxonomy.title })"><Tags :size="14" />{{ t.library.manage }}</button></footer>
  </div>
</template>

<style scoped>
.library-side { display:flex; flex-direction:column; height:100%; min-height:0; padding:var(--space-4) var(--space-2) 0; }
header { display:flex; align-items:center; justify-content:space-between; padding:0 var(--space-3) var(--space-3); font-size:var(--font-size-small); }
header button { width:24px; height:24px; padding:0; }
.categories { flex:1; min-width:0; overflow-y:auto; overflow-x:hidden; }
ul { padding:0; margin:0; list-style:none; }
.library-tree { overflow-x:auto; padding-bottom:var(--space-1); scrollbar-width:thin; }
.library-tree > :deep(.directory-node + .directory-node), .library-tree > :deep(.directory-node + .file-node) { margin-top:var(--space-2); }
.library-tree :deep(.tree-row) { position:relative; display:flex; align-items:center; height:32px; min-width:132px; border-radius:var(--radius-s); color:var(--text-muted); }
.library-tree :deep(.tree-children) { position:relative; margin:0; padding:0 0 0 16px; list-style:none; }
.library-tree :deep(.tree-children > li) { position:relative; }
.library-tree :deep(.tree-children > li::before) { content:''; position:absolute; top:0; bottom:0; left:-7px; width:1px; background:var(--border); }
.library-tree :deep(.tree-children > li:last-child::before) { bottom:auto; height:16px; }
.library-tree :deep(.tree-children > li > .tree-row::before) { content:''; position:absolute; top:15px; left:-6px; width:6px; height:1px; background:var(--border); }
.library-tree :deep(.current-branch > .tree-children > li::before), .library-tree :deep(.directory-node:has(> .tree-row:hover) > .tree-children > li::before), .library-tree :deep(.directory-node:has(> .tree-row:focus-within) > .tree-children > li::before) { background:color-mix(in srgb, var(--accent) 45%, var(--border)); }
.library-tree :deep(.tree-row.ancestor) { color:var(--text-normal); }
.library-tree :deep(.tree-row:hover), .library-tree :deep(.tree-row:focus-within) { background:var(--bg-hover); }
.library-tree :deep(.tree-row.selected), .library-tree :deep(.tree-row.dropping) { color:var(--accent); background:var(--accent-soft); }
.library-tree :deep(.tree-row.located) { scroll-margin-block:var(--space-2); box-shadow:inset 0 0 0 1px var(--accent); background:var(--accent-soft); }
/* 固定和内容目录共用分组层级，与上方的逻辑入口拉开间距。 */
.library-group { margin-top:var(--space-5); }
.library-side :deep(.library-group-heading) { display:flex; align-items:center; justify-content:space-between; gap:var(--space-1); min-height:var(--space-6); margin:0 var(--space-3) var(--space-2); }
.library-side :deep(.library-group-heading h2) { margin:0; color:var(--text-normal); font-size:var(--font-size-ui); font-weight:600; white-space:nowrap; }
.directory-controls { display:flex; align-items:center; flex:none; gap:2px; }
.directory-controls .icon-button, .directory-controls :deep(.object-more) { width:24px; height:28px; padding:0; color:var(--text-muted); }
.focused-directory { margin:0 var(--space-2) var(--space-2); padding:var(--space-2); border:1px solid var(--border); border-radius:var(--radius-s); }
.focus-actions { display:flex; align-items:center; justify-content:space-between; }
.focus-actions > button { display:flex; align-items:center; gap:var(--space-1); padding:2px; color:var(--text-muted); }
.focus-path { display:block; width:100%; overflow:hidden; text-overflow:ellipsis; white-space:nowrap; text-align:left; padding:var(--space-1) 0 0; color:var(--text-normal); font-size:var(--font-size-small); }
.empty-directory { padding:var(--space-2) var(--space-3); }
.navigation-hint { position:fixed; z-index:900; max-width:min(320px, calc(100vw - 16px)); padding:var(--space-2) var(--space-3); border:1px solid var(--border); border-radius:var(--radius-s); background:var(--bg-primary); box-shadow:var(--shadow); color:var(--text-normal); font-size:var(--font-size-small); white-space:pre-wrap; overflow-wrap:anywhere; pointer-events:none; }
.shortcut { display:flex; align-items:center; gap:var(--space-2); width:100%; padding:var(--space-2) var(--space-3); margin-bottom:var(--space-1); text-align:left; color:inherit; }
.selected, .selected:hover { color:var(--accent); background:var(--accent-soft); }
.located { scroll-margin-block:var(--space-2); box-shadow:inset 0 0 0 1px var(--accent); background:var(--accent-soft); }
footer { border-top:1px solid var(--border); margin-top:var(--space-4); padding:var(--space-3) var(--space-1); }
footer button { display:flex; align-items:center; gap:var(--space-2); color:var(--text-muted); font-size:var(--font-size-small); }
</style>
