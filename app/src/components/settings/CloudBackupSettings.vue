<script setup lang="ts">
import { computed, nextTick, onBeforeUnmount, ref, watch } from 'vue'
import { ChevronDown } from 'lucide-vue-next'
import type { CloudBackupInfo, CloudBackupLibrary, CloudRetentionPreview, CloudStatus } from '@shared/cloud'
import { cloudTaskRunning } from '@shared/cloud'
import { call, on } from '@/api'
import AppDialog from '@/components/AppDialog.vue'
import ObjectMenu from '@/components/ObjectMenu.vue'
import CloudConnectionFields from './CloudConnectionFields.vue'
import CloudSyncSettings from './CloudSyncSettings.vue'
import CloudTaskStatus from './CloudTaskStatus.vue'
import { useToastsStore } from '@/stores/toasts'
import { prepareContentAction } from '@/utils/pendingEdits'
import { formatFileSize } from '@/utils/fileSize'
import { t } from '@/strings'

const { path } = defineProps<{ path: string }>()
const labels = t.cloud, toasts = useToastsStore()
const status = ref<CloudStatus | null>(null), error = ref(''), busy = ref(false)
const draft = ref({ endpoint: '', bucket: '', region: 'us-east-1', prefix: '', forcePathStyle: false, accessKeyId: '', secretAccessKey: '' })
const saved = ref('')
const connectionOpen = ref(false), connectionForm = ref<HTMLFormElement | null>(null)
const backupOpen = ref(false)
const history = ref<CloudBackupInfo[] | null>(null), before = ref<string>(), source = ref('')
const libraries = ref<CloudBackupLibrary[]>([]), loadingHistory = ref(false), libraryError = ref(false)
const selected = ref<CloudBackupInfo | null>(null), destination = ref('')
const deleting = ref<{ item: CloudBackupInfo; library: string; only: boolean } | null>(null)
const days = ref<number | ''>(7), retention = ref<CloudRetentionPreview | null>(null)
const running = computed(() => cloudTaskRunning(status.value?.task ?? null))
const changed = computed(() => JSON.stringify(draft.value) !== saved.value)
const ready = computed(() => !!status.value?.settings.hasCredentials && !!status.value.settings.bucket && !changed.value && !busy.value)
const connectionState = computed(() => {
  if (changed.value) return labels.configurationChanged
  return status.value?.connectionTestedAt ? labels.connected : status.value?.settings.bucket ? labels.untested : labels.unconfigured
})
const legacy = computed(() => libraries.value.some(item => item.vaultId === status.value?.settings.vaultId && item.legacy)
  || !source.value && !!history.value?.some(item => item.key.startsWith('backups/')))
const formatTime = (value?: string) => value ? new Date(value).toLocaleString('zh-CN', { hour12: false }) : labels.never
const connectionTask = computed(() => status.value?.task?.operation === 'test' ? status.value.task : null)
const syncTask = computed(() => status.value?.task?.operation.startsWith('sync') ? status.value.task : null)
const backupTask = computed(() => status.value?.task && !connectionTask.value && !syncTask.value ? status.value.task : null)
const backupActions = computed(() => [{ id: 'delete', label: labels.deleteBackup, danger: true,
  disabled: !ready.value || running.value || loadingHistory.value, testId: 'cloud-backup-delete' }])
let generation = 0, historyGeneration = 0

function accept(value: CloudStatus, configuration = false): void {
  if (status.value && (value.revision ?? 0) < (status.value.revision ?? 0)) {
    if (!configuration || value.settings.vaultId !== status.value.settings.vaultId) return
  } else status.value = value
  if (configuration) {
    const { endpoint, bucket, region, prefix, forcePathStyle, retentionDays } = value.settings
    draft.value = { endpoint, bucket, region, prefix, forcePathStyle, accessKeyId: '', secretAccessKey: '' }
    saved.value = JSON.stringify(draft.value)
    days.value = retentionDays
  }
}
async function openConnection(): Promise<void> {
  connectionOpen.value = true
  await nextTick()
  connectionForm.value?.querySelector('input')?.focus()
}
async function perform(operation: () => Promise<void>): Promise<void> {
  if (busy.value) return
  const mine = generation
  busy.value = true; error.value = ''
  try { await operation() }
  catch (problem) { if (mine === generation) error.value = (problem as Error).message }
  finally { if (mine === generation) busy.value = false }
}
async function save(): Promise<void> {
  if (!status.value) return
  const { accessKeyId, secretAccessKey, ...connection } = draft.value, settings = status.value.settings
  const same = (Object.keys(connection) as (keyof typeof connection)[]).every(key => connection[key] === settings[key])
  const input = { ...connection, enabled: same && settings.enabled, intervalMinutes: settings.intervalMinutes,
    ...(accessKeyId || secretAccessKey ? { accessKeyId, secretAccessKey } : {}) }
  await perform(async () => {
    accept(await call('cloud:configure', input), true)
    history.value = null; libraries.value = []; source.value = ''; historyGeneration++
    toasts.info(labels.saved)
  })
}
async function setAutomatic(enabled: boolean): Promise<void> { await perform(async () => { accept(await call('cloud:backupEnable', { enabled })) }) }
async function run(): Promise<void> {
  await perform(async () => { await prepareContentAction(); accept(await call('cloud:run')) })
}
async function test(): Promise<void> { await perform(async () => { accept(await call('cloud:test')) }) }
async function cancel(): Promise<void> {
  try { accept(await call('cloud:cancel')) }
  catch (problem) { error.value = (problem as Error).message }
}
async function loadHistory(more = false, lookupLibraries = false): Promise<void> {
  const mine = ++historyGeneration
  loadingHistory.value = true; error.value = ''
  const lookup = lookupLibraries ? call('cloud:backupLibraries').then(value => {
    if (mine === historyGeneration) { libraries.value = value; libraryError.value = false }
  }).catch(() => { if (mine === historyGeneration) libraryError.value = true }) : Promise.resolve()
  try {
    const result = await call('cloud:history', { vaultId: source.value || undefined, before: more ? before.value : undefined })
    if (mine !== historyGeneration) return
    history.value = [...(more ? history.value ?? [] : []), ...result.items]; before.value = result.before
  } catch (problem) { if (mine === historyGeneration) error.value = (problem as Error).message }
  finally {
    await lookup
    if (mine === historyGeneration) loadingHistory.value = false
  }
}
function chooseBackup(item: CloudBackupInfo): void { selected.value = item; destination.value = ''; error.value = '' }
function chooseDelete(item: CloudBackupInfo): void {
  if (!ready.value || running.value || loadingHistory.value) return
  const library = item.vaultId === status.value?.settings.vaultId
    ? status.value.localName ?? labels.currentSource
    : libraries.value.find(candidate => candidate.vaultId === item.vaultId)?.name ?? labels.unnamedBackup
  deleting.value = { item, library, only: history.value?.length === 1 && !before.value }
  error.value = ''
}
async function deleteBackup(): Promise<void> {
  const target = deleting.value
  if (!target || !ready.value || running.value || loadingHistory.value) return
  const { key, vaultId } = target.item
  await perform(async () => {
    accept(await call('cloud:backupDelete', { key, vaultId, confirmed: true }))
    deleting.value = null
    history.value = history.value?.filter(item => item.key !== key || item.vaultId !== vaultId) ?? null
    await loadHistory()
  })
}
async function chooseDirectory(): Promise<void> { await perform(async () => { const directory = await call('cloud:pickDirectory'); if (directory) destination.value = directory }) }
async function restore(): Promise<void> {
  if (!selected.value || !destination.value) return
  const input = { key: selected.value.key, vaultId: selected.value.vaultId, directory: destination.value }
  await perform(async () => { accept(await call('cloud:restore', input)); selected.value = null; toasts.info(labels.restoreStarted) })
}
async function previewRetention(): Promise<void> {
  if (typeof days.value !== 'number') return
  const value = days.value
  await perform(async () => { retention.value = await call('cloud:retentionPreview', { days: value }) })
}
async function confirmRetention(): Promise<void> {
  if (!retention.value) return
  const { token } = retention.value
  retention.value = null
  await perform(async () => {
    const result = await call('cloud:retentionConfirm', { token })
    accept(result)
    days.value = result.settings.retentionDays
    if (history.value) await loadHistory(false, true)
  })
}
const off = on('cloud:changed', value => {
  if (value.settings.vaultId !== status.value?.settings.vaultId) return
  const prior = status.value.task
  accept(value)
  if (value.task?.operation === 'test' && value.task.phase === 'done' && value.task.finishedAt && !changed.value) connectionOpen.value = false
  if (history.value && value.task?.finishedAt && (value.task.id !== prior?.id || !prior.finishedAt)
    && value.task.phase === 'done' && value.task.operation === 'backup') void loadHistory(false, true)
})
watch(() => path, async () => {
  const mine = ++generation
  historyGeneration++
  status.value = null; history.value = null; libraries.value = []; selected.value = null; deleting.value = null; source.value = ''; retention.value = null
  busy.value = false; loadingHistory.value = false; error.value = ''; connectionOpen.value = false; backupOpen.value = false
  try { const result = await call('cloud:status'); if (mine === generation) accept(result, true) }
  catch (problem) { if (mine === generation) error.value = (problem as Error).message }
}, { immediate: true })
onBeforeUnmount(() => { generation++; historyGeneration++; off() })
</script>

<template>
  <section class="settings-card cloud-settings" data-testid="cloud-settings">
    <h3>{{ labels.title }}</h3>
    <template v-if="status">
      <CloudSyncSettings :key="path" :status :disabled="busy" :can-upload="ready && !!status.connectionTestedAt"
        @status="accept" @configure="openConnection">
        <CloudTaskStatus v-if="syncTask && syncTask.operation !== 'sync-join' && (running || syncTask.phase === 'failed')" :task="syncTask" @cancel="cancel" />
      </CloudSyncSettings>

      <details class="cloud-section" :open="connectionOpen" data-testid="cloud-connection-settings" @toggle="connectionOpen = ($event.target as HTMLDetailsElement).open">
        <summary>
          <strong>{{ labels.connectionDetails }}</strong>
          <span class="small muted" :class="{ 'cloud-connected': !!status.connectionTestedAt && !changed }"
            :data-testid="status.connectionTestedAt && !changed ? 'cloud-connected' : 'cloud-connection-state'">{{ connectionState }}</span>
          <ChevronDown :size="16" aria-hidden="true" />
        </summary>
        <form ref="connectionForm" @submit.prevent="save">
          <fieldset :disabled="busy || running">
            <CloudConnectionFields v-model="draft" :saved-keys="status.settings.hasCredentials" />
            <div class="settings-actions">
              <button type="submit" :disabled="!changed" data-testid="cloud-save">{{ labels.save }}</button>
              <button type="button" :disabled="!ready || running" data-testid="cloud-test" @click="test">{{ labels.test }}</button>
            </div>
          </fieldset>
        </form>
        <CloudTaskStatus v-if="connectionTask && (running || connectionTask.phase === 'failed')" :task="connectionTask" @cancel="cancel" />
      </details>

      <details class="cloud-section" :open="backupOpen" data-testid="cloud-history" @toggle="backupOpen = ($event.target as HTMLDetailsElement).open">
        <summary>
          <strong>{{ labels.history }}</strong>
          <span class="small muted">{{ status.settings.enabled ? labels.automaticOn : labels.automaticOff }} · {{ labels.retained(status.settings.retentionDays) }}</span>
          <ChevronDown :size="16" aria-hidden="true" />
        </summary>
        <div class="backup-controls">
          <label class="cloud-inline">
            <input type="checkbox" :checked="status.settings.enabled" :disabled="!ready || running" data-testid="cloud-enabled"
              @change="setAutomatic(($event.target as HTMLInputElement).checked)" />
            <span>{{ labels.automatic }}</span>
          </label>
          <form class="cloud-inline" @submit.prevent="previewRetention">
            <label class="cloud-inline">
              <span>{{ labels.retention }}</span>
              <input v-model.number="days" type="number" min="1" max="3650" required class="retention-days" data-testid="cloud-retention-days" :disabled="!ready || running" />
            </label>
            <button v-if="days !== status.settings.retentionDays" type="submit" :disabled="!ready || running" data-testid="cloud-retention-preview">{{ labels.applyRetention }}</button>
          </form>
        </div>
        <div class="settings-actions">
          <button type="button" :disabled="!ready || running" data-testid="cloud-run" @click="run">{{ labels.run }}</button>
          <button type="button" :disabled="!ready || loadingHistory" data-testid="cloud-history-refresh" @click="loadHistory(false, true)">{{ labels.refresh }}</button>
          <span class="muted small">{{ labels.backedUp }} <time data-testid="cloud-backed-up">{{ formatTime(status.lastBackupAt) }}</time></span>
        </div>
        <CloudTaskStatus v-if="backupTask" :task="backupTask" @cancel="cancel" />
        <div v-if="history !== null" class="backup-list">
          <label class="cloud-inline">
            <span>{{ labels.backupSource }}</span>
            <select v-model="source" :disabled="!ready || loadingHistory" data-testid="cloud-history-source" @change="loadHistory()">
              <option value="">{{ labels.currentSource }}</option>
              <option v-for="library in libraries.filter(item => item.vaultId !== status!.settings.vaultId)" :key="library.vaultId" :value="library.vaultId">
                {{ library.name ?? labels.unnamedBackup }} · {{ formatTime(library.recentAt) }} · {{ library.files }} 个文件
              </option>
            </select>
          </label>
          <p v-if="libraryError" class="small muted">{{ labels.sourceUnavailable }}</p>
          <button v-if="legacy && !source && !status.settings.legacyRetention" type="button" class="ghost small" :disabled="!ready || running"
            data-testid="cloud-retention-legacy" @click="previewRetention">{{ labels.applyLegacy }}</button>
          <p v-if="!history.length" class="small muted">{{ labels.historyEmpty }}</p>
          <article v-for="item in history" :key="item.key" class="backup-row" data-testid="cloud-backup" data-object-row>
            <div>
              <strong>{{ formatTime(item.createdAt) }}</strong>
              <p class="small muted">{{ item.files }} 个文件 · {{ formatFileSize(item.bytes) }}</p>
            </div>
            <div class="settings-actions">
              <button type="button" :disabled="!ready || running || loadingHistory" data-testid="cloud-restore-select" @click="chooseBackup(item)">{{ labels.restore }}</button>
              <ObjectMenu :actions="backupActions" :label="labels.backupActions" trigger-id="cloud-backup-more" menu-id="cloud-backup-menu" @select="chooseDelete(item)" />
            </div>
          </article>
          <button v-if="before" type="button" :disabled="loadingHistory" @click="loadHistory(true)">{{ labels.more }}</button>
        </div>
      </details>
    </template>

    <p v-if="error" class="settings-error" role="alert" data-testid="cloud-error">{{ error }}</p>
    <AppDialog v-if="selected" :title="labels.restoreTitle" :busy @close="selected = null">
      <p>{{ formatTime(selected.createdAt) }} · {{ selected.files }} 个文件</p>
      <div class="cloud-inline restore-path">
        <button type="button" :disabled="busy" data-testid="cloud-pick-directory" @click="chooseDirectory">{{ labels.chooseDirectory }}</button>
        <code v-if="destination" class="selectable" data-testid="cloud-destination">{{ destination }}</code>
      </div>
      <p class="small muted">{{ labels.restoreHint }}</p>
      <p v-if="error" class="dialog-error" role="alert">{{ error }}</p>
      <template #footer><div class="dialog-actions"><button type="button" :disabled="busy" @click="selected = null">{{ t.common.cancel }}</button><button type="button" class="primary" :disabled="!destination || busy || running" data-testid="cloud-restore-confirm" @click="restore">{{ labels.restore }}</button></div></template>
    </AppDialog>
    <AppDialog v-if="deleting" :title="labels.deleteBackupTitle" :busy @close="deleting = null">
      <p>{{ labels.deleteBackupHint(deleting.library, formatTime(deleting.item.createdAt)) }}</p>
      <p v-if="deleting.only" class="small muted delete-backup-hint" data-testid="cloud-delete-only">{{ labels.onlyBackup }}</p>
      <p v-if="error" class="dialog-error delete-backup-hint" role="alert">{{ error }}</p>
      <template #footer>
        <div class="dialog-actions">
          <button type="button" :disabled="busy" @click="deleting = null">{{ t.common.cancel }}</button>
          <button type="button" class="danger-button" :disabled="!ready || running || loadingHistory" data-testid="cloud-delete-confirm" @click="deleteBackup">{{ labels.deleteBackup }}</button>
        </div>
      </template>
    </AppDialog>
    <AppDialog v-if="retention" :title="labels.confirmRetention" :busy @close="retention = null">
      <p data-testid="cloud-retention-impact">{{ labels.retentionImpact(retention.days, retention.expired) }}</p>
      <template #footer>
        <div class="dialog-actions">
          <button type="button" :disabled="busy" @click="retention = null">{{ t.common.cancel }}</button>
          <button type="button" :class="retention.expired ? 'danger-button' : 'primary'" :disabled="busy || running" data-testid="cloud-retention-confirm" @click="confirmRetention">{{ labels.applyRetention }}</button>
        </div>
      </template>
    </AppDialog>
  </section>
</template>

<style scoped>
.cloud-settings { display:grid; gap:var(--space-4); }
.cloud-settings > h3 { margin:0; }
.cloud-section { border-top:1px solid var(--border); }
.cloud-section > summary { display:flex; align-items:center; flex-wrap:wrap; gap:var(--space-2) var(--space-3); cursor:pointer; padding-top:var(--space-4); }
.cloud-section > summary svg { flex:none; margin-left:auto; }
.cloud-section[open] > summary svg { transform:rotate(180deg); }
.cloud-section > :not(summary) { margin-top:var(--space-3); }
.cloud-section fieldset { display:grid; gap:var(--space-3); border:0; padding:0; margin:0; min-width:0; }
.cloud-connected { color:var(--accent); }
.cloud-inline, .backup-controls, .backup-row { display:flex; flex-wrap:wrap; align-items:center; gap:var(--space-2); }
.backup-controls { justify-content:space-between; }
.retention-days { width:7rem; max-width:100%; }
.backup-list { display:grid; gap:var(--space-3); }
.backup-list select { max-width:100%; }
.backup-row { justify-content:space-between; padding:var(--space-2) 0; border-top:1px solid var(--border); }
.backup-row p, .cloud-settings p { margin:0; }
.restore-path { margin:var(--space-3) 0; overflow-wrap:anywhere; }
.delete-backup-hint { margin-top:var(--space-2); }
.danger-button { border-color:var(--danger); color:var(--danger); }
</style>
