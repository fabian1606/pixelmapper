<script setup lang="ts">
/**
 * Empty layer (approved UX E-B): an icon, one sentence naming the gesture,
 * one outline button that starts it ("Draw Arrow", "Add Noise").
 */
import type { Component } from 'vue';
import { Button } from '@/components/ui/button';

defineProps<{
  icon: Component;
  text: string;
  actionLabel: string;
}>();

const emit = defineEmits<{ action: [] }>();
</script>

<template>
  <div class="flex flex-col items-center gap-3 px-4 py-8 text-center" data-empty-layer>
    <div class="h-10 w-10 rounded-full bg-muted flex items-center justify-center text-muted-foreground">
      <component :is="icon" class="h-5 w-5" />
    </div>
    <p class="text-xs text-muted-foreground max-w-52 leading-relaxed">{{ text }}</p>
    <Button variant="outline" size="sm" class="h-7 text-xs gap-1.5" @click="emit('action')">
      <component :is="icon" class="h-3.5 w-3.5" />
      {{ actionLabel }}
    </Button>
  </div>
</template>
