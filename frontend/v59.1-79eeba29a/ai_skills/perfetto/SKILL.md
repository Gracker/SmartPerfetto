---
name: perfetto
description: >-
  Analyze a Perfetto trace to debug performance problems: slow app startup,
  jank and dropped frames, ANRs, high CPU, battery drain, memory growth,
  low-memory kills, Java/native heap leaks, GPU utilisation, scheduling
  latency. Includes guided workflows for Android memory and GPU analysis.
---

# Perfetto

Perfetto traces are analysed with `trace_processor`, a SQL engine over the
trace.

## Environment setup

You run inside the Perfetto UI, on the one trace the user has open. It is
already loaded in trace_processor. Read another file of this skill with
`read_skill_file`; paths may keep the `$SKILL_ROOT/` prefix. If a step needs
a second trace, Python or recording, tell the user it needs a coding agent
with the trace_processor CLI, and continue with what this trace can answer.
Answer in the chat.

### `query`: run SQL, or a `.sql` file of this skill, on a loaded trace

- Run PerfettoSQL with `run_query`. State (`INCLUDE PERFETTO MODULE`,
  `CREATE PERFETTO TABLE`) persists between calls.
- When a file says to run a `.sql` file of this skill, call `run_skill_sql`
  with its path.
- If a step says to edit a `.sql` file first (for example, to fill in
  placeholders), read it with `read_skill_file` and run the edited text with
  `run_query`.
- Results are capped at 100 rows, so aggregate.

## Pick the workflow

1. **Memory** (RSS/swap, graphics & buffers, GC, LMK, heap dumps, profiles)
   - Memory in a system trace — RSS/swap, Java heap & GC, GPU/graphics/DMA-BUF, memory pressure, LMK: [system_trace_memory.md]($SKILL_ROOT/workflows/android_memory/system_trace_memory.md)
   - Leak or retention in one Java heap dump: [heap_dump.md]($SKILL_ROOT/workflows/android_memory/heap_dump.md)
   - Duplicate objects, caching opportunities: [heap_dump_caching_optimizer.md]($SKILL_ROOT/workflows/android_memory/heap_dump_caching_optimizer.md)
   - Native (C/C++) heap profile: [native_heap.md]($SKILL_ROOT/workflows/android_memory/native_heap.md)
   - Java allocation churn / GC pressure: [java_allocation_profile.md]($SKILL_ROOT/workflows/android_memory/java_allocation_profile.md)

2. **GPU / accelerator** (GPU-bound or host-bound?)
   - Which GPUs are in the trace: [gpu_info.md]($SKILL_ROOT/workflows/gpu/gpu_info.md)
   - Busy vs idle timeline, idle-gap attribution: [timeline_occupancy.md]($SKILL_ROOT/workflows/gpu/timeline_occupancy.md)

3. **Everything else** (startup, jank, ANRs, CPU, scheduling, counters,
   any custom question): read
   [querying.md]($SKILL_ROOT/infra-references/querying.md) and write
   PerfettoSQL.

Workflows carry their own queries and scripts; read `querying.md` only for
ad-hoc work.

## Reporting

Answer with numbers from the trace and the query that produced them, and
keep model-generated theories clearly separate from measured facts.
