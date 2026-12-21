import { availableParallelism } from "node:os";
import {
  constants as perfHooksConstants,
  monitorEventLoopDelay,
  PerformanceObserver,
  type PerformanceEntry,
} from "node:perf_hooks";
import {
  ADMIN_COMMAND_KINDS,
  type AdminCommandKind,
} from "../admin-command-bus.js";
import type { RuntimeStore } from "../runtime-store.js";
import type { RoomStore } from "../room-store.js";
import { ROOM_EVENT_TYPES, type RoomEventType } from "../room-event-bus.js";
import type { WsHeartbeatTimeout } from "../ws-heartbeat.js";
import {
  createHeartbeatTimeoutWindow,
  HEARTBEAT_ORIGINS,
  heartbeatOrigin,
} from "./heartbeat-timeouts.js";

const DEFAULT_HISTOGRAM_BUCKETS_SECONDS = [
  0.001, 0.005, 0.01, 0.015, 0.025, 0.05, 0.1, 0.25, 0.5, 1, 2.5, 5,
] as const;

const NANOSECONDS_PER_SECOND = 1e9;
const MICROSECONDS_PER_SECOND = 1e6;

const GC_KIND_NAMES: Readonly<Record<number, string>> = Object.freeze({
  [perfHooksConstants.NODE_PERFORMANCE_GC_MAJOR]: "major",
  [perfHooksConstants.NODE_PERFORMANCE_GC_MINOR]: "minor",
  [perfHooksConstants.NODE_PERFORMANCE_GC_INCREMENTAL]: "incremental",
  [perfHooksConstants.NODE_PERFORMANCE_GC_WEAKCB]: "weakcb",
});

function resolveGcKind(entry: PerformanceEntry): string {
  const detail = (entry as PerformanceEntry & { detail?: { kind?: number } })
    .detail;
  return (
    (typeof detail?.kind === "number" ? GC_KIND_NAMES[detail.kind] : null) ??
    "unknown"
  );
}

const CORE_EVENT_NAMES = [
  "room_created",
  "room_joined",
  "ws_connection_rejected",
  "rate_limited",
] as const;

// Every message type guarded by a rate limiter in the message handler.
// Pre-seeded to 0 so dashboards can tell "never limited" from "not emitted".
const RATE_LIMITED_MESSAGE_TYPES = [
  "room:create",
  "room:join",
  "video:share",
  "playback:update",
  "sync:request",
  "sync:ping",
] as const;

// Pre-seeded so a reaper that has never failed still exports an explicit zero:
// an absent series and a healthy one must not look alike on the panel whose
// whole job is telling "sweeping fine" from "not sweeping at all".
const ROOM_REAPER_SWEEP_RESULTS = ["ok", "error", "skipped"] as const;

export type RoomReaperSweepResult = (typeof ROOM_REAPER_SWEEP_RESULTS)[number];

// Why the event store refused to queue a log line for writing. Pre-seeded for
// the same reason as the sweep results: "never dropped anything" and "this
// build does not report drops" must not render the same way, on the one metric
// whose job is saying the event list stopped being complete.
//
//  - `stalled`:  the Redis write in flight is past its own cap, so the store
//                is shedding until it answers.
//  - `overflow`: Redis is answering, just slower than events arrive, and the
//                queue behind it hit its depth limit.
//
// Deliberately no `closing` reason. Shutdown closes the metrics HTTP server
// before it closes the event store (`app.ts`, `global-admin-app.ts`), so a
// counter moved at that point cannot be scraped — and even reordered, the
// window is sub-second against a 15s scrape. What shutdown loses is reported in
// `runtime_event_appends_abandoned_at_shutdown` instead (#266 review).
const EVENT_STORE_APPEND_DROP_REASONS = ["stalled", "overflow"] as const;

export type EventStoreAppendDropReason =
  (typeof EVENT_STORE_APPEND_DROP_REASONS)[number];

export type MonitoredMessageType =
  | "video:share"
  | "playback:update"
  | "room:join"
  | "room:leave"
  | "sync:request";

type LabelValues = Record<string, string>;

type HistogramSample = {
  bucketCounts: number[];
  count: number;
  sum: number;
  labels: LabelValues;
};

type HistogramMetric = {
  help: string;
  buckets: readonly number[];
  samples: Map<string, HistogramSample>;
};

type CounterSample = {
  labels: LabelValues;
  value: number;
};

type CounterMetric = {
  help: string;
  samples: Map<string, CounterSample>;
};

export type MetricsCollector = {
  bindRuntimeStore: (runtimeStore: RuntimeStore) => void;
  recordEvent: (event: string) => void;
  recordRateLimited: (messageType: string) => void;
  recordSessionProtocolVersion: (protocolVersion: string) => void;
  /** Only a room node running socket heartbeats exports these series. */
  declareWsHeartbeat: () => (timeout: WsHeartbeatTimeout) => void;
  observeMessageHandlerDuration: (
    messageType: MonitoredMessageType,
    durationMs: number,
  ) => void;
  observeRedisRuntimeStoreDuration: (
    operation: string,
    durationMs: number,
  ) => void;
  observeRedisRuntimeStoreFailure: (operation: string) => void;
  observeRedisRoomStoreDuration: (
    operation: string,
    durationMs: number,
  ) => void;
  observeRedisRoomStoreFailure: (operation: string) => void;
  /**
   * A session store command failed. Counted for EVERY failure, unlike the log
   * line beside it: that line is throttled because an unauthenticated caller
   * can drive one per request, and a throttled line without a counter cannot
   * tell thirty failures from thirty million (#271 review).
   */
  observeRedisAdminSessionStoreFailure: (operation: string) => void;
  /** An admin command bus command failed. Counted for every failure. */
  observeRedisAdminCommandBusFailure: (operation: string) => void;
  /** A completed admin command whose result publish path ended in failure. */
  recordAdminCommandResultPublishFailure: (
    commandKind: AdminCommandKind,
  ) => void;
  observeRedisRoomEventBusPublishDuration: (durationMs: number) => void;
  observeRedisRoomEventBusPublishFailure: () => void;
  recordRoomEventPublishDropped: (eventType: RoomEventType) => void;
  /**
   * Rooms reclaimed because they expired, by EITHER path: a reaper sweep, or
   * the lazy delete a read performs on a room found already past its expiry.
   * Counts ROOMS, unlike the sibling
   * `bili_syncplay_events_total{event="room_expired_deleted"}`, which counts
   * SWEEPS — the reaper logs once per pass no matter how many rooms it removed.
   *
   * Because the lazy path feeds this too, a growing counter does NOT prove the
   * reaper is alive; that question belongs to the sweep event above.
   */
  recordRoomsExpiredDeleted: (roomCount: number) => void;
  /**
   * This process runs a room reaper, so its sweep series belongs on /metrics.
   *
   * Not exported unconditionally: the standalone global admin builds the same
   * collector (`global-admin-app.ts`) and never creates a reaper, so an
   * always-on series would sit at 0 there forever and the "rate dropped to 0"
   * rule would call a healthy admin process a stalled reaper (#254 review).
   */
  declareRoomReaper: () => void;
  /**
   * One tick of the reaper's timer is accounted for. Incremented on EVERY tick,
   * including the ones that found nothing — a sweep that collects no rooms is
   * the normal state of a healthy reaper, so only a counter that moves
   * regardless can tell "idle" from "stopped".
   *
   * `skipped` is not a failure: the previous sweep was still inside its own
   * timeout when this tick came round, which only happens where
   * `ROOM_CLEANUP_INTERVAL_MS` is shorter than a sweep takes. Filing it under
   * `error` would raise the failure rate on a reaper that is working, just
   * behind (#262 review).
   */
  recordRoomReaperSweep: (result: RoomReaperSweepResult) => void;
  /**
   * This process writes runtime events to a store that can shed them.
   *
   * Gated for the same reason as {@link MetricsCollector.declareRoomReaper}:
   * the in-memory event store is a synchronous array push and can never drop,
   * so an always-on series would promise a completeness signal that the default
   * deployment does not actually have.
   */
  declareEventStoreAppends: () => void;
  /**
   * One runtime event the store refused to queue for writing.
   *
   * The only signal that answers "is the admin event list still going
   * incomplete, and by how much". The accompanying log line is throttled to one
   * per reason per minute and claims nothing beyond the moment it was written —
   * deliberately, because a paired start/end line is an invariant a log stream
   * cannot keep, and #266 spent four review rounds proving it. Rate and
   * `increase()` over this counter are the questions that pairing was trying to
   * answer, and it answers them with no state at all.
   */
  recordEventStoreAppendDropped: (reason: EventStoreAppendDropReason) => void;
  render: () => Promise<string>;
};

function createLabelKey(labels: LabelValues): string {
  return JSON.stringify(
    Object.entries(labels).sort(([left], [right]) => left.localeCompare(right)),
  );
}

function escapeLabelValue(value: string): string {
  return value
    .replaceAll("\\", "\\\\")
    .replaceAll("\n", "\\n")
    .replaceAll('"', '\\"');
}

function formatLabels(labels: LabelValues): string {
  const entries = Object.entries(labels).sort(([left], [right]) =>
    left.localeCompare(right),
  );
  if (entries.length === 0) {
    return "";
  }

  return `{${entries
    .map(([key, value]) => `${key}="${escapeLabelValue(value)}"`)
    .join(",")}}`;
}

function formatMetricLine(
  name: string,
  value: number,
  labels: LabelValues = {},
): string {
  return `${name}${formatLabels(labels)} ${value}`;
}

function ensureCounterSample(
  metric: CounterMetric,
  labels: LabelValues,
): CounterSample {
  const key = createLabelKey(labels);
  const existing = metric.samples.get(key);
  if (existing) {
    return existing;
  }

  const sample: CounterSample = {
    labels,
    value: 0,
  };
  metric.samples.set(key, sample);
  return sample;
}

function ensureHistogramSample(
  metric: HistogramMetric,
  labels: LabelValues,
): HistogramSample {
  const key = createLabelKey(labels);
  const existing = metric.samples.get(key);
  if (existing) {
    return existing;
  }

  const sample: HistogramSample = {
    bucketCounts: Array.from({ length: metric.buckets.length }, () => 0),
    count: 0,
    sum: 0,
    labels,
  };
  metric.samples.set(key, sample);
  return sample;
}

export function createMetricsCollector(options: {
  runtimeStore: RuntimeStore;
  /** 只用于统计未过期房间数,不需要完整的 RoomStore。 */
  roomStore: Pick<RoomStore, "countRooms">;
  serviceVersion?: string;
}): MetricsCollector {
  let runtimeStore = options.runtimeStore;
  const serviceVersion = options.serviceVersion ?? "unknown";
  const processStartTimeSeconds = (Date.now() - process.uptime() * 1000) / 1000;
  const availableCores = availableParallelism();
  const eventCounter: CounterMetric = {
    help: "Total structured log events grouped by event name",
    samples: new Map(),
  };
  const rateLimitedCounter: CounterMetric = {
    help: "Total rate_limited events grouped by client message type",
    samples: new Map(),
  };
  const sessionProtocolVersionCounter: CounterMetric = {
    help: "Total accepted sessions grouped by first negotiated protocol version",
    samples: new Map(),
  };
  let heartbeatWindow:
    ReturnType<typeof createHeartbeatTimeoutWindow> | undefined;
  const heartbeatTimeouts: CounterMetric = {
    help: "WebSocket heartbeat terminations by extension origin, including sockets without a member",
    samples: new Map(),
  };
  const heartbeatConnectionAge: HistogramMetric = {
    help: "Seconds from WebSocket tracking to heartbeat termination",
    buckets: [
      30, 60, 90, 120, 180, 240, 300, 330, 360, 600, 900, 1800, 3600, 7200,
    ],
    samples: new Map(),
  };
  const redisFailureCounter: CounterMetric = {
    help: "Total Redis metric-instrumented operation failures",
    samples: new Map(),
  };
  const roomEventPublishDroppedCounter: CounterMetric = {
    help: "Total room event publishes dropped after backpressure timeout, grouped by event type",
    samples: new Map(),
  };
  const adminCommandResultPublishFailureCounter: CounterMetric = {
    help: "Total completed admin commands whose result publish path ended in failure, grouped by command kind",
    samples: new Map(),
  };
  const roomsExpiredDeletedCounter: CounterMetric = {
    help: "Total rooms deleted after expiry, by a reaper sweep or by the lazy read path",
    samples: new Map(),
  };
  const roomReaperSweepCounter: CounterMetric = {
    help: "Total room expiry sweeps the reaper completed, grouped by outcome",
    samples: new Map(),
  };
  let roomReaperDeclared = false;
  const eventStoreAppendDroppedCounter: CounterMetric = {
    help: "Total runtime events the event store dropped instead of queueing, grouped by reason",
    samples: new Map(),
  };
  let eventStoreAppendsDeclared = false;
  const messageDurationHistogram: HistogramMetric = {
    help: "Duration of monitored message handler paths in seconds",
    buckets: DEFAULT_HISTOGRAM_BUCKETS_SECONDS,
    samples: new Map(),
  };
  const redisRuntimeStoreDurationHistogram: HistogramMetric = {
    help: "Duration of Redis runtime store operations in seconds",
    buckets: DEFAULT_HISTOGRAM_BUCKETS_SECONDS,
    samples: new Map(),
  };
  const redisRoomStoreDurationHistogram: HistogramMetric = {
    help: "Duration of Redis room store operations in seconds",
    buckets: DEFAULT_HISTOGRAM_BUCKETS_SECONDS,
    samples: new Map(),
  };
  // 20ms sampling resolution keeps overhead negligible while still catching
  // the multi-hundred-millisecond stalls this gauge exists to expose.
  const eventLoopDelayMonitor = monitorEventLoopDelay({ resolution: 20 });
  eventLoopDelayMonitor.enable();
  const nodejsGcDurationHistogram: HistogramMetric = {
    help: "Duration of Node.js garbage collection pauses in seconds, grouped by GC kind",
    buckets: DEFAULT_HISTOGRAM_BUCKETS_SECONDS,
    samples: new Map(),
  };
  const gcObserver = new PerformanceObserver((list) => {
    for (const entry of list.getEntries()) {
      observeHistogram(
        nodejsGcDurationHistogram,
        { kind: resolveGcKind(entry) },
        entry.duration,
      );
    }
  });
  gcObserver.observe({ entryTypes: ["gc"] });
  const redisRoomEventBusPublishDurationHistogram: HistogramMetric = {
    help: "Duration of Redis room event bus publish operations in seconds",
    buckets: DEFAULT_HISTOGRAM_BUCKETS_SECONDS,
    samples: new Map(),
  };

  for (const eventName of CORE_EVENT_NAMES) {
    ensureCounterSample(eventCounter, { event: eventName });
  }

  for (const messageType of RATE_LIMITED_MESSAGE_TYPES) {
    ensureCounterSample(rateLimitedCounter, { message_type: messageType });
  }

  // Pre-seed every GC kind so "no major GC happened" renders as an explicit
  // zero-count series instead of an absent one.
  for (const kindName of Object.values(GC_KIND_NAMES)) {
    ensureHistogramSample(nodejsGcDurationHistogram, { kind: kindName });
  }

  // Pre-seed every room event type to 0 so dashboards can distinguish
  // "no drops" from "metric never emitted" — drops are rare but the
  // critical room_member_* types must be observable the moment they occur.
  for (const eventType of ROOM_EVENT_TYPES) {
    ensureCounterSample(roomEventPublishDroppedCounter, {
      event_type: eventType,
    });
  }
  for (const commandKind of ADMIN_COMMAND_KINDS) {
    ensureCounterSample(adminCommandResultPublishFailureCounter, {
      command_kind: commandKind,
    });
  }

  function incrementCounter(
    metric: CounterMetric,
    labels: LabelValues,
    value = 1,
  ): void {
    ensureCounterSample(metric, labels).value += value;
  }

  function observeHistogram(
    metric: HistogramMetric,
    labels: LabelValues,
    durationMs: number,
  ): void {
    const sample = ensureHistogramSample(metric, labels);
    const durationSeconds = Math.max(durationMs, 0) / 1_000;
    sample.count += 1;
    sample.sum += durationSeconds;
    for (const [index, bucket] of metric.buckets.entries()) {
      if (durationSeconds <= bucket) {
        sample.bucketCounts[index] += 1;
      }
    }
  }

  async function render(): Promise<string> {
    const totalNonExpired = await options.roomStore.countRooms({
      keyword: undefined,
      includeExpired: false,
    });
    const memory = process.memoryUsage();
    const cpu = process.cpuUsage();
    const eventSamples = Array.from(eventCounter.samples.values()).sort(
      (a, b) => (a.labels.event ?? "").localeCompare(b.labels.event ?? ""),
    );
    const redisFailureSamples = Array.from(
      redisFailureCounter.samples.values(),
    ).sort((a, b) => {
      const left = `${a.labels.component}:${a.labels.operation}`;
      const right = `${b.labels.component}:${b.labels.operation}`;
      return left.localeCompare(right);
    });
    const roomEventPublishDroppedSamples = Array.from(
      roomEventPublishDroppedCounter.samples.values(),
    ).sort((a, b) =>
      (a.labels.event_type ?? "").localeCompare(b.labels.event_type ?? ""),
    );
    const adminCommandResultPublishFailureSamples = Array.from(
      adminCommandResultPublishFailureCounter.samples.values(),
    ).sort((a, b) =>
      (a.labels.command_kind ?? "").localeCompare(b.labels.command_kind ?? ""),
    );
    const rateLimitedSamples = Array.from(
      rateLimitedCounter.samples.values(),
    ).sort((a, b) =>
      (a.labels.message_type ?? "").localeCompare(b.labels.message_type ?? ""),
    );
    const sessionProtocolVersionSamples = Array.from(
      sessionProtocolVersionCounter.samples.values(),
    ).sort((a, b) =>
      (a.labels.protocol_version ?? "").localeCompare(
        b.labels.protocol_version ?? "",
      ),
    );
    const heartbeat = heartbeatWindow?.snapshot();
    const histogramMetrics = [
      ...(heartbeat
        ? [
            {
              name: "bili_syncplay_ws_heartbeat_timeout_connection_age_seconds",
              metric: heartbeatConnectionAge,
            },
          ]
        : []),
      {
        name: "bili_syncplay_message_handler_duration_seconds",
        metric: messageDurationHistogram,
      },
      {
        name: "bili_syncplay_redis_runtime_store_duration_seconds",
        metric: redisRuntimeStoreDurationHistogram,
      },
      {
        name: "bili_syncplay_redis_room_store_duration_seconds",
        metric: redisRoomStoreDurationHistogram,
      },
      {
        name: "bili_syncplay_nodejs_gc_duration_seconds",
        metric: nodejsGcDurationHistogram,
      },
      {
        name: "bili_syncplay_redis_room_event_bus_publish_duration_seconds",
        metric: redisRoomEventBusPublishDurationHistogram,
      },
    ] as const;

    const lines = [
      "# HELP bili_syncplay_build_info Build metadata; constant 1 labelled with the service version",
      "# TYPE bili_syncplay_build_info gauge",
      formatMetricLine("bili_syncplay_build_info", 1, {
        version: serviceVersion,
      }),
      "# HELP bili_syncplay_process_start_time_seconds Unix time the server process started, in seconds",
      "# TYPE bili_syncplay_process_start_time_seconds gauge",
      formatMetricLine(
        "bili_syncplay_process_start_time_seconds",
        processStartTimeSeconds,
      ),
      "# HELP bili_syncplay_nodejs_eventloop_lag_seconds Event loop delay since the previous scrape, in seconds",
      "# TYPE bili_syncplay_nodejs_eventloop_lag_seconds gauge",
      formatMetricLine(
        "bili_syncplay_nodejs_eventloop_lag_seconds",
        eventLoopDelayMonitor.mean / NANOSECONDS_PER_SECOND,
        { stat: "mean" },
      ),
      formatMetricLine(
        "bili_syncplay_nodejs_eventloop_lag_seconds",
        eventLoopDelayMonitor.percentile(50) / NANOSECONDS_PER_SECOND,
        { stat: "p50" },
      ),
      formatMetricLine(
        "bili_syncplay_nodejs_eventloop_lag_seconds",
        eventLoopDelayMonitor.percentile(99) / NANOSECONDS_PER_SECOND,
        { stat: "p99" },
      ),
      formatMetricLine(
        "bili_syncplay_nodejs_eventloop_lag_seconds",
        eventLoopDelayMonitor.max / NANOSECONDS_PER_SECOND,
        { stat: "max" },
      ),
      "# HELP bili_syncplay_nodejs_heap_used_bytes V8 heap currently in use, in bytes",
      "# TYPE bili_syncplay_nodejs_heap_used_bytes gauge",
      formatMetricLine("bili_syncplay_nodejs_heap_used_bytes", memory.heapUsed),
      "# HELP bili_syncplay_nodejs_heap_total_bytes V8 heap currently reserved, in bytes",
      "# TYPE bili_syncplay_nodejs_heap_total_bytes gauge",
      formatMetricLine(
        "bili_syncplay_nodejs_heap_total_bytes",
        memory.heapTotal,
      ),
      "# HELP bili_syncplay_nodejs_process_rss_bytes Resident set size of the server process, in bytes",
      "# TYPE bili_syncplay_nodejs_process_rss_bytes gauge",
      formatMetricLine("bili_syncplay_nodejs_process_rss_bytes", memory.rss),
      // rate() over this counter yields CPU cores consumed. The server runs a
      // single Node process without cluster workers, so the JS main thread
      // saturates at 1.0 regardless of how many cores the host reports —
      // compare against bili_syncplay_process_cpu_cores_available to tell
      // "one core is full" apart from "the box is idle".
      "# HELP bili_syncplay_process_cpu_seconds_total Cumulative process CPU time in seconds, grouped by mode",
      "# TYPE bili_syncplay_process_cpu_seconds_total counter",
      formatMetricLine(
        "bili_syncplay_process_cpu_seconds_total",
        cpu.user / MICROSECONDS_PER_SECOND,
        { mode: "user" },
      ),
      formatMetricLine(
        "bili_syncplay_process_cpu_seconds_total",
        cpu.system / MICROSECONDS_PER_SECOND,
        { mode: "system" },
      ),
      "# HELP bili_syncplay_process_cpu_cores_available Logical cores available to the process",
      "# TYPE bili_syncplay_process_cpu_cores_available gauge",
      formatMetricLine(
        "bili_syncplay_process_cpu_cores_available",
        availableCores,
      ),
      "# HELP bili_syncplay_connections Current websocket connection count",
      "# TYPE bili_syncplay_connections gauge",
      formatMetricLine(
        "bili_syncplay_connections",
        runtimeStore.getConnectionCount(),
      ),
      "# HELP bili_syncplay_active_rooms Current active room count",
      "# TYPE bili_syncplay_active_rooms gauge",
      formatMetricLine(
        "bili_syncplay_active_rooms",
        runtimeStore.getActiveRoomCount(),
      ),
      "# HELP bili_syncplay_rooms_non_expired Current non-expired room count",
      "# TYPE bili_syncplay_rooms_non_expired gauge",
      formatMetricLine("bili_syncplay_rooms_non_expired", totalNonExpired),
      "# HELP bili_syncplay_events_total Total structured log events grouped by event name",
      "# TYPE bili_syncplay_events_total counter",
      ...eventSamples.map((sample) =>
        formatMetricLine(
          "bili_syncplay_events_total",
          sample.value,
          sample.labels,
        ),
      ),
      "# HELP bili_syncplay_room_created_total Total room_created events",
      "# TYPE bili_syncplay_room_created_total counter",
      formatMetricLine(
        "bili_syncplay_room_created_total",
        ensureCounterSample(eventCounter, { event: "room_created" }).value,
      ),
      "# HELP bili_syncplay_room_joined_total Total room_joined events",
      "# TYPE bili_syncplay_room_joined_total counter",
      formatMetricLine(
        "bili_syncplay_room_joined_total",
        ensureCounterSample(eventCounter, { event: "room_joined" }).value,
      ),
      // Rooms, not sweeps: events_total{event="room_expired_deleted"} counts
      // reaper passes that collected at least one room, which is a different
      // unit from room_created_total and must not be rated against it. The HELP
      // names both delete paths because whoever reads it off /metrics has only
      // that line to go on, and reading this as reaper-only turns it into a
      // liveness signal it cannot serve (#254 review).
      "# HELP bili_syncplay_rooms_expired_deleted_total Total rooms deleted after expiry, by a reaper sweep or by the lazy read path",
      "# TYPE bili_syncplay_rooms_expired_deleted_total counter",
      formatMetricLine(
        "bili_syncplay_rooms_expired_deleted_total",
        ensureCounterSample(roomsExpiredDeletedCounter, {}).value,
      ),
      // The reaper's liveness signal, and deliberately not derived from how
      // many rooms it collected: an idle sweep and a dead timer look identical
      // through the deletion counters, and with steady traffic the lazy read
      // path can empty the expiry backlog before every sweep (#254 review).
      //
      // Only where a reaper exists. The standalone global admin scrapes the
      // same collector without ever creating one, and a permanent zero there
      // would make the "rate dropped to 0" rule fire on a healthy process.
      ...(roomReaperDeclared
        ? [
            "# HELP bili_syncplay_room_reaper_sweeps_total Total room expiry sweeps the reaper completed, grouped by outcome",
            "# TYPE bili_syncplay_room_reaper_sweeps_total counter",
            ...ROOM_REAPER_SWEEP_RESULTS.map((result) =>
              formatMetricLine(
                "bili_syncplay_room_reaper_sweeps_total",
                ensureCounterSample(roomReaperSweepCounter, { result }).value,
                { result },
              ),
            ),
          ]
        : []),
      // The completeness signal for the admin event list: while this rises, the
      // list is missing events and every count derived from the stream is low.
      // Only where a store that can shed exists, so the in-memory default does
      // not export a permanent zero that looks like a completeness guarantee.
      ...(eventStoreAppendsDeclared
        ? [
            "# HELP bili_syncplay_event_store_appends_dropped_total Total runtime events the event store dropped instead of queueing, grouped by reason",
            "# TYPE bili_syncplay_event_store_appends_dropped_total counter",
            ...EVENT_STORE_APPEND_DROP_REASONS.map((reason) =>
              formatMetricLine(
                "bili_syncplay_event_store_appends_dropped_total",
                ensureCounterSample(eventStoreAppendDroppedCounter, { reason })
                  .value,
                { reason },
              ),
            ),
          ]
        : []),
      ...(heartbeat
        ? [
            "# HELP bili_syncplay_ws_heartbeat_timeout_members_15m Distinct member IDs with heartbeat terminations on this node in the last 15 minutes",
            "# TYPE bili_syncplay_ws_heartbeat_timeout_members_15m gauge",
            formatMetricLine(
              "bili_syncplay_ws_heartbeat_timeout_members_15m",
              heartbeat.members,
            ),
            "# HELP bili_syncplay_ws_heartbeat_timeout_repeats_15m Heartbeat terminations after the first per member on this node in the last 15 minutes",
            "# TYPE bili_syncplay_ws_heartbeat_timeout_repeats_15m gauge",
            formatMetricLine(
              "bili_syncplay_ws_heartbeat_timeout_repeats_15m",
              heartbeat.repeats,
            ),
            "# HELP bili_syncplay_ws_heartbeat_timeout_window_truncated 1 if the 15-minute member and repeat counts are lower bounds due to capacity",
            "# TYPE bili_syncplay_ws_heartbeat_timeout_window_truncated gauge",
            formatMetricLine(
              "bili_syncplay_ws_heartbeat_timeout_window_truncated",
              Number(heartbeat.truncated),
            ),
            `# HELP bili_syncplay_ws_heartbeat_timeouts_total ${heartbeatTimeouts.help}`,
            "# TYPE bili_syncplay_ws_heartbeat_timeouts_total counter",
            ...Array.from(heartbeatTimeouts.samples.values(), (sample) =>
              formatMetricLine(
                "bili_syncplay_ws_heartbeat_timeouts_total",
                sample.value,
                sample.labels,
              ),
            ),
          ]
        : []),
      "# HELP bili_syncplay_ws_connection_rejected_total Total rejected websocket upgrades",
      "# TYPE bili_syncplay_ws_connection_rejected_total counter",
      formatMetricLine(
        "bili_syncplay_ws_connection_rejected_total",
        ensureCounterSample(eventCounter, {
          event: "ws_connection_rejected",
        }).value,
      ),
      "# HELP bili_syncplay_rate_limited_total Total rate_limited events grouped by client message type",
      "# TYPE bili_syncplay_rate_limited_total counter",
      ...rateLimitedSamples.map((sample) =>
        formatMetricLine(
          "bili_syncplay_rate_limited_total",
          sample.value,
          sample.labels,
        ),
      ),
      "# HELP bili_syncplay_session_protocol_versions_total Total accepted sessions grouped by first negotiated protocol version",
      "# TYPE bili_syncplay_session_protocol_versions_total counter",
      ...sessionProtocolVersionSamples.map((sample) =>
        formatMetricLine(
          "bili_syncplay_session_protocol_versions_total",
          sample.value,
          sample.labels,
        ),
      ),
      "# HELP bili_syncplay_redis_operation_failures_total Total Redis metric-instrumented operation failures",
      "# TYPE bili_syncplay_redis_operation_failures_total counter",
      ...redisFailureSamples.map((sample) =>
        formatMetricLine(
          "bili_syncplay_redis_operation_failures_total",
          sample.value,
          sample.labels,
        ),
      ),
      "# HELP bili_syncplay_admin_command_result_publish_failures_total Total completed admin commands whose result publish path ended in failure, grouped by command kind",
      "# TYPE bili_syncplay_admin_command_result_publish_failures_total counter",
      ...adminCommandResultPublishFailureSamples.map((sample) =>
        formatMetricLine(
          "bili_syncplay_admin_command_result_publish_failures_total",
          sample.value,
          sample.labels,
        ),
      ),
      "# HELP bili_syncplay_room_event_publish_dropped_total Total room event publishes dropped after backpressure timeout, grouped by event type",
      "# TYPE bili_syncplay_room_event_publish_dropped_total counter",
      ...roomEventPublishDroppedSamples.map((sample) =>
        formatMetricLine(
          "bili_syncplay_room_event_publish_dropped_total",
          sample.value,
          sample.labels,
        ),
      ),
    ];

    // Each scrape reports the delay distribution observed since the previous
    // scrape, so a stall shows up exactly once instead of decaying slowly.
    eventLoopDelayMonitor.reset();

    for (const { name, metric } of histogramMetrics) {
      lines.push(`# HELP ${name} ${metric.help}`);
      lines.push(`# TYPE ${name} histogram`);
      const samples = Array.from(metric.samples.values()).sort((left, right) =>
        createLabelKey(left.labels).localeCompare(createLabelKey(right.labels)),
      );
      for (const sample of samples) {
        for (const [index, bucket] of metric.buckets.entries()) {
          lines.push(
            formatMetricLine(
              `${name}_bucket`,
              sample.bucketCounts[index] ?? 0,
              {
                ...sample.labels,
                le: String(bucket),
              },
            ),
          );
        }
        lines.push(
          formatMetricLine(`${name}_bucket`, sample.count, {
            ...sample.labels,
            le: "+Inf",
          }),
        );
        lines.push(formatMetricLine(`${name}_sum`, sample.sum, sample.labels));
        lines.push(
          formatMetricLine(`${name}_count`, sample.count, sample.labels),
        );
      }
    }

    return `${lines.join("\n")}\n`;
  }

  return {
    bindRuntimeStore(nextRuntimeStore) {
      runtimeStore = nextRuntimeStore;
    },
    recordEvent(event) {
      incrementCounter(eventCounter, { event });
    },
    recordRateLimited(messageType) {
      incrementCounter(rateLimitedCounter, { message_type: messageType });
    },
    recordSessionProtocolVersion(protocolVersion) {
      incrementCounter(sessionProtocolVersionCounter, {
        protocol_version: protocolVersion,
      });
    },
    declareWsHeartbeat() {
      const window = (heartbeatWindow ??= createHeartbeatTimeoutWindow());
      for (const origin of HEARTBEAT_ORIGINS) {
        ensureCounterSample(heartbeatTimeouts, { origin });
      }
      ensureHistogramSample(heartbeatConnectionAge, {});
      return ({ memberId, origin, ageMs }) => {
        if (memberId !== null) window.record(memberId);
        incrementCounter(heartbeatTimeouts, {
          origin: heartbeatOrigin(origin),
        });
        observeHistogram(heartbeatConnectionAge, {}, ageMs);
      };
    },
    observeMessageHandlerDuration(messageType, durationMs) {
      observeHistogram(
        messageDurationHistogram,
        { message_type: messageType },
        durationMs,
      );
    },
    observeRedisRuntimeStoreDuration(operation, durationMs) {
      observeHistogram(
        redisRuntimeStoreDurationHistogram,
        { operation },
        durationMs,
      );
    },
    observeRedisRuntimeStoreFailure(operation) {
      incrementCounter(redisFailureCounter, {
        component: "runtime_store",
        operation,
      });
    },
    observeRedisRoomStoreDuration(operation, durationMs) {
      observeHistogram(
        redisRoomStoreDurationHistogram,
        { operation },
        durationMs,
      );
    },
    observeRedisRoomStoreFailure(operation) {
      incrementCounter(redisFailureCounter, {
        component: "room_store",
        operation,
      });
    },
    observeRedisAdminSessionStoreFailure(operation) {
      incrementCounter(redisFailureCounter, {
        component: "admin_session_store",
        operation,
      });
    },
    observeRedisAdminCommandBusFailure(operation) {
      incrementCounter(redisFailureCounter, {
        component: "admin_command_bus",
        operation,
      });
    },
    recordAdminCommandResultPublishFailure(commandKind) {
      incrementCounter(adminCommandResultPublishFailureCounter, {
        command_kind: commandKind,
      });
    },
    observeRedisRoomEventBusPublishDuration(durationMs) {
      observeHistogram(
        redisRoomEventBusPublishDurationHistogram,
        { operation: "publish" },
        durationMs,
      );
    },
    observeRedisRoomEventBusPublishFailure() {
      incrementCounter(redisFailureCounter, {
        component: "room_event_bus",
        operation: "publish",
      });
    },
    recordRoomEventPublishDropped(eventType) {
      incrementCounter(roomEventPublishDroppedCounter, {
        event_type: eventType,
      });
    },
    recordRoomsExpiredDeleted(roomCount) {
      // A counter that ever moves backwards breaks every rate() over it, so a
      // sweep that reports something other than a whole positive number is
      // dropped rather than added.
      if (!Number.isInteger(roomCount) || roomCount <= 0) {
        return;
      }
      incrementCounter(roomsExpiredDeletedCounter, {}, roomCount);
    },
    declareEventStoreAppends() {
      eventStoreAppendsDeclared = true;
      // Same reasoning as the sweep results below: seeded on declaration, so
      // the first scrape after a restart already carries the explicit zeros
      // rather than looking like a build that cannot report drops at all.
      for (const reason of EVENT_STORE_APPEND_DROP_REASONS) {
        ensureCounterSample(eventStoreAppendDroppedCounter, { reason });
      }
    },
    recordEventStoreAppendDropped(reason) {
      incrementCounter(eventStoreAppendDroppedCounter, { reason });
    },
    declareRoomReaper() {
      roomReaperDeclared = true;
      // Seeded here rather than on the first sweep, so a room node that has not
      // swept yet still exports both series — otherwise the very first scrape
      // after a restart is indistinguishable from a process with no reaper.
      for (const result of ROOM_REAPER_SWEEP_RESULTS) {
        ensureCounterSample(roomReaperSweepCounter, { result });
      }
    },
    recordRoomReaperSweep(result) {
      incrementCounter(roomReaperSweepCounter, { result });
    },
    render,
  };
}

export function createMetricsService(options: {
  runtimeStore: RuntimeStore;
  roomStore: RoomStore;
  serviceVersion?: string;
}) {
  return createMetricsCollector(options);
}
