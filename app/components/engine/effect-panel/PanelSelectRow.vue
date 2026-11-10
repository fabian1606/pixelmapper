<script setup lang="ts">
/**
 * One labelled dropdown row of the effect panel ("Easing", "Order",
 * "Anchor", "Rate"): a short label on the left, the select filling the rest.
 * Values are strings; the caller maps them back. Selecting the current value
 * again still emits `update` (Random → reshuffle).
 */
import { computed } from 'vue';
import type { Component } from 'vue';
import { Select, SelectContent, SelectItem, SelectTrigger } from '@/components/ui/select';

/** One option. */
export interface PanelSelectOption {
  value: string;
  label: string;
  icon?: Component;
  /** Optional explanation, shown as the option's tooltip. */
  description?: string;
}

const props = defineProps<{
  label: string;
  modelValue: string;
  options: PanelSelectOption[];
  /** Small unit after the value label ("beat", "Hz"). */
  unit?: string;
  /** Label shown when the value matches no option (e.g. a typed rate). */
  fallbackLabel?: string;
  /** Keeps the label for accessibility only (the select fills the row). */
  hideLabel?: boolean;
}>();

const emit = defineEmits<{
  update: [value: string];
  'dropdown-open-change': [boolean];
}>();

/** The option of the current value. */
const current = computed(() => props.options.find(o => o.value === props.modelValue) ?? null);
</script>

<template>
  <div class="flex items-center gap-2" :data-select-row="label">
    <span v-if="!hideLabel" class="w-16 shrink-0 text-[11px] text-muted-foreground">{{ label }}</span>
    <Select
      :model-value="modelValue"
      @update:model-value="v => emit('update', String(v))"
      @update:open="v => emit('dropdown-open-change', v)"
    >
      <SelectTrigger class="!h-8 flex-1 min-w-0 text-xs" :aria-label="label">
        <span class="flex items-center gap-1.5 min-w-0">
          <component :is="current.icon" v-if="current?.icon" class="h-3.5 w-3.5 shrink-0 text-muted-foreground" />
          <span class="truncate">{{ current?.label ?? fallbackLabel ?? modelValue }}</span>
          <span v-if="unit" class="text-[11px] text-muted-foreground">{{ unit }}</span>
        </span>
      </SelectTrigger>
      <SelectContent>
        <SelectItem v-for="o in options" :key="o.value" :value="o.value" :title="o.description" class="text-xs">
          <span class="flex items-center gap-1.5">
            <component :is="o.icon" v-if="o.icon" class="h-3.5 w-3.5 text-muted-foreground" />
            {{ o.label }}
          </span>
        </SelectItem>
      </SelectContent>
    </Select>
  </div>
</template>
