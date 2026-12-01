<script setup lang="ts">
import { computed, nextTick, onUnmounted, ref, useTemplateRef, watch } from 'vue'
import { ChevronRight } from 'lucide-vue-next'
import { ACTIVITY_DIRECTORY, type ActivitySettings, type ActivityStatus } from '@shared/activity'
import { call, on } from '@/api'
import { useAppStore } from '@/stores/app'
import { useLibraryStore } from '@/stores/library'
import { useToastsStore } from '@/stores/toasts'
import AppSelect from '@/components/AppSelect.vue'
import DatePicker from '@/components/DatePicker.vue'
import ActivitySourceGroup from './ActivitySourceGroup.vue'
import { dayOf } from '@/utils/dates'
import { t } from '@/strings'

const a = t.activity
const app = useAppStore()
const library = useLibraryStore()
const toasts = useToastsStore()
const status = ref<ActivityStatus>()
const busy = ref(false)
const error = ref('')
const interval = ref<number | string>(30)
const customInterval = ref(false)
const intervalInput = useTemplateRef<HTMLInputElement>('intervalInput')
const date = ref(dayOf(new Date()))
const distribution = ref('')
const settings = computed(() => status.value?.settings)
const intervalOptions = [5, 15, 30, 60].map(value => ({ value: String(value), label: value === 60 ? a.hour : value + ' ' + a.minutes }))
const intervalPreset = computed(() => {
  const value = String(settings.value?.intervalMinutes)
  return !customInterval.value && intervalOptions.some(option => option.value === value) ? value : 'custom'
})
const windowsSources = computed(() => (status.value?.sources ?? []).filter(source => !source.distribution))
const wslGroups = computed(() => (settings.value?.distributions ?? []).map(name => ({
  name, sources: (status.value?.sources ?? []).filter(source => source.distribution === name),
})))
const distributionOptions = computed(() => [
  { value: '', label: a.chooseDistribution },
  ...(status.value?.distributions ?? []).map(name => ({ value: name, label: name })),
])
const models = computed(() => {
  const options = (app.settings?.models.channels ?? []).flatMap(channel =>
    channel.models.map(model => ({ value: model.id, label: model.name, group: channel.name })))
  const selected = settings.value?.modelId
  if (selected && !options.some(option => option.value === selected)) {
    options.push({ value: selected, label: a.modelDeleted, group: a.modelSelection })
  }
  return [{ value: '', label: a.inheritModel }, ...options]
})
let request = 0
function accept(result: ActivityStatus): void {
  if (!status.value || status.value.settings.intervalMinutes !== result.settings.intervalMinutes) interval.value = result.settings.intervalMinutes
  status.value = result
}

async function load(): Promise<void> {
  const id = ++request
  try {
    const result = await call('activity:status')
    if (id === request) accept(result)
  } catch (problem) {
    if (id === request) error.value = (problem as Error).message
  }
}

async function perform(operation: () => Promise<void>): Promise<void> {
  if (busy.value) return
  request++
  busy.value = true
  error.value = ''
  try { await operation() }
  catch (problem) { error.value = (problem as Error).message }
  finally { busy.value = false; await load() }
}

function update(patch: Partial<ActivitySettings>): void {
  void perform(async () => accept(await call('activity:set', patch)))
}

function selectSources(ids: string[], enabled: boolean): void {
  const values = settings.value?.sourceIds ?? []
  update({ sourceIds: enabled ? [...new Set([...values, ...ids])] : values.filter(value => !ids.includes(value)) })
}

async function selectInterval(value: string): Promise<void> {
  customInterval.value = value === 'custom'
  error.value = ''
  if (customInterval.value) {
    interval.value = settings.value?.intervalMinutes ?? 30
    await nextTick()
    intervalInput.value?.select()
  } else update({ intervalMinutes: Number(value) })
}

function saveInterval(): void {
  const minutes = Number(interval.value)
  if (!Number.isInteger(minutes) || minutes < 1 || minutes > 1440) {
    error.value = a.invalidInterval
    return
  }
  if (minutes !== settings.value?.intervalMinutes) update({ intervalMinutes: minutes })
}

function refresh(distro?: string): void {
  void perform(async () => accept(await call('activity:refresh', { ...(distro ? { distribution: distro } : {}) })))
}

function pickTraceDirectory(): void {
  void perform(async () => {
    const directory = await call('activity:pickTraceDirectory')
    if (directory) accept(await call('activity:set', { traceDirectory: directory }))
  })
}

function openRecords(): void {
  void perform(async () => {
    const dirs = await call('content:directories', { parentPath: 'content' })
    if (!dirs.some(dir => dir.path === ACTIVITY_DIRECTORY)) { toasts.info(a.waitingForRecords); return }
    library.select({ directoryPath: ACTIVITY_DIRECTORY })
    app.showSettings = false
  })
}

function displayedTime(value?: string): string {
  return value ? new Date(value).toLocaleString('zh-CN', { hour12: false }) : '—'
}

const stop = on('activity:changed', () => { if (!busy.value) void load() })
onUnmounted(() => { stop(); request++ })
watch(() => app.vault.path, async () => {
  customInterval.value = false
  distribution.value = ''
  await load()
  if (!status.value?.sources.length && !status.value?.running) refresh()
}, { immediate: true })
</script>

<template>
  <div data-testid="settings-page-activity">
    <p v-if="error" class="small danger-text" role="alert">{{ error }}</p>
    <template v-if="status && settings">
      <section class="settings-card">
        <h3>{{ a.schedule }}</h3>
        <label class="settings-row activity-toggle">
          <span>{{ a.enabled }}</span>
          <input type="checkbox" :checked="settings.enabled" :disabled="busy" data-testid="activity-enabled"
            @change="update({ enabled: ($event.target as HTMLInputElement).checked })" />
        </label>
        <div class="settings-row activity-interval">
          <span>{{ a.interval }}</span>
          <div class="settings-actions">
            <AppSelect :model-value="intervalPreset"
              :options="[...intervalOptions, { value: 'custom', label: a.custom }]" :disabled="busy" :label="a.preset"
              data-testid="activity-interval-preset" @update:model-value="selectInterval" />
            <label v-if="intervalPreset === 'custom'" class="settings-actions">
              <input ref="intervalInput" v-model="interval" type="number" min="1" max="1440" :aria-label="a.intervalInput"
                :disabled="busy" data-testid="activity-interval" @change="saveInterval" @keydown.enter.prevent="saveInterval" /> {{ a.minutes }}
            </label>
          </div>
        </div>
        <label class="settings-row activity-toggle">
          <span>{{ a.summary }}</span>
          <input type="checkbox" :checked="settings.summary" :disabled="busy" data-testid="activity-summary"
            @change="update({ summary: ($event.target as HTMLInputElement).checked })" />
        </label>
        <p v-if="!settings.summary" class="small muted">{{ a.localCollection }}</p>
        <div v-else class="activity-summary-options">
          <p class="small muted">{{ a.summaryMaterials }}</p>
          <div class="settings-row">
            <span>{{ a.model }}</span>
            <AppSelect :model-value="settings.modelId ?? ''" :options="models" :disabled="busy" :label="a.model"
              data-testid="activity-summary-model" @update:model-value="update({ modelId: $event || null })" />
          </div>
          <label class="settings-row activity-toggle">
            <span>{{ a.includeDiff }}</span>
            <input type="checkbox" :checked="settings.includeDiff" :disabled="busy"
              @change="update({ includeDiff: ($event.target as HTMLInputElement).checked })" />
          </label>
          <div class="settings-actions">
            <DatePicker v-model="date" :label="a.summaryDate" :display-text="date" :clearable="false" data-testid="activity-summary-date" />
            <button :disabled="!date || busy || !settings.enabled" @click="perform(async () => {
              const { count } = await call('activity:summarize', { date })
              toasts.info(count ? a.summaryQueued(count) : a.noRecordsForDate)
            })">{{ a.summarizeDate }}</button>
          </div>
        </div>
        <p class="small muted">{{ a.runTimes(displayedTime(status.lastRunAt), displayedTime(status.nextRunAt)) }}</p>
        <p v-if="status.error" class="small danger-text">{{ status.error }}</p>
        <div class="settings-actions">
          <button :disabled="busy || status.running || !settings.enabled" data-testid="activity-run"
            @click="perform(async () => accept(await call('activity:run')))">{{ status.running ? a.running : a.run }}</button>
          <button class="ghost" :disabled="busy" data-testid="activity-open" @click="openRecords">{{ a.openRecords }}</button>
        </div>
      </section>
      <section class="settings-card" data-testid="activity-windows-sources">
        <div class="settings-row activity-toggle"><h3>{{ a.windowsCli }}</h3>
          <button class="ghost" :disabled="busy" data-testid="activity-refresh" @click="refresh()">{{ a.refresh }}</button>
        </div>
        <ActivitySourceGroup :sources="windowsSources" :selected="settings.sourceIds" :busy @select="selectSources" />
      </section>
      <section class="settings-card" data-testid="activity-wsl-sources">
        <h3>{{ a.wslCli }}</h3>
        <template v-if="status.distributions.length">
          <p class="small muted">{{ a.wslHint }}</p>
          <div class="settings-actions">
            <AppSelect v-model="distribution" :options="distributionOptions" :label="a.distribution" :disabled="busy" data-testid="activity-wsl-distro" />
            <button :disabled="busy || !distribution" @click="refresh(distribution)">{{ a.probe }}</button>
          </div>
        </template>
        <p v-else class="small muted">{{ a.noDistributions }}</p>
        <div v-for="group in wslGroups" :key="group.name" class="activity-wsl-group">
          <h4>{{ group.name }}</h4>
          <ActivitySourceGroup :sources="group.sources" :selected="settings.sourceIds" :busy @select="selectSources" />
        </div>
      </section>
      <section class="settings-card">
        <h3>{{ a.git }}</h3>
        <label class="settings-row activity-toggle">
          <span>{{ a.collectGit }}</span>
          <input type="checkbox" :checked="settings.git" :disabled="busy"
            @change="update({ git: ($event.target as HTMLInputElement).checked })" />
        </label>
        <label class="settings-row activity-toggle">
          <span>{{ a.trace }}</span>
          <input type="checkbox" :checked="settings.trace2" :disabled="busy"
            data-testid="activity-trace" @change="update({ trace2: ($event.target as HTMLInputElement).checked })" />
        </label>
        <p class="small muted">{{ a.traceHint }}</p>
        <div class="settings-row">
          <span>{{ a.traceDirectory }}</span>
          <div class="activity-source">
            <code class="selectable activity-path" data-testid="activity-trace-directory">{{ settings.traceDirectory ?? status.trace.directory }}</code>
            <div class="settings-actions">
              <button class="ghost" :disabled="busy" @click="pickTraceDirectory">{{ a.chooseDirectory }}</button>
              <button v-if="settings.traceDirectory" class="ghost" :disabled="busy" @click="update({ traceDirectory: null })">{{ a.resetDirectory }}</button>
            </div>
          </div>
        </div>
        <p v-if="settings.trace2" class="small" :class="status.trace.error ? 'danger-text' : 'muted'">
          {{ status.trace.error ?? (status.trace.active ? a.traceActive : a.tracePending) }}
          <button v-if="status.trace.error && settings.enabled && settings.git" class="ghost" :disabled="busy" @click="update({ trace2: true })">{{ t.common.retry }}</button>
        </p>
        <details v-if="status.repositories.length" class="disclosure activity-repositories" data-testid="activity-repositories">
          <summary><ChevronRight :size="13" aria-hidden="true" />{{ a.repositories(status.repositories.length) }}</summary>
          <ul class="activity-repository-list">
            <li v-for="repo in status.repositories" :key="repo.id" class="settings-row activity-toggle">
              <div class="activity-source" :title="repo.directory">
                <strong>{{ repo.name }} · {{ repo.environment }}</strong>
                <span class="small muted">{{ repo.error ?? repo.directory }}</span>
              </div>
              <button class="ghost" :disabled="busy" @click="perform(async () => accept(await call('activity:setRepository', { id: repo.id, ignored: !repo.ignored })))">
                {{ repo.ignored ? a.unignore : a.ignore }}
              </button>
            </li>
          </ul>
        </details>
      </section>
    </template>
  </div>
</template>

<style scoped>
.activity-source { min-width:0; display:grid; gap:var(--space-1); overflow-wrap:anywhere; }
.activity-path { white-space:normal; overflow-wrap:anywhere; }
.activity-interval input { width:calc(var(--space-7) * 2); }
.settings-row.activity-toggle { grid-template-columns:minmax(0,1fr) auto; }
.activity-summary-options > .settings-actions { margin-top:var(--space-3); }
.activity-wsl-group { margin-top:var(--space-5); }
.activity-wsl-group h4 { margin:0 0 var(--space-2); }
.activity-repositories { margin-top:var(--space-4); }
.activity-repository-list { margin:var(--space-2) 0 0 var(--space-5); padding:var(--space-3); border-radius:var(--radius-m); background:var(--bg-secondary); list-style:none; }
.danger-text { color:var(--bad); }
.settings-row h3 { margin:0; }
</style>
