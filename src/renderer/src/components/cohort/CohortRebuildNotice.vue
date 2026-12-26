<template>
  <div v-if="stale" class="cohort-rebuild-notice" role="status" aria-live="polite">
    <v-icon :icon="mdiDatabaseSync" size="14" class="cohort-rebuild-notice__icon" />
    <span class="cohort-rebuild-notice__text">
      <template v-if="phaseLabel !== null">
        {{ phaseLabel }} ({{ phaseIndex }}/{{ phaseTotal }}) — {{ elapsedSec }}s elapsed<span
          v-if="etaLabel !== null"
        >
          ({{ etaLabel }})</span
        >
      </template>
      <template v-else>
        Rebuilding cohort index — {{ elapsedSec }}s elapsed<span v-if="etaLabel !== null">
          ({{ etaLabel }})</span
        >
      </template>
    </span>
  </div>
</template>

<script setup lang="ts">
/**
 * Says that the cohort summary table is being rebuilt, and for how long: the
 * cohort view has no meaningful data until it is done.
 *
 * A plain styled div (not v-alert/v-banner) avoids Vuetify min-heights. The
 * whole notice shimmers, so the motion is where the user is looking.
 * The rebuild worker reports no progress of its own (one 'complete' event, see
 * src/main/workers/rebuild-summary-worker.ts), so the seconds come from a local
 * timer and the estimate from the duration of the last rebuild.
 */
import { onUnmounted, ref, watch } from 'vue'
import { mdiDatabaseSync } from '@mdi/js'

const props = defineProps<{
  stale: boolean
  phaseLabel: string | null
  phaseIndex: number | null
  phaseTotal: number | null
}>()

const DURATION_STORAGE_KEY = 'varlens.cohort.lastRebuildDurationSec'
const elapsedSec = ref(0)
const etaLabel = ref<string | null>(null)
let startMs: number | null = null
let timerId: ReturnType<typeof setInterval> | null = null

function readCachedEtaLabel(): string | null {
  try {
    const cached = localStorage.getItem(DURATION_STORAGE_KEY)
    if (cached === null) return null
    const sec = Number(cached)
    if (!Number.isFinite(sec) || sec <= 0) return null
    return `~${Math.round(sec)}s last time`
  } catch {
    // localStorage can throw in sandboxed contexts; silently skip the ETA.
    return null
  }
}

function startTimer(): void {
  startMs = Date.now()
  elapsedSec.value = 0
  etaLabel.value = readCachedEtaLabel()
  if (timerId !== null) clearInterval(timerId)
  timerId = setInterval(() => {
    if (startMs !== null) {
      elapsedSec.value = Math.floor((Date.now() - startMs) / 1000)
    }
  }, 500)
}

function stopTimer(success: boolean): void {
  if (timerId !== null) {
    clearInterval(timerId)
    timerId = null
  }
  // Persist the observed duration on successful rebuilds so the next
  // rebuild can show a better estimate. Skip on error/cancel.
  if (success && startMs !== null) {
    const durationSec = Math.max(1, Math.round((Date.now() - startMs) / 1000))
    try {
      localStorage.setItem(DURATION_STORAGE_KEY, String(durationSec))
    } catch {
      // Ignore localStorage failures — ETA is a nice-to-have, not required.
    }
  }
  startMs = null
  elapsedSec.value = 0
  etaLabel.value = null
}

watch(
  () => props.stale,
  (stale, wasStale) => {
    if (stale) startTimer()
    else if (wasStale === true) stopTimer(true)
  },
  { immediate: true }
)

// Torn down mid-rebuild: the duration is not known, so it is not kept.
onUnmounted(() => stopTimer(false))
</script>

<style scoped>
/* Total height ~26 px.
   Motion: a linear-gradient shimmer sweeps left-to-right behind the text
   so the whole notice visibly pulses. Uses `background-size: 200% 100%`
   + animated `background-position` — the classic Material M3 skeleton
   pattern. We keep the underlying fill tinted with the info theme color
   so the tonal identity carries over from v-alert conventions. */
@keyframes cohort-rebuild-shimmer {
  from {
    background-position: 200% 0;
  }
  to {
    background-position: -200% 0;
  }
}

.cohort-rebuild-notice {
  display: flex;
  align-items: center;
  gap: 8px;
  padding: 4px 10px;
  margin-bottom: 8px;
  color: rgb(var(--v-theme-info));
  border: 1px solid color-mix(in srgb, rgb(var(--v-theme-info)) 25%, transparent);
  border-radius: 4px;
  font-size: 0.75rem;
  line-height: 1.4;
  /* Base tint + shimmer highlight band. The middle stop at 0.18 alpha is
     brighter than the 0.06 edges so the user sees a sweeping highlight. */
  background-image: linear-gradient(
    90deg,
    rgba(var(--v-theme-info), 0.06) 0%,
    rgba(var(--v-theme-info), 0.18) 50%,
    rgba(var(--v-theme-info), 0.06) 100%
  );
  background-size: 200% 100%;
  background-repeat: no-repeat;
  animation: cohort-rebuild-shimmer 1.6s linear infinite;
}

/* Accessibility: honor prefers-reduced-motion by swapping the shimmer for
   a static tinted background. The elapsed-time counter still updates every
   500 ms so the user retains a sense of progress without motion. */
@media (prefers-reduced-motion: reduce) {
  .cohort-rebuild-notice {
    animation: none;
    background-image: none;
    background-color: rgba(var(--v-theme-info), 0.1);
  }
}

.cohort-rebuild-notice__text {
  flex: 1 1 auto;
}

.cohort-rebuild-notice__icon {
  flex-shrink: 0;
}
</style>
