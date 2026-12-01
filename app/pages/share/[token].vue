<script setup lang="ts">
import { ref, shallowRef, computed, onMounted } from 'vue';
import { useWindowedRows } from '~/composables/use-windowed-rows';
import { useColumnWidthRows } from '~/composables/use-column-width-rows';
import { indexColumnCandidates } from '~/utils/table/index-column-candidates';
import type { TextMeasurer } from '~/utils/table/text-width-candidates';
import { Search, Columns3 } from 'lucide-vue-next';
import { Input } from '~/components/ui/input';
import { Button } from '~/components/ui/button';
import {
  DropdownMenu,
  DropdownMenuTrigger,
  DropdownMenuContent,
  DropdownMenuLabel,
  DropdownMenuSeparator,
  DropdownMenuCheckboxItem,
} from '~/components/ui/dropdown-menu';

// Public, unauthenticated read-only patch table. Reached via QR share link.
definePageMeta({ layout: false });

interface PatchRow {
  id: string | number;
  name: string;
  manufacturer: string;
  fixtureType: string;
  universe: number;
  localAddress: number;
  channels: number;
}

type ColKey = 'index' | 'name' | 'manufacturer' | 'fixtureType' | 'universe' | 'localAddress' | 'channels';

interface ColumnDef {
  key: ColKey;
  label: string;
  align: 'left' | 'center' | 'right';
  mono?: boolean;
}

// Order = display order. Default-visible: Fixture, Mode, Universe, Address.
const COLUMNS: ColumnDef[] = [
  { key: 'index', label: '#', align: 'left', mono: true },
  { key: 'name', label: 'Fixture', align: 'left' },
  { key: 'manufacturer', label: 'Type', align: 'left' },
  { key: 'fixtureType', label: 'Mode', align: 'left' },
  { key: 'universe', label: 'Universe', align: 'center', mono: true },
  { key: 'localAddress', label: 'Address', align: 'center', mono: true },
  { key: 'channels', label: 'Channels', align: 'right', mono: true },
];

const DEFAULT_VISIBLE: ColKey[] = ['name', 'fixtureType', 'universe', 'localAddress'];

const route = useRoute();
const supabase = useSupabaseClient();

const loading = ref(true);
const notFound = ref(false);
const projectName = ref('');
// Read-only after load: shallow, so 100k+ rows are not wrapped in proxies.
const fixtures = shallowRef<PatchRow[]>([]);

const search = ref('');
const visible = ref<Record<ColKey, boolean>>(
  Object.fromEntries(COLUMNS.map((c) => [c.key, DEFAULT_VISIBLE.includes(c.key)])) as Record<ColKey, boolean>,
);

const shownColumns = computed(() => COLUMNS.filter((c) => visible.value[c.key]));

/** Lower-cased search text per row, built once per load (not per keystroke). */
const haystacks = computed(() =>
  fixtures.value.map((f) =>
    [f.name, f.manufacturer, f.fixtureType, `u${f.universe}`, String(f.localAddress)]
      .join(' ')
      .toLowerCase(),
  ),
);

const filteredFixtures = computed(() => {
  const q = search.value.trim().toLowerCase();
  if (!q) return fixtures.value;
  const hay = haystacks.value;
  return fixtures.value.filter((_, i) => hay[i]!.includes(q));
});

function cellValue(row: PatchRow, key: ColKey, idx: number): string | number {
  switch (key) {
    case 'index': return idx + 1;
    case 'manufacturer': return row.manufacturer || 'Generic';
    case 'fixtureType': return row.fixtureType || 'Standard';
    case 'channels': return `${row.channels}ch`;
    default: return row[key];
  }
}

function alignClass(align: ColumnDef['align']): string {
  return align === 'center' ? 'text-center' : align === 'right' ? 'text-right' : 'text-left';
}

/** Classes of a body cell (shared by data rows and width rows). */
function cellClass(col: ColumnDef): string[] {
  return [
    alignClass(col.align),
    col.mono ? 'font-mono' : '',
    col.key === 'name' ? 'font-medium' : '',
    (col.key === 'manufacturer' || col.key === 'fixtureType' || col.key === 'channels' || col.key === 'index') ? 'text-muted-foreground' : '',
  ];
}

// ── Windowing ──────────────────────────────────────────────────────────────
// Only rows in/near the window viewport are rendered; spacer rows keep the
// page height and row positions, hidden width rows keep the column widths
// of the full table (see use-windowed-rows.ts / use-column-width-rows.ts).

const bodyRef = ref<HTMLElement | null>(null);

/** Rendered fixture rows (auxiliary width/spacer rows are excluded). */
const renderedRows = () =>
  bodyRef.value ? Array.from(bodyRef.value.querySelectorAll<HTMLElement>(':scope > tr:not([data-table-aux])')) : [];

const windowed = useWindowedRows({
  count: () => filteredFixtures.value.length,
  scroller: () => (typeof window === 'undefined' ? null : window),
  body: () => bodyRef.value,
  rows: renderedRows,
});

/** Rows of the rendered window. */
const windowFixtures = computed(() =>
  filteredFixtures.value.slice(windowed.start.value, windowed.end.value),
);

/**
 * Feeds every text of a column to `add`, exactly as `cellValue` renders
 * it. Numeric columns pass each distinct value once; the index column
 * passes only the numbers that can be the widest.
 */
function collectColumnTexts(key: ColKey, add: (text: string) => void, measurer: TextMeasurer): void {
  const list = filteredFixtures.value;
  const n = list.length;
  switch (key) {
    case 'index':
      for (const text of indexColumnCandidates(n, (d) => measurer.estimate(String(d)))) add(text);
      return;
    case 'name':
      for (let i = 0; i < n; i++) add(String(list[i]!.name ?? ''));
      return;
    case 'manufacturer':
      for (let i = 0; i < n; i++) add(list[i]!.manufacturer || 'Generic');
      return;
    case 'fixtureType':
      for (let i = 0; i < n; i++) add(list[i]!.fixtureType || 'Standard');
      return;
    default: {
      const seen = new Set<unknown>();
      for (let i = 0; i < n; i++) {
        const v = list[i]![key];
        if (seen.has(v)) continue;
        seen.add(v);
        add(key === 'channels' ? `${v}ch` : String(v ?? ''));
      }
    }
  }
}

const widthRows = useColumnWidthRows<ColKey>({
  columns: () => shownColumns.value.map((c) => c.key),
  // The index column only changes with the row count.
  source: (key) => (key === 'index' ? filteredFixtures.value.length : filteredFixtures.value),
  collect: collectColumnTexts,
  body: () => bodyRef.value,
  active: () => filteredFixtures.value.length > 0,
});

/** Inline style collapsing a width-row cell to zero height (width kept). */
const WIDTH_CELL_STYLE = { paddingTop: '0', paddingBottom: '0', height: '0', lineHeight: '0' };

onMounted(async () => {
  const token = String(route.params.token ?? '');
  const { data, error } = await supabase.functions.invoke('load-shared-project', {
    body: { token },
  });
  if (error || !data) {
    notFound.value = true;
  } else {
    projectName.value = data.projectName ?? '';
    fixtures.value = data.fixtures ?? [];
  }
  loading.value = false;
});
</script>

<template>
  <div class="min-h-screen bg-background text-foreground">
    <div class="w-full px-3 sm:px-4 py-4">
      <header class="mb-3">
        <p class="text-[10px] font-bold text-muted-foreground uppercase tracking-widest">
          Address Patch
        </p>
        <h1 class="text-lg font-semibold">{{ projectName || 'Patch' }}</h1>
      </header>

      <div v-if="loading" class="text-sm text-muted-foreground py-12 text-center">
        Lade Patch-Tabelle…
      </div>

      <div v-else-if="notFound" class="text-sm text-muted-foreground py-12 text-center">
        Dieser Share-Link ist ungültig oder wurde deaktiviert.
      </div>

      <template v-else>
        <!-- Toolbar: filter + column visibility -->
        <div class="flex items-center gap-2 mb-3">
          <div class="relative flex-1 min-w-0">
            <Search class="absolute left-2.5 top-1/2 -translate-y-1/2 w-4 h-4 text-muted-foreground pointer-events-none" />
            <Input
              v-model="search"
              placeholder="Filter…"
              class="pl-8 h-9"
              type="search"
            />
          </div>
          <DropdownMenu>
            <DropdownMenuTrigger as-child>
              <Button variant="outline" size="sm" class="h-9 gap-1.5 shrink-0">
                <Columns3 class="w-4 h-4" />
                <span class="hidden sm:inline">Spalten</span>
              </Button>
            </DropdownMenuTrigger>
            <DropdownMenuContent align="end" class="w-44">
              <DropdownMenuLabel>Spalten</DropdownMenuLabel>
              <DropdownMenuSeparator />
              <DropdownMenuCheckboxItem
                v-for="col in COLUMNS"
                :key="col.key"
                :model-value="visible[col.key]"
                @update:model-value="visible[col.key] = $event"
                @select="(e: Event) => e.preventDefault()"
              >
                {{ col.label }}
              </DropdownMenuCheckboxItem>
            </DropdownMenuContent>
          </DropdownMenu>
        </div>

        <div v-if="filteredFixtures.length === 0" class="text-sm text-muted-foreground py-12 text-center">
          {{ fixtures.length === 0 ? 'Keine Fixtures gepatcht.' : 'Keine Treffer.' }}
        </div>

        <!-- Horizontally scrollable when too wide -->
        <div v-else class="overflow-x-auto rounded-lg border border-border/40">
          <table class="w-full text-xs">
            <thead class="bg-muted/40 text-muted-foreground">
              <tr>
                <th
                  v-for="col in shownColumns"
                  :key="col.key"
                  class="py-2 px-3 font-medium whitespace-nowrap"
                  :class="alignClass(col.align)"
                >
                  {{ col.label }}
                </th>
              </tr>
            </thead>
            <tbody ref="bodyRef">
              <!-- Spacer for the rows above the rendered window -->
              <tr v-if="windowed.start.value > 0" data-table-aux aria-hidden="true" class="border-t border-border/30">
                <td :colspan="shownColumns.length" class="p-0">
                  <div :style="{ height: `${windowed.topSpacer()}px` }" />
                </td>
              </tr>

              <tr
                v-for="(fixture, i) in windowFixtures"
                :key="fixture.id"
                class="border-t border-border/30"
              >
                <td
                  v-for="col in shownColumns"
                  :key="col.key"
                  class="py-2 px-3 whitespace-nowrap"
                  :class="[
                    alignClass(col.align),
                    col.mono ? 'font-mono' : '',
                    col.key === 'name' ? 'font-medium' : '',
                    (col.key === 'manufacturer' || col.key === 'fixtureType' || col.key === 'channels' || col.key === 'index') ? 'text-muted-foreground' : '',
                  ]"
                >
                  {{ cellValue(fixture, col.key, windowed.start.value + i) }}
                </td>
              </tr>

              <!-- Spacer for the rows below the rendered window -->
              <tr
                v-if="windowed.end.value < filteredFixtures.length"
                data-table-aux
                aria-hidden="true"
                class="border-t border-border/30"
              >
                <td :colspan="shownColumns.length" class="p-0">
                  <div :style="{ height: `${windowed.bottomSpacer()}px` }" />
                </td>
              </tr>

              <!-- Invisible zero-height rows holding each column's widest texts
                   (last: rows carry top borders, so nothing collapses into them) -->
              <tr
                v-for="(w, wi) in widthRows.rows.value"
                :key="`w${wi}`"
                data-table-aux
                aria-hidden="true"
                class="border-0"
                style="visibility: hidden"
              >
                <td
                  v-for="col in shownColumns"
                  :key="col.key"
                  :data-width-col="col.key"
                  class="py-2 px-3 whitespace-nowrap"
                  :class="cellClass(col)"
                  :style="WIDTH_CELL_STYLE"
                >
                  {{ w[col.key] }}
                </td>
              </tr>
            </tbody>
          </table>
        </div>
      </template>
    </div>
  </div>
</template>
