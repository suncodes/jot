<script setup lang="ts">
import { computed, nextTick, onMounted, onUnmounted, ref, watch } from 'vue'
import { Check, FileText } from 'lucide-vue-next'
import { call, on } from '@/api'
import { useTabsStore } from '@/stores/tabs'
import { displayParent, fileContexts, matchesFile, type FileEntry } from '@/utils/fileNavigation'
import AppDialog from './AppDialog.vue'
import { t } from '@/strings'

const { openedOnly = false } = defineProps<{ openedOnly?: boolean }>()
const emit = defineEmits<{ close: [] }>()
const tabs = useTabsStore()
const query = ref('')
const results = ref<FileEntry[]>([])
const items = computed(() => openedOnly ? tabs.tabs.filter(entry => matchesFile(entry, query.value)) : results.value)
const contexts = computed(() => fileContexts(items.value))
const loading = ref(false)
const choosing = ref(false)
const error = ref('')
const index = ref(0)
const input = ref<HTMLInputElement | null>(null)
let seq = 0

async function run(): Promise<void> {
  if (openedOnly) { index.value = 0; return }
  const mine = ++seq
  loading.value = true; error.value = ''; results.value = []
  try {
    const result = await call('doc:quickOpen', { query: query.value, limit: 50 })
    if (mine !== seq) return
    const seen = new Set<string>()
    results.value = (query.value.trim() ? result : [...tabs.recent, ...result]).filter(entry => {
      if (seen.has(entry.path)) return false
      seen.add(entry.path)
      return true
    }).slice(0, 60)
    index.value = 0
  } catch (failure) { if (mine === seq) error.value = (failure as Error).message }
  finally { if (mine === seq) loading.value = false }
}
watch(query, () => void run())

async function choose(doc: FileEntry | undefined, newTab = false): Promise<void> {
  if (!doc || choosing.value) return
  choosing.value = true
  try {
    if (openedOnly) { tabs.activate(doc.path); emit('close') }
    else if (await tabs.open(doc.path, { newTab, title: doc.title })) emit('close')
  } catch (failure) { error.value = (failure as Error).message }
  finally { choosing.value = false }
}

function onKeydown(e: KeyboardEvent): void {
  if (e.isComposing || e.keyCode === 229) return
  if (e.key === 'ArrowDown') index.value = Math.min(index.value + 1, items.value.length - 1)
  else if (e.key === 'ArrowUp') index.value = Math.max(index.value - 1, 0)
  else if (e.key === 'Enter') void choose(items.value[index.value], e.ctrlKey || e.metaKey)
  else if (e.key === 'Escape') emit('close')
  else return
  e.preventDefault()
  e.stopPropagation()
  void nextTick(() => document.querySelector('[data-quick-selected="true"]')?.scrollIntoView({ block: 'nearest' }))
}

// 打开期间库里有变化（比如刚在外部新建了文件）就重新查一次
let off: (() => void) | undefined
onMounted(() => {
  input.value?.focus()
  void run()
  if (!openedOnly) off = on('vault:changed', () => void run())
})
onUnmounted(() => { seq++; off?.() })
</script>

<template>
  <AppDialog :title="openedOnly ? '已打开的标签页' : '查找文件'" :busy="choosing" @close="emit('close')">
    <div data-testid="quick-open">
      <input ref="input" v-model="query" class="file-search" type="text" autofocus maxlength="200" data-testid="quick-open-input" :aria-label="openedOnly ? '搜索已打开的标签页' : t.quickOpen.placeholder" :placeholder="openedOnly ? '搜索名称或目录' : t.quickOpen.placeholder" @keydown="onKeydown" />
      <p class="hint small muted">{{ openedOnly ? '切回原标签，保留编辑位置' : query.trim() ? '按名称和目录查找' : tabs.recent.length ? '最近访问' : '最近修改' }}</p>
      <p v-if="error" class="small danger" role="alert">{{ error }}</p>
      <ul class="file-results" :aria-busy="loading">
        <li
          v-for="(doc, i) in items"
          :key="doc.path"
          :class="{ active: i === index }"
          data-testid="quick-open-item"
          :data-path="doc.path"
          :data-quick-selected="i === index"
          @mouseenter="index = i"
        >
          <button class="ghost file-result" :disabled="choosing" :title="doc.path" @click="choose(doc, $event.ctrlKey || $event.metaKey)" @keydown="onKeydown" @auxclick.middle.prevent="choose(doc, true)"><FileText :size="16" /><span class="file-copy"><span class="title">{{ doc.title }}<span v-if="contexts.get(doc.path)" class="context"> · {{ contexts.get(doc.path) }}</span></span><span class="path small muted">{{ displayParent(doc.path) }}</span></span><span v-if="tabs.tabs.some(tab => tab.path === doc.path)" class="opened small muted"><Check :size="12" />已打开</span></button>
        </li>
        <li v-if="!items.length" class="none small muted">{{ loading ? '正在查找…' : t.quickOpen.none }}</li>
      </ul>
      <p class="hint small muted">↑↓ 选择 · Enter {{ openedOnly ? '切换' : '预览' }}{{ openedOnly ? '' : ' · Ctrl+Enter 保留打开' }} · Esc 关闭</p>
    </div>
  </AppDialog>
</template>

<style scoped>
.file-search { width:100%; min-width:0; }
.hint { margin:var(--space-2) 0; }
.file-results {
  list-style: none;
  margin: 0;
  padding: var(--space-1);
  overflow: auto;
  max-height:45dvh;
}
li { border-radius:var(--radius-s); }
li.active { background:var(--bg-active); }
.file-result { display:flex; align-items:center; gap:var(--space-3); width:100%; padding:var(--space-2); text-align:left; color:inherit; }
.file-result > svg, .opened { flex:none; }
.file-copy { display:flex; flex-direction:column; gap:2px; flex:1; min-width:0; }
.title, .path { overflow:hidden; text-overflow:ellipsis; white-space:nowrap; }
.context { color:var(--text-muted); }
.opened { display:flex; align-items:center; gap:var(--space-1); }
.none { padding:var(--space-3); }
</style>
