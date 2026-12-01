<script setup lang="ts">
import { computed } from 'vue'
import type { ActivitySourceStatus } from '@shared/activity'
import { t } from '@/strings'

const { sources, selected, busy } = defineProps<{
  sources: ActivitySourceStatus[]
  selected: string[]
  busy: boolean
}>()
const emit = defineEmits<{ select: [ids: string[], enabled: boolean] }>()
const labels = t.activity
const available = (source: ActivitySourceStatus): boolean => source.installed || source.readable
const selectableIds = computed(() => sources.filter(available).map(source => source.id))
const selectedIds = computed(() => sources.filter(source => selected.includes(source.id)).map(source => source.id))
const allSelected = computed(() => selectedIds.value.length > 0 && selectableIds.value.every(id => selected.includes(id)))

function sourceStatus(source: ActivitySourceStatus): string {
  if (source.error) return source.error
  if (source.readable) return source.installed ? labels.readable : labels.historyReadable
  return source.installed ? labels.awaitingSession : labels.unavailable
}

function displayedTime(value: string): string {
  return new Date(value).toLocaleString('zh-CN', { hour12: false })
}
</script>

<template>
  <div class="activity-sources">
    <p v-if="!sources.length" class="small muted">{{ labels.noSources }}</p>
    <template v-else>
      <div class="settings-actions activity-source-actions">
        <button type="button" class="ghost" :disabled="busy || !allSelected && !selectableIds.length"
          :data-testid="allSelected ? 'activity-clear-all' : 'activity-select-all'"
          @click="emit('select', allSelected ? selectedIds : selectableIds, !allSelected)">{{ allSelected ? labels.clearAll : labels.selectAll }}</button>
      </div>
      <label v-for="source in sources" :key="source.id" class="activity-cli-row">
        <span class="activity-cli-copy" :title="source.directory">
          <strong>{{ source.cli }}</strong>
          <span class="small muted">{{ sourceStatus(source) }}<template v-if="source.lastCollectedAt"> · {{ labels.sourceTime(displayedTime(source.lastCollectedAt)) }}</template></span>
        </span>
        <input type="checkbox" :checked="selected.includes(source.id)" :disabled="busy || !available(source) && !selected.includes(source.id)"
          :aria-label="source.cli + ' · ' + source.environment" :data-testid="'activity-cli-' + source.id"
          @change="emit('select', [source.id], ($event.target as HTMLInputElement).checked)" />
      </label>
    </template>
  </div>
</template>

<style scoped>
.activity-source-actions { justify-content:flex-end; margin-bottom:var(--space-2); }
.activity-cli-row { display:grid; grid-template-columns:minmax(0,1fr) auto; align-items:center; gap:var(--space-3); padding-block:var(--space-3); }
.activity-cli-row + .activity-cli-row { border-top:1px solid var(--border); }
.activity-cli-copy { display:grid; gap:var(--space-1); min-width:0; overflow-wrap:anywhere; }
</style>
