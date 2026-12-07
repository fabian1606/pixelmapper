import { computed, type Ref } from 'vue';
import type { Fixture } from '~/utils/engine/core/fixture';
import type { ChannelType } from '~/utils/engine/types';
import { CHANNEL_CATEGORIES, type ChannelCategoryKey } from '~/utils/engine/channel-categories';

export interface ChannelEntry {
  channelType: ChannelType;
  /** The exact OFL channel name (e.g. 'Gobo Wheel 1') — used to distinguish
   *  multiple channels that share the same ChannelType on a fixture. */
  oflChannelName: string;
  fixtures: Fixture[];
}

export interface ChannelSection {
  name: string;    // section label ("Combined", "MH-X25", etc.)
  showLabel: boolean;
  entries: ChannelEntry[];
}

export function useChannelSections(
  activeTab: Ref<ChannelCategoryKey | null>,
  selectedFixturesFn: () => Fixture[]
) {
  function tabChannelFilter(type: ChannelType, role?: string): boolean {
    if (!activeTab.value) return false;
    const cat = CHANNEL_CATEGORIES.find(c => c.id === activeTab.value);
    if (!cat) return false;
    if (cat.id === 'intensity' && role === 'DIMMER') return true;
    if (cat.id === 'color' && role === 'COLOR') return true;
    return cat.types.includes(type);
  }

  const channelSections = computed((): ChannelSection[] => {
    const fixtures = selectedFixturesFn();
    if (fixtures.length === 0) return [];

    const getFixtureType = (f: Fixture): string => {
      const ext = f as Fixture & { oflShortName?: string };
      return (ext.oflShortName ?? f.name.replace(/\s+\d+$/, '')).trim();
    };

    const allFixtureTypes = new Set(fixtures.map(getFixtureType));
    const showLabels = allFixtureTypes.size > 1;

    // 1. Collect all unique channels across all selected fixtures in this tab
    type ChannelKey = string;
    const allChannels = new Map<ChannelKey, { channelType: ChannelType; oflChannelName: string; fixtures: Fixture[]; minDmxIndex: number }>();

    for (const f of fixtures) {
      const usedKeysInFixture = new Set<string>();
      // Last dedup index handed out per base key in this fixture: the search
      // resumes there (keys are only added, so the first free index never
      // moves back) instead of rescanning `::dedup1…` for every repeat —
      // a 170-head strip repeats RED / GREEN / BLUE 170 times each.
      const lastDedup = new Map<string, number>();

      for (let i = 0; i < f.channels.length; i++) {
        const ch = f.channels[i];
        if (!ch) continue;
        if (!tabChannelFilter(ch.type, ch.role)) continue;

        const rawName = ch.oflChannelName ?? ch.type;
        const normalizedName = rawName.toLowerCase().trim();

        const caps = ch.oflCapabilities ?? [];
        let capSig = '';
        if (caps.length > 1) {
          capSig = caps.map(c => `${c.type}:${c.dmxRange ? c.dmxRange[0] + '-' + c.dmxRange[1] : ''}`).join('|');
        }

        const baseKey = `${ch.type}::${normalizedName}::${capSig}`;

        // Index 0 = the base key itself, n = `${baseKey}::dedup${n}`.
        let dedup = lastDedup.get(baseKey) ?? 0;
        let finalKey = dedup === 0 ? baseKey : `${baseKey}::dedup${dedup}`;
        while (usedKeysInFixture.has(finalKey)) {
          finalKey = `${baseKey}::dedup${++dedup}`;
        }
        lastDedup.set(baseKey, dedup);
        usedKeysInFixture.add(finalKey);

        if (!allChannels.has(finalKey)) {
          allChannels.set(finalKey, { channelType: ch.type, oflChannelName: rawName, fixtures: [], minDmxIndex: i });
        } else {
          const entry = allChannels.get(finalKey)!;
          entry.minDmxIndex = Math.min(entry.minDmxIndex, i);
        }
        allChannels.get(finalKey)!.fixtures.push(f);
      }
    }

    // Sort channels by their original DMX order to preserve matrix pixel groupings etc.
    const orderedChannels = [...allChannels.values()].sort((a, b) => {
      if (a.minDmxIndex !== b.minDmxIndex) return a.minDmxIndex - b.minDmxIndex;
      return a.oflChannelName.localeCompare(b.oflChannelName);
    });

    // 2. Bucket channels into Combined vs. Specific Models
    const combinedEntries: ChannelEntry[] = [];
    const modelEntries = new Map<string, ChannelEntry[]>();

    for (const item of orderedChannels) {
      // A channel is "Combined" if every selected fixture type has at least one fixture with this channel
      const itemFixtureTypes = new Set(item.fixtures.map(getFixtureType));

      if (itemFixtureTypes.size === allFixtureTypes.size) {
        combinedEntries.push({
          channelType: item.channelType,
          oflChannelName: item.oflChannelName,
          fixtures: item.fixtures
        });
      } else {
        // Otherwise, add it to the section for each fixture model that has it
        for (const modelName of itemFixtureTypes) {
          if (!modelEntries.has(modelName)) modelEntries.set(modelName, []);

          // Only include the fixtures of *this* model
          const fixturesOfModel = item.fixtures.filter(f => getFixtureType(f) === modelName);

          modelEntries.get(modelName)!.push({
            channelType: item.channelType,
            oflChannelName: item.oflChannelName,
            fixtures: fixturesOfModel
          });
        }
      }
    }

    // 3. Assemble final sections
    const sections: ChannelSection[] = [];

    if (combinedEntries.length > 0) {
      sections.push({
        name: showLabels ? 'Combined' : '',
        showLabel: showLabels,
        entries: combinedEntries
      });
    }

    // Add model-specific sections (sorted alphabetically by model name)
    const sortedModels = [...modelEntries.keys()].sort((a, b) => a.localeCompare(b));
    for (const modelName of sortedModels) {
      sections.push({
        name: modelName,
        showLabel: true, // Always show labels for specific models if we reached this code
        entries: modelEntries.get(modelName)!
      });
    }

    return sections;
  });

  return { tabChannelFilter, channelSections };
}
