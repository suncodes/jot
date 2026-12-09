<script setup lang="ts">
import { computed, ref, shallowRef, watch } from 'vue'
import type { CloudJoinPreview, CloudStatus, CloudSyncConflict, CloudSyncResolution, CloudSyncResolutionInput } from '@shared/cloud'
import { cloudTaskRunning } from '@shared/cloud'
import { readCloudInvite } from '@shared/cloud-invite'
import AppDialog from '@/components/AppDialog.vue'
import ObjectMenu from '@/components/ObjectMenu.vue'
import CloudConnectionFields from './CloudConnectionFields.vue'
import { call } from '@/api'
import { prepareContentAction } from '@/utils/pendingEdits'
import { useToastsStore } from '@/stores/toasts'
import { t } from '@/strings'

const { status, disabled, canUpload } = defineProps<{ status: CloudStatus; disabled: boolean; canUpload: boolean }>()
const emit = defineEmits<{ status: [value: CloudStatus]; configure: [] }>()
const labels = t.cloud.sync
const toasts = useToastsStore()
const dialog = ref<'upload' | 'share' | 'invite' | 'join' | null>(null)
const code = ref('')
const preview = ref<CloudJoinPreview | null>(null)
const mode = ref<'new' | 'replace'>('new')
const manual = ref(false), waitingForConnection = ref(false)
const joinDraft = ref({ endpoint: '', bucket: '', region: 'us-east-1', prefix: '', forcePathStyle: false, accessKeyId: '', secretAccessKey: '' })
const shareTaskId = ref<string>(), shareSaved = ref(false)
const busy = ref(false)
const error = ref('')
const checked = ref(new Map<string, string>())
// 确认对话框只替换整份快照，保留可通过 IPC 传递的普通对象。
const confirmation = shallowRef<{ input: CloudSyncResolutionInput; title: string; message: string; label: string } | null>(null)
const running = computed(() => cloudTaskRunning(status.task))
const blocked = computed(() => disabled || busy.value || running.value)
const selectable = computed(() => status.sync?.conflicts.filter(item => item.canResolve && !item.directoryRecovery) ?? [])
const selection = computed(() => selectable.value.filter(item => checked.value.get(item.path) === item.fingerprint))
const canBatchKeepBoth = computed(() => selection.value.every(item => item.canKeepBoth))
watch(selectable, items => {
  if (!checked.value.size) return
  const current = new Map(items.map(item => [item.path, item.fingerprint]))
  for (const [path, fingerprint] of checked.value) if (current.get(path) !== fingerprint) checked.value.delete(path)
})
const invitation = computed(() => {
  if (!/^jot:/i.test(code.value.trim())) return null
  try { return readCloudInvite(code.value) } catch { return null }
})
const savedConnection = computed(() => !!status.settings.bucket && status.settings.hasCredentials)
const matchingInvite = computed(() => {
  const destination = invitation.value?.connection
  if (!destination || !savedConnection.value) return false
  return (Object.keys(destination) as (keyof typeof destination)[]).every(key => destination[key] === status.settings[key])
})
const joinTask = computed(() => status.task?.operation === 'sync-join' ? status.task : null)
const syncMessage = computed(() => {
  if (running.value && status.task?.operation.startsWith('sync')) return labels.working
  if (!status.sync?.enabled) return labels.paused
  if (status.task?.operation === 'sync' && status.task.phase === 'failed') return labels.failed
  if (status.sync?.conflicts.length) return labels.pendingConflicts(status.sync.conflicts.length)
  return status.pending || !status.sync.lastSyncedAt ? labels.pending : labels.synced
})
const initial = computed(() => !status.sync || (status.sync.canShare && !status.sync.lastSyncedAt && !status.sync.enabled))
const menu = computed(() => [
  ...(status.sync?.canShare ? [{ id: 'share', label: status.sync.shared ? labels.changeShare : labels.share, disabled: blocked.value, testId: 'sync-share' }] : []),
  ...(status.sync?.canShare && status.sync.shared ? [{ id: 'invite', label: labels.copyInvite, disabled: blocked.value, testId: 'sync-copy-invite' }] : []),
  { id: 'join', label: labels.join, disabled: blocked.value, testId: 'sync-join' },
  ...(!status.sync?.enabled ? [{ id: 'disconnect', label: labels.disconnect, disabled: blocked.value }] : []),
])

function openDialog(kind: NonNullable<typeof dialog.value>): void {
  waitingForConnection.value = false
  dialog.value = kind
  code.value = ''
  preview.value = null
  mode.value = 'new'
  manual.value = !savedConnection.value
  joinDraft.value = { endpoint: '', bucket: '', region: 'us-east-1', prefix: '', forcePathStyle: false, accessKeyId: '', secretAccessKey: '' }
  shareTaskId.value = undefined
  shareSaved.value = false
  error.value = ''
}
function closeDialog(): void {
  if (busy.value) return
  dialog.value = null
  code.value = ''
  preview.value = null
  shareTaskId.value = undefined
  joinDraft.value.accessKeyId = ''; joinDraft.value.secretAccessKey = ''
  error.value = ''
}
function uploadEntry(): void {
  if (canUpload) openDialog('upload')
  else { waitingForConnection.value = true; emit('configure') }
}
watch(() => canUpload, ready => { if (ready && waitingForConnection.value) openDialog('upload') })
watch(() => status.task, task => {
  if (!task?.finishedAt || task.id !== shareTaskId.value) return
  shareTaskId.value = undefined
  if (task.phase === 'done') shareSaved.value = true
  else error.value = task.message ?? labels.failed
})

async function perform(operation: () => Promise<void>): Promise<void> {
  if (busy.value) return
  busy.value = true
  error.value = ''
  try { await operation() }
  catch (problem) { error.value = (problem as Error).message }
  finally { busy.value = false }
}
async function action(operation: () => Promise<CloudStatus>): Promise<void> {
  if (blocked.value) return
  await perform(async () => { emit('status', await operation()) })
}
async function publish(): Promise<void> {
  await action(async () => { await prepareContentAction(); return call('cloud:syncPublish') })
  if (!error.value) closeDialog()
}
async function share(): Promise<void> {
  await action(async () => {
    const result = await call('cloud:syncShare', { passphrase: code.value })
    shareTaskId.value = result.task?.id
    return result
  })
}
async function copyInvite(): Promise<void> {
  if (blocked.value) return
  await perform(async () => {
    const link = await call('cloud:syncInvite', { passphrase: code.value })
    await navigator.clipboard.writeText(link)
    toasts.info(labels.inviteCopied)
  })
  if (!error.value) closeDialog()
}
async function find(): Promise<void> {
  if (blocked.value) return
  await perform(async () => {
    const fromLink = /^jot:/i.test(code.value.trim()) ? readCloudInvite(code.value) : null
    const { accessKeyId, secretAccessKey, ...location } = joinDraft.value
    const connection = fromLink?.connection ?? (manual.value ? location : undefined)
    const keys = accessKeyId || secretAccessKey ? { accessKeyId, secretAccessKey } : {}
    preview.value = await call('cloud:syncFindJoin', { passphrase: fromLink?.passphrase ?? code.value,
      ...(connection ? { connection: { ...connection, ...keys } } : {}) })
    code.value = ''
    joinDraft.value.accessKeyId = ''; joinDraft.value.secretAccessKey = ''
  })
}
async function join(): Promise<void> {
  const token = preview.value?.token
  if (!token || blocked.value) return
  await perform(async () => {
    const directory = mode.value === 'new' ? await call('cloud:pickDirectory') : null
    if (mode.value === 'new' && !directory) return
    await prepareContentAction()
    await call('cloud:syncJoin', directory ? { token, mode: 'new', directory } : { token, mode: 'replace', confirmed: true })
    window.location.reload()
  })
}
function select(id: string): void {
  if (id === 'share' || id === 'invite' || id === 'join') openDialog(id)
  else if (id === 'disconnect') void action(() => call('cloud:syncDisconnect'))
}
function selectConflict(conflict: CloudSyncConflict, selected: boolean): void {
  if (selected) checked.value.set(conflict.path, conflict.fingerprint)
  else checked.value.delete(conflict.path)
}
function selectAllConflicts(selected: boolean): void {
  checked.value = new Map(selected ? selectable.value.map(item => [item.path, item.fingerprint]) : [])
}
function resolution(conflict: CloudSyncConflict, choice: CloudSyncResolution['choice']): CloudSyncResolution {
  return { path: conflict.path, fingerprint: conflict.fingerprint, choice }
}
function confirmBatch(choice: CloudSyncResolution['choice'], label: string): void {
  if (blocked.value || !selection.value.length || choice === 'both' && !canBatchKeepBoth.value) return
  const input = selection.value.map(conflict => resolution(conflict, choice))
  confirmation.value = { label, input, title: labels.batchTitle, message: labels.batchConfirm(input.length, label) }
  error.value = ''
}
function confirmDirectory(conflict: CloudSyncConflict): void {
  if (blocked.value || !conflict.directoryRecovery) return
  confirmation.value = { label: labels.repairDirectory, input: resolution(conflict, 'local'), title: labels.repairDirectoryTitle,
    message: labels.repairDirectoryConfirm(conflict.path, conflict.directoryRecovery.files) }
  error.value = ''
}
async function resolve(input: CloudSyncResolutionInput): Promise<void> {
  await action(async () => {
    await prepareContentAction()
    const result = await call('cloud:syncResolve', input)
    confirmation.value = null
    return result
  })
}
</script>

<template>
  <section class="cloud-sync" data-testid="cloud-sync-settings">
    <div class="cloud-sync-header">
      <h4>{{ labels.cloudVault }}</h4>
      <div v-if="initial" class="settings-actions">
        <button type="button" class="primary" :disabled="blocked" data-testid="sync-upload" @click="uploadEntry">{{ labels.upload }}</button>
        <button type="button" :disabled="blocked" data-testid="sync-join" @click="openDialog('join')">{{ labels.join }}</button>
      </div>
      <div v-else-if="status.sync" class="settings-actions">
        <button type="button" :disabled="blocked" data-testid="sync-pause" @click="action(() => call('cloud:syncEnable', { enabled: !status.sync!.enabled }))">{{ status.sync.enabled ? labels.pause : labels.resume }}</button>
        <ObjectMenu :actions="menu" :label="labels.details" trigger-id="sync-more" menu-id="sync-menu" @select="select" />
      </div>
    </div>
    <p v-if="status.sync && !initial" class="sync-status small muted" role="status" data-testid="sync-message">
      {{ syncMessage }}<template v-if="status.sync.lastSyncedAt"> · {{ new Date(status.sync.lastSyncedAt).toLocaleString('zh-CN', { hour12: false }) }}</template>
    </p>
    <p v-if="status.sync?.recoveryPath" class="small muted">{{ labels.recovery }} <code class="selectable" data-testid="sync-recovery-path">{{ status.sync.recoveryPath }}</code></p>
    <details v-if="status.sync?.conflicts.length" class="sync-conflicts" data-testid="sync-conflicts">
      <summary>{{ labels.conflicts(status.sync.conflicts.length) }}</summary>
      <div v-if="selectable.length" class="sync-batch settings-actions">
        <label>
          <input type="checkbox" :checked="selection.length === selectable.length" :indeterminate="selection.length > 0 && selection.length < selectable.length"
            :disabled="blocked" data-testid="sync-conflict-all" @change="selectAllConflicts(($event.target as HTMLInputElement).checked)" />
          <span>{{ labels.selectAllConflicts }}</span>
        </label>
        <template v-if="selection.length">
          <span class="small muted" data-testid="sync-conflict-selected">{{ labels.selectedConflicts(selection.length) }}</span>
          <button type="button" :disabled="blocked" data-testid="sync-batch-local" @click="confirmBatch('local', labels.keepLocal)">{{ labels.batchLocal }}</button>
          <button type="button" :disabled="blocked" data-testid="sync-batch-remote" @click="confirmBatch('remote', labels.useRemote)">{{ labels.batchRemote }}</button>
          <button type="button" :disabled="blocked || !canBatchKeepBoth" :title="canBatchKeepBoth ? undefined : labels.batchBothHint"
            data-testid="sync-batch-both" @click="confirmBatch('both', labels.keepBoth)">{{ labels.batchBoth }}</button>
        </template>
      </div>
      <article v-for="conflict in status.sync.conflicts" :key="conflict.path" class="sync-conflict small" data-testid="sync-conflict">
        <label v-if="conflict.canResolve && !conflict.directoryRecovery" class="sync-conflict-title">
          <input type="checkbox" :checked="checked.get(conflict.path) === conflict.fingerprint" :disabled="blocked"
            data-testid="sync-conflict-select" @change="selectConflict(conflict, ($event.target as HTMLInputElement).checked)" />
          <strong>{{ conflict.path }}</strong>
        </label>
        <strong v-else>{{ conflict.path }}</strong>
        <p>{{ conflict.reason }}</p>
        <div v-if="conflict.directoryRecovery" class="settings-actions">
          <button type="button" :disabled="blocked" data-testid="sync-repair-directory" @click="confirmDirectory(conflict)">{{ labels.repairDirectory }}</button>
        </div>
        <div v-else-if="conflict.canResolve" class="settings-actions">
          <button type="button" :disabled="blocked" data-testid="sync-keep-local" @click="resolve(resolution(conflict, 'local'))">{{ labels.keepLocal }}</button>
          <button type="button" :disabled="blocked" data-testid="sync-use-remote" @click="resolve(resolution(conflict, 'remote'))">{{ labels.useRemote }}</button>
          <button v-if="conflict.canKeepBoth" type="button" :disabled="blocked" data-testid="sync-keep-both" @click="resolve(resolution(conflict, 'both'))">{{ labels.keepBoth }}</button>
        </div>
        <p v-else>{{ labels.directoryConflict }}</p>
      </article>
    </details>
    <slot />
    <p v-if="error && !dialog && !confirmation" class="settings-error" role="alert" data-testid="sync-error">{{ error }}</p>
    <AppDialog v-if="confirmation" :title="confirmation.title" :busy @close="confirmation = null">
      <p>{{ confirmation.message }}</p>
      <p v-if="error" class="dialog-error" role="alert">{{ error }}</p>
      <template #footer>
        <div class="dialog-actions">
          <button type="button" :disabled="busy" @click="confirmation = null">{{ t.common.cancel }}</button>
          <button type="button" class="primary" :disabled="blocked" :data-testid="Array.isArray(confirmation.input) ? 'sync-batch-confirm' : 'sync-repair-directory-confirm'"
            @click="resolve(confirmation.input)">{{ confirmation.label }}</button>
        </div>
      </template>
    </AppDialog>
    <AppDialog v-if="dialog" :title="dialog === 'upload' ? labels.upload : dialog === 'join' ? labels.join : dialog === 'invite' ? labels.copyInvite : (status.sync?.shared ? labels.changeShare : labels.share)"
      :busy="busy || !!shareTaskId" scroll-body @close="closeDialog">
      <div class="sync-dialog">
        <p v-if="dialog === 'upload'">{{ labels.uploadHint(status.localName ?? labels.unnamed) }}</p>
        <p v-else-if="shareSaved" role="status">{{ labels.shareSaved }}</p>
        <form v-else-if="!preview" id="cloud-passphrase-form" @submit.prevent="dialog === 'share' ? share() : dialog === 'invite' ? copyInvite() : find()">
          <label>
            <span class="dialog-field">{{ dialog === 'join' ? labels.lookup : labels.passphrase }}</span>
            <input v-model="code" class="dialog-input" type="password" required minlength="8" :maxlength="dialog === 'join' ? 12000 : 128"
              :disabled="busy || !!shareTaskId" :autocomplete="dialog === 'share' ? 'new-password' : 'off'" data-testid="sync-passphrase" autofocus />
          </label>
          <template v-if="dialog === 'join'">
            <template v-if="invitation">
              <p class="small muted" data-testid="sync-invite-target">{{ invitation.connection.endpoint || 'AWS S3' }} · {{ invitation.connection.bucket }}<template v-if="invitation.connection.prefix"> / {{ invitation.connection.prefix }}</template></p>
              <fieldset v-if="!matchingInvite" :disabled="busy">
                <legend>{{ labels.joinSecret }}</legend>
                <CloudConnectionFields v-model="joinDraft" namespace="join" credentials-only />
              </fieldset>
            </template>
            <details v-else :open="manual" @toggle="manual = ($event.target as HTMLDetailsElement).open">
              <summary>{{ labels.joinSettings }}</summary>
              <fieldset v-if="manual" :disabled="busy">
                <CloudConnectionFields v-model="joinDraft" namespace="join" />
              </fieldset>
            </details>
          </template>
          <p v-else-if="dialog === 'share'" class="small muted">{{ labels.passphraseHint }}<template v-if="status.sync?.shared"> {{ labels.changeHint }}</template></p>
        </form>
        <template v-else>
          <p data-testid="sync-found">{{ labels.found(preview.name) }}</p>
          <fieldset class="join-modes" :disabled="busy">
            <label><input v-model="mode" type="radio" value="new" name="join-mode" data-testid="sync-join-new" />{{ labels.newVault }}</label>
            <label><input v-model="mode" type="radio" value="replace" name="join-mode" data-testid="sync-join-replace" />{{ labels.replace }}</label>
          </fieldset>
          <p class="small muted">{{ mode === 'new' ? labels.chooseEmpty : labels.replaceHint }}</p>
        </template>
        <p v-if="busy && joinTask?.message" class="small muted" role="status">{{ joinTask.message }}</p>
        <p v-if="busy && joinTask?.totalFiles" class="small muted" role="status">{{ t.cloud.progress(joinTask.completedFiles, joinTask.totalFiles) }}</p>
        <p v-if="error" class="dialog-error" role="alert" data-testid="sync-dialog-error">{{ error }}</p>
      </div>
      <template #footer>
        <div class="dialog-actions">
          <button v-if="busy && joinTask && running" type="button" data-testid="sync-join-cancel" @click="call('cloud:cancel')">{{ t.cloud.cancel }}</button>
          <button v-else type="button" :disabled="busy || !!shareTaskId" @click="closeDialog">{{ shareSaved ? t.common.close : t.common.cancel }}</button>
          <button v-if="dialog === 'upload'" type="button" class="primary" :disabled="blocked" data-testid="sync-upload-confirm" @click="publish">{{ labels.upload }}</button>
          <button v-else-if="shareSaved" type="button" class="primary" :disabled="blocked" data-testid="sync-invite-confirm" @click="copyInvite">{{ labels.copyInvite }}</button>
          <button v-else-if="!preview" type="submit" form="cloud-passphrase-form" class="primary" :disabled="blocked || code.trim().length < 8" data-testid="sync-passphrase-submit">{{ dialog === 'share' ? t.actions.save : dialog === 'invite' ? labels.copyInvite : busy ? labels.finding : labels.find }}</button>
          <button v-else type="button" class="primary" :disabled="blocked" data-testid="sync-join-confirm" @click="join">{{ mode === 'new' ? labels.downloadOpen : labels.replaceOpen }}</button>
        </div>
      </template>
    </AppDialog>
  </section>
</template>

<style scoped>
.cloud-sync-header { display:flex; justify-content:space-between; flex-wrap:wrap; align-items:center; gap:var(--space-3); }
.cloud-sync-header h4 { margin:0; font-size:var(--font-size-ui); }
.sync-status { margin:var(--space-1) 0 0; }
.sync-batch { margin-top:var(--space-3); }
.sync-batch label, .sync-conflict-title { display:inline-flex; align-items:center; gap:var(--space-2); }
.sync-conflicts, .cloud-sync :deep(.cloud-task) { margin-top:var(--space-3); }
.sync-conflict { margin:var(--space-3) 0; padding:var(--space-3) 0; border-bottom:1px solid var(--border); overflow-wrap:anywhere; }
summary { cursor:pointer; }
.sync-dialog { display:grid; gap:var(--space-3); }
.sync-dialog fieldset { min-width:0; border:0; padding:0; margin:var(--space-2) 0 0; }
.sync-dialog legend { color:var(--text-muted); font-size:var(--font-size-small); margin-bottom:var(--space-2); }
.join-modes { display:grid; gap:var(--space-2); }
.join-modes label { display:flex; gap:var(--space-2); align-items:center; }
</style>
