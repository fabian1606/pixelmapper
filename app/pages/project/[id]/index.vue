<script setup lang="ts">
/**
 * Project page: the `project` layout loads the project (route param `id`),
 * the editor itself is `ProjectEditor` (shared with the dev-only preview
 * `pages/dev/effect-editor.vue`).
 */
import ProjectEditor from '~/components/engine/ProjectEditor.vue';

definePageMeta({ layout: 'project' });
</script>

<template>
  <ProjectEditor />
</template>
