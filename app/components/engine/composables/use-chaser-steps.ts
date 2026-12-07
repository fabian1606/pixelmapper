import { computed } from 'vue';
import type { Fixture } from '~/utils/engine/core/fixture';
import type { EffectEngine } from '~/utils/engine/engine';
import type { ChannelChaserConfig, ChannelType, SpeedConfig } from '~/utils/engine/types';
import { extractTabChannelFilter, syncCategoryBeforeEdit } from '~/utils/engine/composables/use-category-sync';
import type { useChaserHistory } from './use-chaser-history';
import { chaserStepLengths } from '~/utils/effects/timing';
import { splitSingleStep } from '~/utils/effects/step-edits';
import { groupsInput, singleStepSpan } from '~/utils/effects/timeline-layout';
import { useActiveEffect } from '~/composables/effects/use-active-effect';
import { useEngineStore } from '~/stores/engine-store';
import type { Playback } from '~/utils/effects/types';

export function useChaserSteps(
  props: { fixtures: Fixture[]; activeTab: string },
  effectEngine: EffectEngine | undefined,
  historyTools: ReturnType<typeof useChaserHistory>,
  emit: (event: 'change') => void
) {
  const { captureChannels, commitChannels } = historyTools;
  const tabChannelFilter = extractTabChannelFilter(props);
  const active = useActiveEffect();
  const engineStore = useEngineStore();

  const activeChaserConfig = computed<ChannelChaserConfig>(() => {
    // Chaser configs are plain objects: re-read on every channel value change.
    void engineStore.channelValuesTick;
    let maxSteps = 1;
    let maxActiveStep = 0;
    let isPlaying = true;
    let stepDuration: SpeedConfig = { mode: 'beat', timeMs: 1000, beatValue: 1, beatOffset: 0 };
    let fadeDuration: SpeedConfig = { mode: 'beat', timeMs: 0, beatValue: 1, beatOffset: 0 };
    let stepLengths: number[] | undefined;
    let playback: Playback = 'loop';
    let found = false;

    for (const f of props.fixtures) {
      for (const c of f.channels) {
        if (tabChannelFilter(c.type, c.role)) {
          if (!found) {
            isPlaying = c.chaserConfig.isPlaying;
            stepDuration = c.chaserConfig.stepDuration;
            fadeDuration = c.chaserConfig.fadeDuration;
            stepLengths = c.chaserConfig.stepLengths;
            playback = c.chaserConfig.playback ?? 'loop';
            found = true;
          }
          if (c.chaserConfig.stepsCount > maxSteps) maxSteps = c.chaserConfig.stepsCount;
          if (c.chaserConfig.activeEditStep > maxActiveStep) maxActiveStep = c.chaserConfig.activeEditStep;
        }
      }
    }

    return {
      stepValues: [],
      stepsCount: maxSteps,
      activeEditStep: Math.min(maxActiveStep, maxSteps - 1),
      isPlaying,
      stepDuration,
      fadeDuration,
      stepLengths,
      playback,
    };
  });

  function setActiveStep(index: number) {
    const snaps = captureChannels();
    syncCategoryBeforeEdit(props.fixtures, tabChannelFilter as any, effectEngine, 'steps');
    const target = activeChaserConfig.value;

    for (const f of props.fixtures) {
      for (const c of f.channels) {
        if (tabChannelFilter(c.type, c.role)) {
          c.chaserConfig.stepsCount = target.stepsCount;
          c.chaserConfig.activeEditStep = index;
          while (c.chaserConfig.stepValues.length < target.stepsCount) {
            c.chaserConfig.stepValues.push(c.chaserConfig.stepValues[c.chaserConfig.stepValues.length - 1] ?? 0);
          }
        }
      }
    }
    emit('change');
    commitChannels(snaps, `Set Step ${index + 1}`);
  }

  function addStep() {
    const snaps = captureChannels();
    syncCategoryBeforeEdit(props.fixtures, tabChannelFilter as any, effectEngine, 'steps');
    const target = activeChaserConfig.value;
    const newIndex = target.stepsCount;

    // A single step spans the whole timeline: the first new step shares that
    // length with it (same rule as the timeline's "+").
    if (target.stepsCount <= 1) {
      const full = singleStepSpan(groupsInput(active.groups.value), target, effectEngine?.globalBpm.value ?? 120);
      for (const fixture of props.fixtures) {
        for (const channel of fixture.channels) {
          if (tabChannelFilter(channel.type, channel.role)) Object.assign(channel.chaserConfig, splitSingleStep(channel.chaserConfig, full));
        }
      }
      emit('change');
      commitChannels(snaps, 'Add Step');
      return;
    }

    for (const fixture of props.fixtures) {
      for (const channel of fixture.channels) {
        if (tabChannelFilter(channel.type, channel.role)) {
          channel.chaserConfig.isPlaying = true;
          channel.chaserConfig.stepsCount = newIndex + 1;
          channel.chaserConfig.activeEditStep = newIndex;
          while (channel.chaserConfig.stepValues.length < newIndex) {
            channel.chaserConfig.stepValues.push(channel.chaserConfig.stepValues[channel.chaserConfig.stepValues.length - 1] ?? 0);
          }
          channel.chaserConfig.stepValues[newIndex] = channel.chaserConfig.stepValues[target.activeEditStep] ?? channel.chaserConfig.stepValues[channel.chaserConfig.stepValues.length - 1] ?? 0;
          // Own step lengths (D6): the new step gets the default step length.
          if (channel.chaserConfig.stepLengths) {
            const lengths = chaserStepLengths({ ...channel.chaserConfig, stepsCount: newIndex });
            channel.chaserConfig.stepLengths = [...lengths, channel.chaserConfig.stepDuration.mode === 'time' ? channel.chaserConfig.stepDuration.timeMs : channel.chaserConfig.stepDuration.beatValue];
          }
        }
      }
    }
    emit('change');
    commitChannels(snaps, 'Add Step');
  }

  /** Playback of the steps (D5) on every edited chaser. One undo step. */
  function setPlayback(playback: Playback) {
    const snaps = captureChannels();
    syncCategoryBeforeEdit(props.fixtures, tabChannelFilter as any, effectEngine, 'steps');
    for (const fixture of props.fixtures) {
      for (const channel of fixture.channels) {
        if (tabChannelFilter(channel.type, channel.role)) channel.chaserConfig.playback = playback;
      }
    }
    emit('change');
    commitChannels(snaps, 'Set Playback');
  }

  function updateTiming(key: 'stepDuration' | 'fadeDuration', value: SpeedConfig) {
    const snaps = captureChannels();
    syncCategoryBeforeEdit(props.fixtures, tabChannelFilter as any, effectEngine, 'steps');
    const target = activeChaserConfig.value;
    for (const fixture of props.fixtures) {
      for (const channel of fixture.channels) {
        if (tabChannelFilter(channel.type, channel.role)) {
          const prev = channel.chaserConfig[key];
          channel.chaserConfig[key] = value;
          // "Step length" is the length of every step (D6): changing the length
          // or unit drops own step lengths; an offset change keeps them.
          const lengthChanged = prev.mode !== value.mode || prev.beatValue !== value.beatValue || prev.timeMs !== value.timeMs;
          if (key === 'stepDuration' && lengthChanged) delete channel.chaserConfig.stepLengths;
        }
      }
    }
    emit('change');
    commitChannels(snaps, 'Update Timing');
  }

  function removeChaser() {
    const snaps = captureChannels();
    syncCategoryBeforeEdit(props.fixtures, tabChannelFilter as any, effectEngine, 'steps');
    const target = activeChaserConfig.value;
    for (const fixture of props.fixtures) {
      for (const channel of fixture.channels) {
        if (tabChannelFilter(channel.type, channel.role)) {
          // Collapse to single static step (the currently selected value)
          const keepValue = channel.chaserConfig.stepValues[target.activeEditStep] ?? channel.chaserConfig.stepValues[0] ?? 0;
          channel.chaserConfig.stepValues = [keepValue];
          channel.chaserConfig.stepsCount = 1;
          channel.chaserConfig.activeEditStep = 0;
          channel.chaserConfig.isPlaying = false;
        }
      }
    }
    emit('change');
    commitChannels(snaps, 'Remove Program');
  }

  return {
    activeChaserConfig,
    tabChannelFilter,
    setActiveStep,
    addStep,
    setPlayback,
    updateTiming,
    removeChaser
  };
}
