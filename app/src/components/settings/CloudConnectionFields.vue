<script setup lang="ts">
import type { CloudConnection } from '@shared/cloud'
import { t } from '@/strings'

const model = defineModel<CloudConnection & { accessKeyId: string; secretAccessKey: string }>({ required: true })
const { namespace = 'cloud', savedKeys = false, credentialsOnly = false } = defineProps<{
  namespace?: string; savedKeys?: boolean; credentialsOnly?: boolean
}>()
const labels = t.cloud
const locations = [
  { key: 'endpoint', id: 'endpoint', title: labels.endpoint, type: 'url', required: false, placeholder: labels.endpointHint },
  { key: 'bucket', id: 'bucket', title: labels.bucket, type: 'text', required: true, placeholder: '' },
  { key: 'region', id: 'region', title: labels.region, type: 'text', required: true, placeholder: '' },
  { key: 'prefix', id: 'prefix', title: labels.prefix, type: 'text', required: false, placeholder: 'jot-backups' },
] as const
const credentials = [
  { key: 'accessKeyId', id: 'access-key', title: labels.accessKeyId },
  { key: 'secretAccessKey', id: 'secret-key', title: labels.secretAccessKey },
] as const
</script>

<template>
  <div class="connection-fields">
    <template v-if="!credentialsOnly">
      <label v-for="field in locations" :key="field.key">
        <span>{{ field.title }}</span>
        <input :type="field.type" :value="model[field.key]" :required="field.required" :placeholder="field.placeholder"
          :data-testid="namespace + '-' + field.id" @input="model = { ...model, [field.key]: ($event.target as HTMLInputElement).value }" />
      </label>
      <label class="path-style">
        <input type="checkbox" :checked="model.forcePathStyle" :data-testid="namespace + '-path-style'"
          @change="model = { ...model, forcePathStyle: ($event.target as HTMLInputElement).checked }" />
        <span>{{ labels.forcePathStyle }}</span>
      </label>
    </template>
    <label v-for="field in credentials" :key="field.key">
      <span>{{ field.title }}</span>
      <input type="password" autocomplete="new-password" :placeholder="savedKeys ? labels.credentialsSaved : labels.credentialsRequired"
        :value="model[field.key]" :data-testid="namespace + '-' + field.id"
        @input="model = { ...model, [field.key]: ($event.target as HTMLInputElement).value }" />
    </label>
  </div>
</template>

<style scoped>
.connection-fields { display:grid; grid-template-columns:repeat(auto-fit, minmax(min(100%, 210px), 1fr)); gap:var(--space-3); }
.connection-fields label { display:grid; gap:var(--space-1); min-width:0; }
.connection-fields input:not([type='checkbox']) { width:100%; }
.connection-fields label > span { color:var(--text-muted); font-size:var(--font-size-small); }
.connection-fields .path-style { display:flex; align-items:center; align-self:center; grid-column:1 / -1; gap:var(--space-2); }
</style>
