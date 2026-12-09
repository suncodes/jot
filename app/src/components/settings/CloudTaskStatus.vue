<script setup lang="ts">
import { computed } from 'vue'
import { cloudTaskRunning, type CloudTask } from '@shared/cloud'
import { t } from '@/strings'
import { formatFileSize } from '@/utils/fileSize'

const { task } = defineProps<{ task: CloudTask }>()
const emit = defineEmits<{ cancel: [] }>()
const labels = t.cloud
const running = computed(() => cloudTaskRunning(task))
const transfersBytes = computed(() => !!task.totalBytes && ['uploading', 'downloading'].includes(task.phase))
</script>

<template>
  <div class="cloud-task" role="status" aria-live="polite" data-testid="cloud-task" :data-phase="task.phase">
    <span><strong>{{ labels.phases[task.phase] }}</strong><template v-if="task.message"> · {{ task.message }}</template></span>
    <span v-if="running && task.totalFiles">{{ labels.progress(task.completedFiles, task.totalFiles) }}</span>
    <span v-if="task.totalBytes" data-testid="cloud-transfer-bytes">{{ labels.bytesProgress(formatFileSize(task.transferredBytes), formatFileSize(task.totalBytes)) }}</span>
    <progress v-if="running && task.totalFiles" :value="transfersBytes ? task.transferredBytes : task.completedFiles"
      :max="transfersBytes ? task.totalBytes : task.totalFiles" :aria-label="labels.transferProgress" data-testid="cloud-progress" />
    <code v-if="task.restoredPath" class="selectable" data-testid="cloud-restored-path">{{ task.restoredPath }}</code>
    <button v-if="running" class="ghost small" type="button" data-testid="cloud-cancel" @click="emit('cancel')">{{ labels.cancel }}</button>
  </div>
</template>

<style scoped>
.cloud-task { display:flex; flex-wrap:wrap; align-items:center; gap:var(--space-2) var(--space-3); color:var(--text-muted); font-size:var(--font-size-small); overflow-wrap:anywhere; }
.cloud-task[data-phase='failed'] { color:var(--danger); }
.cloud-task progress, .cloud-task code { flex-basis:100%; }
</style>
