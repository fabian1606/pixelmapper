<script setup lang="ts">
/**
 * ENVELOPE group of a motion segment: the Pass row (Through · Fill ·
 * Clear; travel, expand and rotate only) above what applies to it.
 * Through and the kinds without a pass show the full envelope editor
 * (preset, repeat, curve); Fill / Clear show only the edge softness (the
 * envelope's attack share) — hold, release, gap and repeat do not apply.
 * Emits envelope / segment changes; the parent turns them into undo steps.
 */
import { computed } from 'vue';
import Replaceable from '~/components/extension-host/Replaceable.vue';
import { edgeOf, hasPass, MAX_EDGE, passOf, withEdge } from '~/utils/effects/motion-features';
import type { Envelope, MotionPass, MotionSegment } from '~/utils/effects/types';
import EnvelopeEditor from './EnvelopeEditor.vue';
import PanelGroup from './PanelGroup.vue';
import PanelSelectRow from './PanelSelectRow.vue';
import { PANEL_FADER_FILL } from './element-kinds';

const props = defineProps<{
  segment: MotionSegment;
}>();

const emit = defineEmits<{
  /** Envelope drag preview / commit / cancel (curve handles). */
  preview: [Envelope];
  commit: [];
  cancel: [];
  /** Discrete envelope change (preset, repeat): one undo step. */
  update: [Envelope];
  /** Pass change: one undo step. */
  'set-pass': [MotionPass];
  /** Edge fader value as an envelope (preview while scrubbing, else one undo step). */
  edge: [Envelope];
  'edge-start': [];
  'edge-end': [];
  'dropdown-open-change': [boolean];
}>();

/** Pass options in panel order. */
const PASS_OPTIONS: { value: MotionPass; label: string; description: string }[] = [
  { value: 'through', label: 'Through', description: 'The front passes; samples are dark again behind it' },
  { value: 'fill', label: 'Fill', description: 'Samples stay lit once the front reached them' },
  { value: 'clear', label: 'Clear', description: 'All lit at the start; the front switches samples off' },
];

/** Whether the kind has a pass. */
const showPass = computed(() => hasPass(props.segment.kind));
/** Effective pass. */
const pass = computed(() => passOf(props.segment));
/** Fill / Clear: only the edge applies. */
const fills = computed(() => pass.value !== 'through');
</script>

<template>
  <PanelGroup title="Envelope">
    <PanelSelectRow
      v-if="showPass"
      label="Pass"
      :model-value="pass"
      :options="PASS_OPTIONS"
      @update="v => emit('set-pass', v as MotionPass)"
      @dropdown-open-change="v => emit('dropdown-open-change', v)"
    />
    <Replaceable
      v-if="fills"
      name="pm.fader"
      data-edge
      :color="PANEL_FADER_FILL"
      label="Edge"
      :min="0"
      :max="MAX_EDGE"
      :value-text="`${Math.round(edgeOf(segment.envelope) * 100)}%`"
      :model-value="edgeOf(segment.envelope)"
      @scrub-start="emit('edge-start')"
      @update:model-value="(v: number) => emit('edge', withEdge(segment.envelope, v))"
      @scrub-end="emit('edge-end')"
    />
    <EnvelopeEditor
      v-else
      :model-value="segment.envelope"
      @preview="e => emit('preview', e)"
      @commit="emit('commit')"
      @cancel="emit('cancel')"
      @update="e => emit('update', e)"
      @dropdown-open-change="v => emit('dropdown-open-change', v)"
    />
  </PanelGroup>
</template>
