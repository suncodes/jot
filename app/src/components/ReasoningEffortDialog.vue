<script setup lang="ts">
import { computed, ref, useId } from 'vue'
import AppDialog from '@/components/AppDialog.vue'
import { t } from '@/strings'
import { isBuiltInReasoningEffort, REASONING_EFFORT_MAX_LENGTH, REASONING_EFFORT_PATTERN, type ReasoningEffort } from '@shared/reasoning'

const { current } = defineProps<{ current: ReasoningEffort }>()
const emit = defineEmits<{ select: [effort: ReasoningEffort]; close: [] }>()
const formId = useId(), hintId = useId()
const value = ref(isBuiltInReasoningEffort(current) ? '' : current)
const effort = computed(() => value.value.trim())
const valid = computed(() => effort.value.length <= REASONING_EFFORT_MAX_LENGTH && REASONING_EFFORT_PATTERN.test(effort.value))

function submit(): void {
  if (valid.value) emit('select', effort.value)
}
</script>

<template>
  <AppDialog :title="t.reasoning.customTitle" compact @close="emit('close')">
    <form :id="formId" @submit.prevent="submit">
      <label>
        <span class="dialog-field">{{ t.reasoning.customValue }}</span>
        <input v-model="value" class="dialog-input" type="text" :maxlength="REASONING_EFFORT_MAX_LENGTH" :aria-describedby="hintId" data-testid="reasoning-custom-value" autofocus data-select-on-open />
      </label>
      <p :id="hintId" class="small muted">{{ t.reasoning.customHint }}</p>
    </form>
    <template #footer>
      <button type="button" class="ghost" @click="emit('close')">{{ t.actions.cancel }}</button>
      <button :form="formId" type="submit" class="primary" :disabled="!valid" data-testid="reasoning-custom-confirm">{{ t.actions.confirm }}</button>
    </template>
  </AppDialog>
</template>
