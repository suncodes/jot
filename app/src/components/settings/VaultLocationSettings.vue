<script setup lang="ts">
import { computed, ref } from 'vue'
import { call } from '@/api'
import AppDialog from '@/components/AppDialog.vue'
import { t } from '@/strings'
import { prepareContentAction } from '@/utils/pendingEdits'
import type { VaultLocation, VaultLocationChange } from '@shared/types'

const { path } = defineProps<{ path: string }>()
const labels = t.settings.location
const open = ref(false)
const busy = ref(false)
const choosing = ref(false)
const error = ref('')
const target = ref<VaultLocation | null>(null)
const mode = ref<VaultLocationChange['mode']>('switch')
const action = computed(() => mode.value === 'migrate' ? labels.migrate : target.value?.kind === 'empty' ? labels.create : labels.switch)

function show(): void {
  target.value = null
  mode.value = 'switch'
  error.value = ''
  open.value = true
}

async function choose(): Promise<void> {
  choosing.value = true
  error.value = ''
  try {
    const result = await call('vault:pickLocation')
    if (result) {
      target.value = result
      if (result.kind === 'existing') mode.value = 'switch'
    }
  } catch (problem) {
    error.value = (problem as Error).message
  } finally {
    choosing.value = false
  }
}

async function apply(): Promise<void> {
  if (!target.value || busy.value || choosing.value) return
  const input: VaultLocationChange = { ...target.value, source: path, mode: mode.value }
  busy.value = true
  error.value = ''
  try {
    await prepareContentAction()
    await call('vault:changeLocation', input)
    window.location.reload()
  } catch (problem) {
    error.value = (problem as Error).message
    busy.value = false
  }
}
</script>

<template>
  <div class="settings-row">
    <span>{{ t.settings.vaultPath }}</span>
    <div class="vault-path">
      <code class="selectable" data-testid="settings-vault-path">{{ path }}</code>
      <button type="button" class="ghost" data-testid="settings-vault-location" @click="show">{{ labels.change }}</button>
    </div>
  </div>
  <AppDialog v-if="open" :title="labels.change" :busy="busy || choosing" scroll-body @close="open = false">
    <div class="location-body">
      <div class="location-target">
        <span class="dialog-field">{{ labels.target }}</span>
        <code v-if="target" class="selectable" data-testid="vault-location-target">{{ target.path }}</code>
        <button type="button" :disabled="busy || choosing" data-testid="vault-location-pick" @click="choose">{{ labels.choose }}</button>
      </div>
      <fieldset v-if="target" :disabled="busy || choosing" class="location-modes">
        <legend class="dialog-field">{{ labels.mode }}</legend>
        <label class="location-mode">
          <input v-model="mode" type="radio" name="vault-location-mode" value="switch" data-testid="vault-location-switch" />
          <span><strong>{{ labels.switch }}</strong><small class="muted">{{ target.kind === 'empty' ? labels.switchEmptyHint : labels.switchHint }}</small></span>
        </label>
        <label class="location-mode">
          <input v-model="mode" type="radio" name="vault-location-mode" value="migrate" :disabled="target.kind !== 'empty'" data-testid="vault-location-migrate" />
          <span><strong>{{ labels.migrate }}</strong><small class="muted">{{ target.kind === 'empty' ? labels.migrateHint : labels.emptyRequired }}</small></span>
        </label>
      </fieldset>
      <p v-if="busy" class="small muted" role="status">{{ mode === 'migrate' ? labels.migrating : labels.switching }}</p>
      <p v-if="error" class="dialog-error" role="alert">{{ error }}</p>
    </div>
    <template #footer>
      <div class="dialog-actions">
        <button type="button" :disabled="busy || choosing" @click="open = false">{{ t.common.cancel }}</button>
        <button type="button" class="primary" :disabled="!target || busy || choosing" data-testid="vault-location-apply" @click="apply">{{ action }}</button>
      </div>
    </template>
  </AppDialog>
</template>

<style scoped>
.vault-path { display:flex; align-items:center; flex-wrap:wrap; gap:var(--space-2); min-width:0; }
.vault-path code, .location-target code { min-width:0; overflow-wrap:anywhere; }
.location-body, .location-target { display:grid; gap:var(--space-3); }
.location-target button { justify-self:start; }
.location-modes { min-width:0; margin:0; padding:var(--space-2) 0 0; border:0; }
.location-modes .location-mode { display:grid; grid-template-columns:auto minmax(0,1fr); align-items:start; gap:var(--space-2); padding:var(--space-2); border-radius:var(--radius-m); cursor:pointer; }
.location-mode:hover { background:var(--bg-hover); }
.location-mode:has(:checked) { background:var(--accent-soft); }
.location-mode:has(:disabled) { cursor:default; }
.location-mode input { margin-top:var(--space-1); accent-color:var(--accent); }
.location-mode strong { font-weight:600; }
.location-mode small { display:block; }
</style>
