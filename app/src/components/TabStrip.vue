<script setup lang="ts">
import { computed, nextTick, ref, watch } from 'vue'
import { List, X } from 'lucide-vue-next'
import { useTabsStore } from '@/stores/tabs'
import ObjectMenu from './ObjectMenu.vue'
import QuickOpen from './QuickOpen.vue'

const tabs = useTabsStore()
const dragFrom = ref<number | null>(null)
const strip = ref<HTMLElement | null>(null)
const opened = ref(false)
const openedLabel = computed(() => '已打开的标签页 · 共 ' + tabs.tabs.length + ' 个')
watch(() => tabs.activePath, async () => {
  await nextTick()
  const active = strip.value?.querySelector<HTMLElement>('.tab.active')
  if (!active || !strip.value) return
  const bounds = strip.value.getBoundingClientRect(), rect = active.getBoundingClientRect()
  if (rect.left < bounds.left) strip.value.scrollLeft -= bounds.left - rect.left
  else if (rect.right > bounds.right) strip.value.scrollLeft += rect.right - bounds.right
})
function actions(index: number) {
  return [
    { id: 'keep', disabled: !tabs.tabs[index]?.preview, label: '保留此标签页', testId: 'tab-menu-keep' },
    { id: 'close', disabled: tabs.batchClosing, label: '关闭当前标签页', testId: 'tab-menu-close' },
    { id: 'others', label: '关闭其他标签页', disabled: tabs.tabs.length < 2 || tabs.batchClosing, testId: 'tab-menu-others' },
    { id: 'left', label: '关闭左侧标签页', disabled: index === 0 || tabs.batchClosing, testId: 'tab-menu-left' },
    { id: 'right', label: '关闭右侧标签页', disabled: index === tabs.tabs.length - 1 || tabs.batchClosing, testId: 'tab-menu-right' },
  ]
}
function select(path: string, action: string): void {
  if (action === 'keep') tabs.keep(path)
  else if (action === 'close') void tabs.close(path)
  else if (action === 'others' || action === 'left' || action === 'right') void tabs.closeRelative(path, action)
}
</script>
<template>
  <div ref="strip" class="tab-strip" role="tablist" aria-label="已打开的标签页">
  <div v-for="(tab, index) in tabs.tabs" :key="tab.key" class="tab" :class="{ active: tab.path === tabs.activePath, preview: tab.preview }" data-object-row data-testid="tab" :data-path="tab.path" :data-preview="!!tab.preview" draggable="true" @click="tabs.activate(tab.path)" @dblclick="tabs.keep(tab.path)" @auxclick.middle.prevent="tabs.close(tab.path)" @dragstart="dragFrom = index" @dragend="dragFrom = null" @dragover.prevent @drop="dragFrom !== null && tabs.move(dragFrom, index)">
    <button class="ghost tab-title" role="tab" :aria-selected="tab.path === tabs.activePath" :title="tab.title + '\n' + tab.path + (tab.preview ? '\n临时预览，双击保留' : '')" @click.stop="tabs.activate(tab.path)"><span class="tab-name">{{ tab.title }}</span><span v-if="tabs.contexts.get(tab.path)" class="tab-context"> · {{ tabs.contexts.get(tab.path) }}</span></button>
    <ObjectMenu class="tab-close" :actions="actions(index)" primary-action="close" label="标签页操作" trigger-id="tab-close" menu-id="tab-menu" @select="select(tab.path, $event)"><X :size="12" /></ObjectMenu>
  </div>
  </div>
  <button type="button" class="ghost icon-button opened-tabs" :aria-label="openedLabel" :title="openedLabel" aria-haspopup="dialog" data-testid="tabs-opened" :aria-expanded="opened" @click="opened = true"><List :size="16" aria-hidden="true" /></button>
  <QuickOpen v-if="opened" opened-only @close="opened = false" />
</template>
<style scoped>
.tab-strip { display:flex; align-items:center; flex:1; min-width:0; gap:var(--space-1); overflow-x:auto; scrollbar-width:thin; }
.tab { display:flex; flex:none; align-items:center; height:30px; max-width:250px; padding:0 var(--space-1); border-radius:var(--radius-s); color:var(--text-muted); }
.tab.active { color:var(--accent); background:var(--accent-soft); }
.tab-title { display:flex; align-items:center; min-width:0; white-space:nowrap; padding:0 var(--space-2); font-size:var(--font-size-small); color:inherit; }
.tab-name { overflow:hidden; text-overflow:ellipsis; }
.preview .tab-name { font-style:italic; }
.tab-context { flex:none; max-width:110px; overflow:hidden; text-overflow:ellipsis; color:var(--text-muted); }
.opened-tabs { flex:none; display:grid; place-items:center; width:28px; height:28px; min-height:0; padding:0; color:var(--text-muted); }
.opened-tabs[aria-expanded='true'] { color:var(--accent); background:var(--accent-soft); }
.tab-close { display:grid; place-items:center; padding:2px; min-height:0; color:var(--text-faint); }
</style>
