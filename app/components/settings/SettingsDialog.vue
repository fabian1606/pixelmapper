<script setup lang="ts">
/**
 * App settings dialog, mounted once in `app.vue` and opened from the header
 * button, ⌘, and the desktop menu (Settings…, MCP → MCP Server Setup…).
 * Device-level preferences that are not part of a project. A small section
 * sidebar on the left picks the section shown on the right; add a section by
 * extending `SettingsSection` and `SECTIONS`.
 */
import { ref, watch, type Component } from 'vue';
import ExternalAgentsSection from '~/components/settings/ExternalAgentsSection.vue';
import ShortcutsSection from '~/components/settings/ShortcutsSection.vue';
import { settingsSection, type SettingsSection } from '~/composables/use-settings-dialog';
import { Dialog, DialogContent, DialogDescription, DialogHeader, DialogTitle } from '@/components/ui/dialog';
import { Bot, Keyboard } from 'lucide-vue-next';

/** Sidebar entries, in display order. */
const SECTIONS: { id: SettingsSection; label: string; icon: Component; view: Component }[] = [
  { id: 'mcp', label: 'MCP Server', icon: Bot, view: ExternalAgentsSection },
  { id: 'shortcuts', label: 'Shortcuts', icon: Keyboard, view: ShortcutsSection },
];

const open = defineModel<boolean>('open', { default: false });

/** Visible section; follows the section the dialog was opened at. */
const active = ref<SettingsSection>('mcp');

watch(open, (isOpen) => {
  if (isOpen && settingsSection.value) active.value = settingsSection.value;
});
</script>

<template>
  <Dialog v-model:open="open">
    <!-- Fixed height (nearly full viewport) so switching sections does not resize it. -->
    <DialogContent class="flex h-[calc(100dvh-4rem)] flex-col sm:max-w-3xl">
      <DialogHeader>
        <DialogTitle>Settings</DialogTitle>
        <DialogDescription>Preferences for this device.</DialogDescription>
      </DialogHeader>
      <div class="flex min-h-0 flex-1 flex-col gap-4 sm:flex-row">
        <!-- Section sidebar -->
        <nav class="flex shrink-0 gap-0.5 sm:w-40 sm:flex-col">
          <button
            v-for="section in SECTIONS"
            :key="section.id"
            type="button"
            class="flex items-center gap-2 rounded-sm px-2 py-1.5 text-left text-sm transition-colors"
            :class="active === section.id
              ? 'bg-accent text-accent-foreground'
              : 'text-muted-foreground hover:bg-accent/50 hover:text-foreground'"
            :aria-current="active === section.id ? 'page' : undefined"
            @click="active = section.id"
          >
            <component :is="section.icon" class="size-4 shrink-0" />
            {{ section.label }}
          </button>
        </nav>
        <!-- Active section -->
        <div class="min-h-0 min-w-0 flex-1 overflow-y-auto pr-1 sm:border-l sm:border-border sm:pl-4">
          <template v-for="section in SECTIONS" :key="section.id">
            <component :is="section.view" v-if="active === section.id" />
          </template>
        </div>
      </div>
    </DialogContent>
  </Dialog>
</template>
