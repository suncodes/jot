<script setup lang="ts">
import { FileText } from 'lucide-vue-next'
import type { TreeNode } from '@shared/types'
import { useTabsStore } from '@/stores/tabs'
import ContentActions from './ContentActions.vue'

const { file, locatedPath = '' } = defineProps<{ file: TreeNode; locatedPath?: string }>()
const tabs = useTabsStore()
</script>

<template>
  <li class="file-node">
    <div class="tree-row file-row" :class="{ selected: tabs.activePath === file.path, located: locatedPath === file.path }" data-object-row data-testid="library-file-row" :data-file-path="file.path" :data-path="file.path">
      <button class="ghost file-link" :title="file.name + '\n' + file.path" :aria-label="file.name + '，' + file.path" :aria-current="tabs.activePath === file.path ? 'page' : undefined" data-testid="library-file" @click="tabs.open(file.path, { newTab: $event.ctrlKey || $event.metaKey })" @dblclick="tabs.open(file.path, { newTab: true })" @auxclick.middle.prevent="tabs.open(file.path, { newTab: true })"><FileText :size="14" /><span>{{ file.name }}</span></button>
      <ContentActions :path="file.path" />
    </div>
  </li>
</template>

<style scoped>
.file-link { display:flex; align-items:center; gap:var(--space-2); flex:1; min-width:0; height:32px; padding:0 var(--space-1) 0 24px; text-align:left; color:inherit; }
.file-link svg { flex:none; }
.file-link span { overflow:hidden; text-overflow:ellipsis; white-space:nowrap; }
.file-row :deep(.object-more) { width:24px; height:28px; padding:0; }
</style>
