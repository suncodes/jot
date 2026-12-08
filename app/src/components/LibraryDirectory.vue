<script setup lang="ts">
import { ChevronRight, Folder } from 'lucide-vue-next'
import { computed, ref } from 'vue'
import type { DirectoryItem } from '@shared/files'
import { useLibraryStore } from '@/stores/library'
import { LIBRARY_TAB, useTabsStore } from '@/stores/tabs'
import FolderActions from './FolderActions.vue'
import LibraryFile from './LibraryFile.vue'
import { t } from '@/strings'

const { directory, locatedPath = '' } = defineProps<{ directory: DirectoryItem; locatedPath?: string }>()
const emit = defineEmits<{ import: [files: File[], directoryPath: string] }>()
const library = useLibraryStore()
const tabs = useTabsStore()
const dropping = ref(false)
const selected = computed(() => tabs.activePath === LIBRARY_TAB && library.scope.directoryPath === directory.path)
const ancestor = computed(() => {
  const target = tabs.activePath === LIBRARY_TAB ? library.scope.directoryPath : tabs.activePath
  return !!target?.startsWith(directory.path + '/')
})
const hasFiles = (e: DragEvent) => [...(e.dataTransfer?.types ?? [])].includes('Files')
function drop(e: DragEvent): void {
  if (!hasFiles(e)) return
  e.preventDefault(); e.stopPropagation(); dropping.value = false
  emit('import', [...(e.dataTransfer?.files ?? [])], directory.path)
}
</script>
<template>
  <li class="directory-node" :class="{ 'current-branch': ancestor || selected }">
    <div class="tree-row" :class="{ selected, ancestor, dropping, located: locatedPath === directory.path }" data-object-row :data-directory-path="directory.path" :data-path="directory.path" @dragover="hasFiles($event) && ($event.preventDefault(), dropping = true)" @dragleave="dropping = false" @drop="drop">
      <button class="ghost toggle" :class="{ leaf: !directory.hasChildren }" :disabled="!directory.hasChildren" :aria-label="t.library.expand(directory.name)" :aria-expanded="directory.hasChildren ? library.expanded.has(directory.path) : undefined" data-testid="library-toggle" @click="library.toggle(directory.path)" @keydown.right.prevent="!library.expanded.has(directory.path) && library.toggle(directory.path)" @keydown.left.prevent="library.expanded.has(directory.path) && library.toggle(directory.path)"><ChevronRight :size="13" /></button>
      <button class="ghost tree-label" data-testid="library-directory" :title="directory.name + '\n' + directory.path" :aria-current="selected ? 'page' : undefined" @click="library.select({ directoryPath: directory.path })"><Folder :size="14" /><span>{{ directory.name }}</span></button>
      <FolderActions :path="directory.path" />
    </div>
    <ul v-if="library.expanded.has(directory.path)" class="tree-children">
      <LibraryDirectory v-for="child in library.directories[directory.path] ?? []" :key="child.path" :directory="child" :located-path @import="(files, id) => emit('import', files, id)" />
      <LibraryFile v-for="file in library.files[directory.path] ?? []" :key="file.path" :file :located-path />
    </ul>
  </li>
</template>
<style scoped>
.tree-label { display:flex; align-items:center; gap:var(--space-2); flex:1; min-width:0; height:32px; padding:0 var(--space-1); overflow:hidden; text-align:left; color:inherit; }
.tree-label span { overflow:hidden; text-overflow:ellipsis; white-space:nowrap; }
.tree-label svg { flex:none; }
.toggle { flex:none; width:20px; height:32px; display:grid; place-items:center; padding:0; color:inherit; }
.toggle[aria-expanded='true'] svg { transform:rotate(90deg); }
.toggle.leaf { visibility:hidden; }
.tree-row :deep(.object-more) { width:24px; height:28px; padding:0; }
.ancestor { color:var(--text-normal); }
.ancestor .tree-label { font-weight:500; }
.ancestor .tree-label svg { color:var(--accent); }
</style>
