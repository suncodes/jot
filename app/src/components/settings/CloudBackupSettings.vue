<script setup lang="ts">
import { computed, onBeforeUnmount, reactive, ref, watch } from 'vue'
import type { CloudBackupInfo, CloudSettingsInput, CloudStatus } from '@shared/cloud'
import { cloudTaskRunning } from '@shared/cloud'
import { call, on } from '@/api'
import AppDialog from '@/components/AppDialog.vue'
import { useToastsStore } from '@/stores/toasts'
import { prepareContentAction } from '@/utils/pendingEdits'
import { t } from '@/strings'

const { path } = defineProps<{ path: string }>()
const labels = t.cloud, toasts = useToastsStore()
const status = ref<CloudStatus | null>(null), error = ref(''), busy = ref(false), loadingHistory = ref(false)
const draft = reactive<CloudSettingsInput>({ endpoint: '', region: 'us-east-1', bucket: '', prefix: '', forcePathStyle: false, enabled: false, intervalMinutes: 5 })
const accessKeyId = ref(''), secretAccessKey = ref(''), saved = ref('')
const history = ref<CloudBackupInfo[] | null>(null), before = ref<string>(), remoteVaultId = ref('')
const selected = ref<CloudBackupInfo | null>(null), destination = ref('')
const running = computed(() => cloudTaskRunning(status.value?.task ?? null))
const byteProgress = computed(() => !!status.value?.task?.totalBytes && ['uploading', 'downloading'].includes(status.value.task.phase))
const changed = computed(() => JSON.stringify(draft) !== saved.value || !!accessKeyId.value || !!secretAccessKey.value)
const ready = computed(() => !!status.value?.settings.hasCredentials && !!status.value.settings.bucket && !changed.value && !busy.value)
const formatTime = (value?: string) => value ? new Date(value).toLocaleString('zh-CN', { hour12: false }) : labels.never
const formatBytes = (value: number) => value < 1024 ** 2 ? (value / 1024).toFixed(1) + ' KiB' : (value / 1024 ** 2).toFixed(1) + ' MiB'
let generation = 0

function accept(value: CloudStatus, configuration = false): void {
  status.value = value
  if (configuration) {
    const { vaultId: _vaultId, hasCredentials: _hasCredentials, ...settings } = value.settings
    Object.assign(draft, settings)
    saved.value = JSON.stringify(draft)
    accessKeyId.value = ''; secretAccessKey.value = ''
  }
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
  const input = { ...draft, ...(accessKeyId.value || secretAccessKey.value ? { accessKeyId: accessKeyId.value, secretAccessKey: secretAccessKey.value } : {}) }
  await perform(async () => { accept(await call('cloud:configure', input), true); history.value = null; toasts.info(labels.saved) })
}
async function run(): Promise<void> {
  await perform(async () => { await prepareContentAction(); accept(await call('cloud:run')) })
}
async function test(): Promise<void> { await perform(async () => { accept(await call('cloud:test')) }) }
async function cancel(): Promise<void> { await perform(async () => { accept(await call('cloud:cancel')) }) }
async function loadHistory(more = false): Promise<void> {
  if (loadingHistory.value) return
  const mine = generation
  loadingHistory.value = true; error.value = ''
  try {
    const result = await call('cloud:history', { vaultId: remoteVaultId.value.trim() || undefined, before: more ? before.value : undefined })
    if (mine !== generation) return
    history.value = [...(more ? history.value ?? [] : []), ...result.items]; before.value = result.before
  } catch (problem) { if (mine === generation) error.value = (problem as Error).message }
  finally { if (mine === generation) loadingHistory.value = false }
}
function chooseBackup(item: CloudBackupInfo): void { selected.value = item; destination.value = ''; error.value = '' }
async function chooseDirectory(): Promise<void> { await perform(async () => { const directory = await call('cloud:pickDirectory'); if (directory) destination.value = directory }) }
async function restore(): Promise<void> {
  if (!selected.value || !destination.value) return
  const input = { key: selected.value.key, vaultId: selected.value.vaultId, directory: destination.value }
  await perform(async () => { accept(await call('cloud:restore', input)); selected.value = null; toasts.info(labels.restoreStarted) })
}

const off = on('cloud:changed', value => { if (value.settings.vaultId === status.value?.settings.vaultId) accept(value) })
watch(() => path, async () => {
  const mine = ++generation
  status.value = null; history.value = null; selected.value = null; remoteVaultId.value = ''; busy.value = false; loadingHistory.value = false
  error.value = ''
  try { const result = await call('cloud:status'); if (mine === generation) accept(result, true) }
  catch (problem) { if (mine === generation) error.value = (problem as Error).message }
}, { immediate: true })
onBeforeUnmount(() => { generation++; off() })
</script>

<template>
  <section class="settings-card cloud-settings" data-testid="cloud-settings">
    <h3>{{ labels.title }}</h3>
    <p class="small muted">{{ labels.intro }}</p>
    <form v-if="status" @submit.prevent="save">
      <fieldset :disabled="busy || running">
        <label class="settings-row"><span>{{ labels.endpoint }}</span><input v-model="draft.endpoint" type="url" :placeholder="labels.endpointHint" data-testid="cloud-endpoint" /></label>
        <label class="settings-row"><span>{{ labels.region }}</span><input v-model="draft.region" required type="text" data-testid="cloud-region" /></label>
        <label class="settings-row"><span>{{ labels.bucket }}</span><input v-model="draft.bucket" required type="text" data-testid="cloud-bucket" /></label>
        <label class="settings-row"><span>{{ labels.prefix }}</span><input v-model="draft.prefix" type="text" placeholder="jot-backups" data-testid="cloud-prefix" /></label>
        <label class="settings-row"><span>{{ labels.accessKeyId }}</span><input v-model="accessKeyId" type="password" autocomplete="off" :placeholder="status.settings.hasCredentials ? labels.credentialsSaved : labels.credentialsRequired" data-testid="cloud-access-key" /></label>
        <label class="settings-row"><span>{{ labels.secretAccessKey }}</span><input v-model="secretAccessKey" type="password" autocomplete="new-password" :placeholder="status.settings.hasCredentials ? labels.credentialsSaved : labels.credentialsRequired" data-testid="cloud-secret-key" /></label>
        <label class="settings-row"><span>{{ labels.forcePathStyle }}</span><input v-model="draft.forcePathStyle" type="checkbox" data-testid="cloud-path-style" /></label>
        <label class="settings-row"><span>{{ labels.automatic }}</span><input v-model="draft.enabled" type="checkbox" data-testid="cloud-enabled" /></label>
        <label class="settings-row"><span>{{ labels.interval }}</span><input v-model.number="draft.intervalMinutes" type="number" min="1" max="1440" required data-testid="cloud-interval" /></label>
        <p class="small muted">{{ labels.scheduleHint }}</p>
        <button type="submit" :disabled="!changed" data-testid="cloud-save">{{ labels.save }}</button>
      </fieldset>
    </form>
    <template v-if="status">
      <div class="settings-actions cloud-actions">
        <button type="button" :disabled="!ready || running" data-testid="cloud-test" @click="test">{{ labels.test }}</button>
        <button type="button" class="primary" :disabled="!ready || running" data-testid="cloud-run" @click="run">{{ labels.run }}</button>
        <button v-if="running" type="button" :disabled="busy" data-testid="cloud-cancel" @click="cancel">{{ labels.cancel }}</button>
      </div>
      <p v-if="changed" class="small muted">{{ labels.configurationChanged }}</p>
      <dl class="cloud-times small">
        <dt>{{ labels.vaultId }}</dt><dd><code class="selectable" data-testid="cloud-vault-id">{{ status.settings.vaultId }}</code></dd>
        <dt>{{ labels.checked }}</dt><dd data-testid="cloud-checked">{{ formatTime(status.lastCheckedAt) }}</dd>
        <dt>{{ labels.backedUp }}</dt><dd data-testid="cloud-backed-up">{{ formatTime(status.lastBackupAt) }}</dd>
      </dl>
      <p class="small muted">{{ labels.vaultIdHint }}</p>
      <div v-if="status.task" class="cloud-task" role="status" aria-live="polite" data-testid="cloud-task" :data-phase="status.task.phase">
        <strong>{{ labels.phases[status.task.phase] }}</strong>
        <span v-if="status.task.totalFiles">{{ labels.progress(status.task.completedFiles, status.task.totalFiles) }}</span>
        <span v-if="status.task.totalBytes" data-testid="cloud-transfer-bytes">{{ labels.bytesProgress(formatBytes(status.task.transferredBytes), formatBytes(status.task.totalBytes)) }}</span>
        <progress v-if="running && status.task.totalFiles" :value="byteProgress ? status.task.transferredBytes : status.task.completedFiles" :max="byteProgress ? status.task.totalBytes : status.task.totalFiles" :aria-label="labels.transferProgress" data-testid="cloud-progress"></progress>
        <p v-if="status.task.message">{{ status.task.message }}</p>
        <code v-if="status.task.restoredPath" class="selectable" data-testid="cloud-restored-path">{{ status.task.restoredPath }}</code>
      </div>
      <p v-if="status.pending" class="small muted">{{ labels.pending }}</p>
      <details class="cloud-history" data-testid="cloud-history">
        <summary>{{ labels.history }}</summary>
        <label class="settings-row"><span>{{ labels.remoteVaultId }}</span><input v-model="remoteVaultId" type="text" :placeholder="status.settings.vaultId" data-testid="cloud-history-vault" @input="history = null; before = undefined" /></label>
        <button type="button" :disabled="!ready || loadingHistory || running" data-testid="cloud-history-refresh" @click="loadHistory()">{{ labels.refresh }}</button>
        <p v-if="history && !history.length" class="small muted">{{ labels.historyEmpty }}</p>
        <article v-for="item in history" :key="item.key" class="cloud-history-item" data-testid="cloud-backup">
          <div><strong>{{ formatTime(item.createdAt) }}</strong><small class="muted">{{ item.files }} 个文件 · {{ formatBytes(item.bytes) }} · {{ item.appVersion }}</small></div>
          <button type="button" :disabled="!ready || running" data-testid="cloud-restore-select" @click="chooseBackup(item)">{{ labels.restore }}</button>
        </article>
        <button v-if="before" type="button" :disabled="loadingHistory || !ready" @click="loadHistory(true)">{{ labels.more }}</button>
      </details>
    </template>
    <p v-if="error" class="settings-error" role="alert" data-testid="cloud-error">{{ error }}</p>
    <p class="small muted">{{ labels.scopeHint }}</p>
    <p class="small muted">{{ labels.consistencyHint }}</p>
    <p class="small muted">{{ labels.privacyHint }}</p>
    <AppDialog v-if="selected" :title="labels.restoreTitle" :busy="busy" @close="selected = null">
      <div class="cloud-restore-dialog">
        <p>{{ formatTime(selected.createdAt) }} · {{ selected.files }} 个文件 · {{ formatBytes(selected.bytes) }}</p>
        <p class="small muted">{{ labels.restoreHint }}</p>
        <span>{{ labels.destination }}</span><code v-if="destination" class="selectable" data-testid="cloud-destination">{{ destination }}</code>
        <button type="button" :disabled="busy" data-testid="cloud-pick-directory" @click="chooseDirectory">{{ labels.chooseDirectory }}</button>
        <p v-if="error" class="settings-error" role="alert">{{ error }}</p>
      </div>
      <template #footer><div class="dialog-actions"><button type="button" :disabled="busy" @click="selected = null">{{ t.common.cancel }}</button><button type="button" class="primary" :disabled="!destination || busy" data-testid="cloud-restore-confirm" @click="restore">{{ labels.restore }}</button></div></template>
    </AppDialog>
  </section>
</template>

<style scoped>
.cloud-settings > p { line-height:var(--line-height); }
fieldset { min-width:0; padding:0; margin:var(--space-4) 0; border:0; }
.settings-row input { min-width:0; width:100%; }
.settings-row input[type='checkbox'] { width:auto; justify-self:start; }
.cloud-actions { margin-top:var(--space-4); }
.cloud-times { display:grid; grid-template-columns:140px minmax(0,1fr); gap:var(--space-2) var(--space-3); }
.cloud-times dt { color:var(--text-muted); }
.cloud-times dd { min-width:0; margin:0; overflow-wrap:anywhere; }
.cloud-task { display:grid; gap:var(--space-2); padding:var(--space-3); border:1px solid var(--border); border-radius:var(--radius-s); font-size:var(--font-size-small); }
.cloud-task p { margin:0; overflow-wrap:anywhere; }
.cloud-task progress { width:100%; accent-color:var(--accent); }
.cloud-history { margin:var(--space-4) 0; }
.cloud-history summary { cursor:pointer; margin-bottom:var(--space-3); }
.cloud-history > button { margin:var(--space-3) 0; }
.cloud-history-item { display:flex; align-items:center; flex-wrap:wrap; gap:var(--space-3); padding:var(--space-3) 0; border-bottom:1px solid var(--border); }
.cloud-history-item > div { flex:1; min-width:180px; }
.cloud-history-item small { display:block; margin-top:var(--space-1); }
.cloud-restore-dialog { display:grid; gap:var(--space-3); }
@container content (max-width:600px) { .cloud-times { grid-template-columns:minmax(0,1fr); } }
</style>
